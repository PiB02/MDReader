//! Ce que la fenêtre a le droit de faire. La page ne désigne jamais un fichier par son chemin :
//! elle reçoit un jeton pour chaque document ouvert par un geste de l'utilisateur (lancement,
//! boîte de dialogue, liste des récents, lien cliqué), et seul ce jeton permet d'agir.
//!
//! Les liens et le choix d'un récent sont signalés par la page, qu'on ne croit pas sur parole :
//! tout ce qui sort de MDReader, ou mène hors du dossier du document, demande à l'utilisateur
//! une confirmation que la page ne peut pas donner à sa place.
//!
//! Limite : une page détournée atteindrait les documents déjà ouverts et ceux de la liste des
//! récents. La parade est dans l'écran : le texte d'un document s'affiche là où aucun script
//! ne peut s'exécuter.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};

use percent_encoding::percent_decode_str;

use crate::disk;
use crate::document::{self, Content, Expect, ReadError, SaveError, Saved};
use crate::images::{self, ImageError};
use crate::rules::{self, is_text_path, Link};

pub const MAX_RECENTS: usize = 8;
const MAX_HISTORY_BYTES: u64 = 64 * 1024;

/// Document confié à la page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Opened {
    pub id: String,
    /// Pour l'affichage seulement : aucune commande n'accepte un chemin.
    pub path: PathBuf,
}

/// Ce que devient un lien cliqué.
#[derive(Debug, PartialEq, Eq)]
pub enum Followed {
    /// Adresse web ou électronique, déjà filtrée, à confier à Windows après confirmation.
    Outside(String),
    /// Autre document, présent sur le disque. `elsewhere` : hors du dossier du document qui
    /// porte le lien (ou lien sans document enregistré), à confirmer.
    Document { path: PathBuf, elsewhere: bool },
}

#[derive(Clone, Copy, PartialEq)]
enum Origin {
    User,
    Destination,
    Page,
}

/// Pourquoi une écriture attend l'accord de l'utilisateur.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Doubt {
    FromPage,
    Network,
}

struct Entry {
    path: PathBuf,
    /// Destination choisie dans « Enregistrer sous », pas encore écrite : elle ne permet qu'un
    /// enregistrement.
    destination: bool,
    /// Déjà inscrit dans les récents.
    noted: bool,
    /// Ouvert à la demande de la page (lien, liste des récents), non par un geste de l'utilisateur.
    from_page: bool,
    /// Écritures permises sans rien demander de plus.
    free: bool,
}

#[derive(Default)]
struct State {
    documents: HashMap<String, Entry>,
    /// Documents reçus avant que la page soit prête.
    waiting: Vec<Opened>,
    ready: bool,
    dirty: bool,
    recents: Vec<PathBuf>,
}

pub struct Session {
    state: Mutex<State>,
    /// Fichier de la liste des documents récents ; son verrou ordonne les écritures.
    history: Mutex<PathBuf>,
    writes: Arc<Writes>,
}

#[derive(Default)]
struct Writes {
    count: Mutex<usize>,
    none: Condvar,
}

/// Écriture en cours : tant qu'il en reste une, la fermeture attend.
pub struct Writing(Arc<Writes>);

impl Drop for Writing {
    fn drop(&mut self) {
        let mut count = self.0.count.lock().unwrap_or_else(PoisonError::into_inner);
        *count -= 1;
        if *count == 0 {
            self.0.none.notify_all();
        }
    }
}

fn token() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("Windows ne fournit pas de hasard");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn load(history: &Path) -> Vec<PathBuf> {
    let bytes = disk::open(history).and_then(|mut file| disk::read_bounded(&mut file, MAX_HISTORY_BYTES));
    let Ok(Some(bytes)) = bytes else { return Vec::new() };
    String::from_utf8_lossy(&bytes).lines().map(PathBuf::from).filter(|p| is_text_path(p)).take(MAX_RECENTS).collect()
}

/// Documents Markdown présents parmi les arguments d'un lancement.
pub fn arguments(arguments: impl IntoIterator<Item = String>, folder: &Path) -> Vec<PathBuf> {
    arguments
        .into_iter()
        .filter_map(|a| rules::launch_argument(&a, folder))
        .filter(|p| document::present(p).is_some())
        .collect()
}

/// Adresse du protocole d'images, `/<jeton>/<adresse écrite dans le document, encodée une fois>`.
pub fn image_request(path: &str) -> Option<(&str, String)> {
    let (id, url) = path.strip_prefix('/')?.split_once('/')?;
    Some((id, percent_decode_str(url).decode_utf8().ok()?.into_owned()))
}

impl Session {
    pub fn new(history: PathBuf) -> Session {
        let recents = load(&history);
        Session {
            state: Mutex::new(State { recents, ..State::default() }),
            history: Mutex::new(history),
            writes: Arc::default(),
        }
    }

    // Ce verrou n'est jamais gardé pendant un accès au disque : le fil de la fenêtre l'attend,
    // un partage lent ne doit pas la figer.
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn register(state: &mut State, path: PathBuf, origin: Origin) -> Opened {
        let id = token();
        let entry = Entry {
            path: path.clone(),
            destination: origin == Origin::Destination,
            noted: false,
            from_page: origin == Origin::Page,
            // Choisir un fichier dans « Enregistrer sous » vaut accord pour y écrire.
            free: origin == Origin::Destination,
        };
        state.documents.insert(id.clone(), entry);
        Opened { id, path }
    }

    /// Chemin d'un document ouvert ; rien pour un jeton inconnu, rendu, ou de destination.
    fn path(&self, id: &str) -> Option<PathBuf> {
        self.state().documents.get(id).filter(|e| !e.destination).map(|e| e.path.clone())
    }

    /// Fichiers choisis par l'utilisateur dans la boîte « Ouvrir ».
    pub fn grant(&self, paths: Vec<PathBuf>) -> Vec<Opened> {
        let mut state = self.state();
        paths.into_iter().map(|p| Self::register(&mut state, p, Origin::User)).collect()
    }

    /// Fichier choisi par l'utilisateur dans la boîte « Enregistrer sous ».
    pub fn grant_destination(&self, path: PathBuf) -> Opened {
        Self::register(&mut self.state(), path, Origin::Destination)
    }

    /// Documents venus de l'extérieur (double-clic, ligne de commande) : rendus si la page est
    /// prête, mis en attente sinon.
    pub fn deliver(&self, paths: Vec<PathBuf>) -> Vec<Opened> {
        self.hand(paths, Origin::User)
    }

    /// Document atteint par un lien que la page a signalé : y écrire demandera un accord.
    pub fn deliver_followed(&self, path: PathBuf) -> Vec<Opened> {
        self.hand(vec![path], Origin::Page)
    }

    fn hand(&self, paths: Vec<PathBuf>, origin: Origin) -> Vec<Opened> {
        let mut state = self.state();
        let opened: Vec<Opened> = paths.into_iter().map(|p| Self::register(&mut state, p, origin)).collect();
        if state.ready {
            return opened;
        }
        state.waiting.extend(opened);
        Vec::new()
    }

    pub fn ready(&self) -> Vec<Opened> {
        let mut state = self.state();
        state.ready = true;
        std::mem::take(&mut state.waiting)
    }

    pub fn release(&self, id: &str) {
        self.state().documents.remove(id);
    }

    pub fn recents(&self) -> Vec<PathBuf> {
        self.state().recents.clone()
    }

    /// Un récent n'est ouvert que s'il figure dans la liste tenue ici.
    pub fn open_recent(&self, path: &Path) -> Option<Opened> {
        let mut state = self.state();
        let known = state.recents.iter().find(|r| r.as_path().as_os_str() == path.as_os_str())?.clone();
        Some(Self::register(&mut state, known, Origin::Page))
    }

    /// Ce qui doit être confirmé avant d'écrire pour ce jeton ; rien s'il est libre ou inconnu.
    pub fn doubt(&self, id: &str) -> Option<(PathBuf, Doubt)> {
        let (path, from_page) = {
            let state = self.state();
            let entry = state.documents.get(id).filter(|e| !e.free)?;
            (entry.path.clone(), entry.from_page)
        };
        // Un chemin de serveur se reconnaît à son texte : inutile d'aller le joindre.
        let real = match rules::server_of(&path) {
            Some(_) => path,
            None => document::present(&path).map_or(path, |found| document::ordinary(&found)),
        };
        if from_page {
            return Some((real, Doubt::FromPage));
        }
        let remote = rules::server_of(&real).is_some() || disk::network_drive(&real);
        remote.then_some((real, Doubt::Network))
    }

    /// L'utilisateur autorise les écritures pour ce jeton, jusqu'à sa fermeture.
    pub fn consent(&self, id: &str) {
        if let Some(entry) = self.state().documents.get_mut(id) {
            entry.free = true;
        }
    }

    /// Remet un document en tête des récents : à sa première lecture, et à chaque enregistrement.
    fn note(&self, id: &str, saved: bool) {
        let history = self.history.lock().unwrap_or_else(PoisonError::into_inner);
        let text: String = {
            let mut state = self.state();
            let Some(entry) = state.documents.get_mut(id) else { return };
            if std::mem::replace(&mut entry.noted, true) && !saved {
                return;
            }
            let path = entry.path.clone();
            state.recents.retain(|r| *r != path);
            state.recents.insert(0, path);
            state.recents.truncate(MAX_RECENTS);
            state.recents.iter().map(|p| format!("{}\n", p.display())).collect()
        };
        // Liste de confort : son échec ne doit pas faire échouer l'ouverture.
        let _ = disk::store(&history, text.as_bytes());
    }

    pub fn read(&self, id: &str) -> Result<Content, ReadError> {
        let content = document::read(&self.path(id).ok_or(ReadError::Refused)?)?;
        self.note(id, false);
        Ok(content)
    }

    /// `expect` absent : permis seulement pour une destination qui vient d'être choisie.
    pub fn save(&self, id: &str, text: &str, expect: Option<Expect>) -> Result<Saved, SaveError> {
        let (path, expect, destination) = {
            let mut state = self.state();
            let entry = state.documents.get_mut(id).ok_or(SaveError::Refused)?;
            let expect = match expect {
                Some(Expect::Anything) | None if !entry.destination => return Err(SaveError::Refused),
                Some(expect) => expect,
                None => Expect::Anything,
            };
            // Pris avant d'écrire : un second ordre simultané ne profite pas de la même permission.
            let destination = std::mem::replace(&mut entry.destination, false);
            (entry.path.clone(), expect, destination)
        };
        // Une destination choisie est libre : ce refus ne lui retire jamais sa permission.
        if self.doubt(id).is_some() {
            return Err(SaveError::Declined);
        }
        let outcome = document::save(&path, text, &expect);
        match outcome {
            Ok(_) => self.note(id, true),
            Err(_) if destination => {
                if let Some(entry) = self.state().documents.get_mut(id) {
                    entry.destination = true;
                }
            }
            Err(_) => {}
        }
        outcome
    }

    pub fn image(&self, id: &str, url: &str) -> Result<(Vec<u8>, &'static str), ImageError> {
        images::read(&self.path(id).ok_or(ImageError::Refused)?, url)
    }

    pub fn add_image(&self, id: &str, bytes: &[u8], extension: &str) -> Result<String, ImageError> {
        let path = self.path(id).ok_or(ImageError::Refused)?;
        if self.doubt(id).is_some() {
            return Err(ImageError::Declined);
        }
        images::add(&path, bytes, extension)
    }

    /// `id` absent : document jamais enregistré. Un jeton inconnu ne suit aucun lien.
    pub fn follow(&self, id: Option<&str>, href: &str) -> Option<Followed> {
        let document = match id {
            Some(id) => Some(self.path(id)?),
            None => None,
        };
        match rules::link(document.as_deref(), href) {
            Link::Web(address) | Link::Mail(address) => Some(Followed::Outside(address)),
            Link::Document(path) => {
                let root = |p: &Path| p.components().next().map(|c| c.as_os_str().to_ascii_lowercase());
                if disk::network_drive(&path) && document.as_deref().and_then(root) != root(&path) {
                    return None;
                }
                let real = document::present(&path)?;
                // Les raccourcis sont résolus des deux côtés : un dossier reçu ne peut pas faire
                // passer pour voisin un document rangé ailleurs.
                let beside = document
                    .and_then(|source| document::present(&source))
                    .and_then(|source| source.parent().map(|folder| real.starts_with(folder)));
                let elsewhere = beside != Some(true);
                // Hors du dossier, on montre et on ouvre le chemin réel : un raccourci ne cache pas
                // où il mène.
                let path = if elsewhere { document::ordinary(&real) } else { path };
                Some(Followed::Document { path, elsewhere })
            }
            Link::Ignore => None,
        }
    }

    /// À prendre avant de lancer une écriture, à garder jusqu'à sa fin.
    pub fn writing(&self) -> Writing {
        *self.writes.count.lock().unwrap_or_else(PoisonError::into_inner) += 1;
        Writing(self.writes.clone())
    }

    pub fn is_writing(&self) -> bool {
        *self.writes.count.lock().unwrap_or_else(PoisonError::into_inner) > 0
    }

    /// Attend la fin des écritures en cours. Jamais sur le fil de la fenêtre.
    pub fn wait_for_writes(&self) {
        let count = self.writes.count.lock().unwrap_or_else(PoisonError::into_inner);
        drop(self.writes.none.wait_while(count, |n| *n > 0));
    }

    pub fn set_dirty(&self, dirty: bool) {
        self.state().dirty = dirty;
    }

    /// La fermeture attend la page tant qu'il reste du texte non enregistré.
    pub fn holds_close(&self) -> bool {
        let state = self.state();
        state.ready && state.dirty
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::fs;
    use std::rc::Rc;

    use super::*;
    use crate::disk::trace;
    use crate::testing::Folder;

    fn session(folder: &Folder) -> Session {
        Session::new(folder.path("donnees\\recents.txt"))
    }

    fn open(session: &Session, path: &Path) -> String {
        session.grant(vec![path.to_path_buf()]).remove(0).id
    }

    fn text(text: &str) -> Option<Expect> {
        Some(Expect::Text(text.into()))
    }

    #[test]
    fn jetons_distincts_et_longs() {
        let folder = Folder::new();
        let session = session(&folder);
        let path = folder.write("a.md", b"a");
        let (first, second) = (open(&session, &path), open(&session, &path));
        assert_eq!(first.len(), 32);
        assert_ne!(first, second);
    }

    #[test]
    fn document_ouvert_lu_et_enregistre() {
        let folder = Folder::new();
        let session = session(&folder);
        let path = folder.write("a.md", b"avant");
        let id = open(&session, &path);
        assert_eq!(session.read(&id).unwrap().text, "avant");
        assert_eq!(session.save(&id, "après", text("avant")), Ok(Saved::Written));
        assert_eq!(fs::read_to_string(&path).unwrap(), "après");
    }

    #[test]
    fn jeton_inconnu_rendu_ou_chemin_sans_aucun_acces() {
        let folder = Folder::new();
        let session = session(&folder);
        let path = folder.write("a.md", b"secret");
        let released = open(&session, &path);
        session.release(&released);
        trace::take();
        for id in ["0123456789abcdef0123456789abcdef", released.as_str(), path.to_str().unwrap(), ""] {
            assert_eq!(session.read(id), Err(ReadError::Refused));
            assert_eq!(session.save(id, "x", Some(Expect::Anything)), Err(SaveError::Refused));
            assert_eq!(session.save(id, "x", text("secret")), Err(SaveError::Refused));
            assert_eq!(session.image(id, "a.png"), Err(ImageError::Refused));
            assert_eq!(session.add_image(id, b"x", "png"), Err(ImageError::Refused));
            assert_eq!(session.follow(Some(id), "https://exemple.fr"), None);
        }
        assert_eq!(trace::take(), Vec::<PathBuf>::new());
        assert_eq!(fs::read(&path).unwrap(), b"secret");
    }

    #[test]
    fn document_ouvert_jamais_ecrase_sans_controle() {
        let folder = Folder::new();
        let session = session(&folder);
        let path = folder.write("a.md", b"avant");
        let id = open(&session, &path);
        assert_eq!(session.save(&id, "x", None), Err(SaveError::Refused));
        assert_eq!(session.save(&id, "x", Some(Expect::Anything)), Err(SaveError::Refused));
        assert_eq!(fs::read(&path).unwrap(), b"avant");
    }

    #[test]
    fn destination_choisie_ecrite_une_seule_fois_sans_controle() {
        let folder = Folder::new();
        let session = session(&folder);
        let path = folder.write("choisi.md", b"ancien");
        let id = session.grant_destination(path.clone()).id;
        // Avant d'être écrite, elle ne donne aucun autre droit.
        assert_eq!(session.read(&id), Err(ReadError::Refused));
        assert_eq!(session.image(&id, "a.png"), Err(ImageError::Refused));
        assert_eq!(session.add_image(&id, b"x", "png"), Err(ImageError::Refused));
        assert_eq!(session.save(&id, "neuf", None), Ok(Saved::Written));
        assert_eq!(session.save(&id, "encore", None), Err(SaveError::Refused));
        // Ensuite, un document ordinaire.
        assert_eq!(session.read(&id).unwrap().text, "neuf");
        assert_eq!(session.save(&id, "encore", text("neuf")), Ok(Saved::Written));
    }

    #[test]
    fn destination_gardee_apres_un_echec() {
        let folder = Folder::new();
        let session = session(&folder);
        let path = folder.path("neuf.md");
        let id = session.grant_destination(path.clone()).id;
        trace::fail_next("écriture", 112);
        assert!(matches!(session.save(&id, "x", None), Err(SaveError::Failed(_))));
        assert_eq!(session.save(&id, "x", None), Ok(Saved::Written));
    }

    #[test]
    fn permission_prise_avant_l_ecriture() {
        let folder = Folder::new();
        let session = Rc::new(session(&folder));
        let id = session.grant_destination(folder.path("neuf.md")).id;
        let (other, same) = (session.clone(), id.clone());
        let still_free = Rc::new(Cell::new(None));
        let seen = still_free.clone();
        // Au moment d'écrire, la permission ne doit plus être disponible pour un second ordre.
        trace::at("création", move || seen.set(other.state().documents.get(&same).map(|e| e.destination)));
        assert_eq!(session.save(&id, "x", None), Ok(Saved::Written));
        assert_eq!(still_free.get(), Some(false));
    }

    #[test]
    fn documents_en_attente_jusqu_a_la_page_prete() {
        let folder = Folder::new();
        let session = session(&folder);
        let (a, b) = (folder.write("a.md", b"a"), folder.write("b.md", b"b"));
        assert_eq!(session.deliver(vec![a.clone()]), Vec::new());
        let waiting = session.ready();
        assert_eq!(waiting.len(), 1);
        assert_eq!(session.read(&waiting[0].id).unwrap().text, "a");
        let direct = session.deliver(vec![b.clone()]);
        assert_eq!(direct.len(), 1);
        assert_eq!(direct[0].path, b);
        assert_eq!(session.ready(), Vec::new());
    }

    #[test]
    fn arguments_du_lancement() {
        let folder = Folder::new();
        let a = folder.write("a.md", b"a");
        folder.write("b.txt", b"b");
        fs::create_dir(folder.path("dossier.md")).unwrap();
        let given = ["--option.md", "a.md", "absent.md", "b.txt", "dossier.md"].map(String::from);
        assert_eq!(arguments(given, &folder.path("")), vec![a]);
    }

    #[test]
    fn recents_tenus_ici_et_gardes() {
        let folder = Folder::new();
        let session = session(&folder);
        let paths: Vec<PathBuf> = (0..10).map(|i| folder.write(&format!("{i}.md"), b"x")).collect();
        for path in &paths {
            session.read(&open(&session, path)).unwrap();
        }
        let expected: Vec<PathBuf> = paths.iter().rev().take(MAX_RECENTS).cloned().collect();
        assert_eq!(session.recents(), expected);
        assert_eq!(super::Session::new(folder.path("donnees\\recents.txt")).recents(), expected);
        // Rouvrir un document le remet en tête, sans doublon.
        session.read(&open(&session, &paths[5])).unwrap();
        assert_eq!(session.recents()[0], paths[5]);
        assert_eq!(session.recents().len(), MAX_RECENTS);
        assert_eq!(session.recents().iter().filter(|p| **p == paths[5]).count(), 1);
    }

    #[test]
    fn relecture_sans_reordonner_les_recents() {
        let folder = Folder::new();
        let session = session(&folder);
        let (a, b) = (folder.write("a.md", b"a"), folder.write("b.md", b"b"));
        let first = open(&session, &a);
        session.read(&first).unwrap();
        session.read(&open(&session, &b)).unwrap();
        // La veille du disque relit sans cesse les documents ouverts.
        session.read(&first).unwrap();
        assert_eq!(session.recents(), vec![b, a]);
    }

    #[test]
    fn enregistrement_remet_en_tete_des_recents() {
        let folder = Folder::new();
        let session = session(&folder);
        let (a, b) = (folder.write("a.md", b"a"), folder.write("b.md", b"b"));
        let first = open(&session, &a);
        session.read(&first).unwrap();
        session.read(&open(&session, &b)).unwrap();
        session.save(&first, "a2", text("a")).unwrap();
        assert_eq!(session.recents(), vec![a, b]);
    }

    #[test]
    fn recents_ecrits_sans_retenir_la_fenetre() {
        let folder = Folder::new();
        let session = Rc::new(session(&folder));
        let id = open(&session, &folder.write("a.md", b"a"));
        let free = Rc::new(Cell::new(None));
        let (other, seen) = (session.clone(), free.clone());
        trace::at("liste", move || seen.set(Some(other.state.try_lock().is_ok())));
        session.read(&id).unwrap();
        assert_eq!(free.get(), Some(true));
    }

    #[test]
    fn presence_constatee_en_examinant_chaque_raccourci() {
        let folder = Folder::new();
        fs::create_dir(folder.path("sous")).unwrap();
        let a = folder.write("sous\\a.md", b"a");
        let b = folder.write("b.md", b"b");
        let session = session(&folder);
        let id = open(&session, &b);
        trace::take();
        assert_eq!(arguments(["sous\\a.md".to_string()], &folder.path("")), vec![a.clone()]);
        assert!(trace::take().contains(&folder.path("sous")));
        assert_eq!(session.follow(Some(&id), "sous/a.md"), Some(Followed::Document { path: a, elsewhere: false }));
        assert!(trace::take().contains(&folder.path("sous")));
    }

    #[test]
    fn ecritures_en_cours_attendues() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::thread;
        use std::time::Duration;
        let folder = Folder::new();
        let session = session(&folder);
        session.wait_for_writes();
        assert!(!session.is_writing());
        let (first, second) = (session.writing(), session.writing());
        drop(first);
        assert!(session.is_writing());
        let finished = Arc::new(AtomicBool::new(false));
        let seen = finished.clone();
        let writer = thread::spawn(move || {
            thread::sleep(Duration::from_millis(150));
            seen.store(true, Ordering::SeqCst);
            drop(second);
        });
        session.wait_for_writes();
        assert!(finished.load(Ordering::SeqCst));
        assert!(!session.is_writing());
        writer.join().unwrap();
    }

    #[test]
    fn document_illisible_absent_des_recents() {
        let folder = Folder::new();
        let session = session(&folder);
        assert_eq!(session.read(&open(&session, &folder.path("absent.md"))), Err(ReadError::Missing));
        assert_eq!(session.recents(), Vec::<PathBuf>::new());
    }

    #[test]
    fn destination_ecrite_inscrite_dans_les_recents() {
        let folder = Folder::new();
        let session = session(&folder);
        let path = folder.path("neuf.md");
        let id = session.grant_destination(path.clone()).id;
        assert_eq!(session.recents(), Vec::<PathBuf>::new());
        session.save(&id, "x", None).unwrap();
        assert_eq!(session.recents(), vec![path]);
    }

    #[test]
    fn recent_ouvert_seulement_s_il_est_dans_la_liste() {
        let folder = Folder::new();
        let session = session(&folder);
        let (a, b) = (folder.write("a.md", b"a"), folder.write("b.md", b"b"));
        session.read(&open(&session, &a)).unwrap();
        assert_eq!(session.open_recent(&b), None);
        let again = session.open_recent(&a).unwrap();
        assert_eq!(session.read(&again.id).unwrap().text, "a");
    }

    #[test]
    fn liste_des_recents_abimee_sans_effet() {
        let folder = Folder::new();
        fs::create_dir(folder.path("donnees")).unwrap();
        let good = folder.path("a.md");
        let mut bytes = format!("pas un chemin\nC:\\outil.exe\n{}\n", good.display()).into_bytes();
        bytes.extend([0xff, 0xfe, b'\n']);
        folder.write("donnees\\recents.txt", &bytes);
        assert_eq!(session(&folder).recents(), vec![good]);
    }

    #[test]
    fn liens_suivis_ou_ignores() {
        let folder = Folder::new();
        let session = session(&folder);
        let a = folder.write("a.md", b"a");
        let b = folder.write("b.md", b"b");
        let id = open(&session, &a);
        assert_eq!(session.follow(Some(&id), "b.md#titre"), Some(Followed::Document { path: b, elsewhere: false }));
        assert_eq!(session.follow(Some(&id), "absent.md"), None);
        assert_eq!(session.follow(Some(&id), "file:///c:/windows"), None);
        assert_eq!(
            session.follow(None, "https://exemple.fr"),
            Some(Followed::Outside("https://exemple.fr".into()))
        );
        assert_eq!(session.follow(None, "b.md"), None);
    }

    #[test]
    fn document_hors_du_dossier_a_confirmer() {
        use std::process::Command;
        let folder = Folder::new();
        for name in ["recu", "recu-bis", "ailleurs"] {
            fs::create_dir(folder.path(name)).unwrap();
        }
        fs::create_dir(folder.path("recu\\sous")).unwrap();
        let source = folder.write("recu\\a.md", b"a");
        folder.write("recu\\sous\\b.md", b"b");
        folder.write("recu-bis\\c.md", b"c");
        folder.write("ailleurs\\d.md", b"d");
        let junction = Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(folder.path("recu\\voisin"))
            .arg(folder.path("ailleurs"))
            .output()
            .unwrap();
        assert!(junction.status.success());
        let session = session(&folder);
        let id = open(&session, &source);
        let elsewhere = |id: Option<&str>, href: &str| match session.follow(id, href) {
            Some(Followed::Document { elsewhere, .. }) => elsewhere,
            other => panic!("{href} : {other:?}"),
        };
        assert!(!elsewhere(Some(&id), "sous/b.md"));
        assert!(!elsewhere(Some(&id), "A.MD"));
        assert!(elsewhere(Some(&id), "../ailleurs/d.md"));
        // Un dossier dont le nom commence pareil n'est pas le même.
        assert!(elsewhere(Some(&id), "../recu-bis/c.md"));
        assert!(elsewhere(Some(&id), "voisin/d.md"));
        // Le raccourci est remplacé par ce qu'il désigne : c'est ce qui sera montré et ouvert.
        let Some(Followed::Document { path, .. }) = session.follow(Some(&id), "voisin/d.md") else { panic!() };
        assert!(path.ends_with("ailleurs\\d.md") && !path.to_string_lossy().starts_with("\\\\?"), "{path:?}");
        let absolute = folder.path("recu\\a.md").to_string_lossy().replace('\\', "/");
        assert!(elsewhere(None, &absolute));
    }

    #[test]
    fn ecriture_choisie_par_l_utilisateur_sans_question() {
        let folder = Folder::new();
        let session = session(&folder);
        let path = folder.write("a.md", b"a");
        assert_eq!(session.doubt(&open(&session, &path)), None);
        assert_eq!(session.doubt(&session.deliver(vec![path.clone()]).first().map_or_else(String::new, |o| o.id.clone())), None);
        assert_eq!(session.doubt(&session.grant_destination(folder.path("neuf.md")).id), None);
        assert_eq!(session.doubt("inconnu"), None);
    }

    #[test]
    fn document_ouvert_par_la_page_ecrit_seulement_apres_accord() {
        let folder = Folder::new();
        let session = session(&folder);
        let path = folder.write("a.md", b"avant");
        session.ready();
        let followed = session.deliver_followed(path.clone()).remove(0).id;
        session.read(&followed).unwrap();
        let recent = session.open_recent(&path).unwrap().id;
        for id in [&followed, &recent] {
            // La lecture reste permise.
            assert_eq!(session.read(id).unwrap().text, "avant");
            assert_eq!(session.doubt(id).map(|d| d.1), Some(Doubt::FromPage));
            assert_eq!(session.save(id, "volé", text("avant")), Err(SaveError::Declined));
            assert_eq!(session.add_image(id, b"x", "png"), Err(ImageError::Declined));
        }
        assert_eq!(fs::read_to_string(&path).unwrap(), "avant");
        assert!(!folder.path("a.assets").exists());
        session.consent(&recent);
        assert_eq!(session.save(&recent, "après", text("avant")), Ok(Saved::Written));
        assert!(session.add_image(&recent, b"x", "png").is_ok());
        // L'accord ne vaut que pour le jeton qui l'a reçu.
        assert_eq!(session.save(&followed, "volé", text("après")), Err(SaveError::Declined));
    }

    #[test]
    fn document_d_un_partage_ecrit_seulement_apres_accord() {
        let folder = Folder::new();
        let session = session(&folder);
        let id = open(&session, Path::new("\\\\serveur-inexistant\\partage\\a.md"));
        trace::take();
        assert_eq!(session.doubt(&id).map(|d| d.1), Some(Doubt::Network));
        assert_eq!(session.save(&id, "x", text("")), Err(SaveError::Declined));
        // Aucun serveur n'a été joint pour le savoir.
        assert!(trace::take().is_empty());
    }

    #[test]
    fn adresse_d_image_decodee_une_fois() {
        assert_eq!(image_request("/ab/photo%2520x.png"), Some(("ab", "photo%20x.png".into())));
        assert_eq!(image_request("/ab/..%2Fa.png"), Some(("ab", "../a.png".into())));
        assert_eq!(image_request("/ab"), None);
        assert_eq!(image_request("/ab/%ff.png"), None);
    }

    #[test]
    fn fermeture_retenue_seulement_avec_du_texte_non_enregistre() {
        let folder = Folder::new();
        let session = session(&folder);
        assert!(!session.holds_close());
        session.set_dirty(true);
        // Une page qui n'a pas démarré ne peut rien retenir.
        assert!(!session.holds_close());
        session.ready();
        assert!(session.holds_close());
        session.set_dirty(false);
        assert!(!session.holds_close());
    }
}
