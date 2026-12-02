//! Lecture et enregistrement d'un document.
//!
//! Enregistrement ordinaire, sur un disque Windows local (NTFS), résultat [`Saved::Written`] :
//! - un fichier dont le contenu ne change pas n'est jamais réécrit ;
//! - la nouvelle version est préparée dans un fichier voisin, puis renommée par-dessus le
//!   document en une seule opération : même si le programme est arrêté en route, le nom désigne
//!   l'ancienne version ou la nouvelle, jamais rien ni un mélange ;
//! - le fichier voisin reçoit les droits d'accès du document avant son contenu ;
//! - pendant la comparaison et le remplacement, aucun autre programme ne peut écrire dans le
//!   document, et deux enregistrements de l'application passent l'un après l'autre ;
//! - règles d'accès, attributs cachés ou système, date de création et flux annexes sont gardés.
//!
//! Écriture sur place, résultat [`Saved::InPlace`] : quand Windows interdit le remplacement
//! (dossier sans droit de créer ou de supprimer, programme qui retient le fichier), on écrit
//! dans le document comme la version 1.2.0 ; un arrêt en pleine écriture peut alors l'abîmer.
//!
//! Limites : un programme qui remplace le document par renommage pendant que sa nouvelle version
//! se prépare (quelques dizaines de millisecondes) est écrasé. Après remplacement, le
//! propriétaire du fichier est l'utilisateur, la compression NTFS et les marques d'héritage des
//! droits sont perdues, et les liens physiques gardent l'ancienne version. Un document neuf est
//! écrit directement. Une coupure de courant n'est couverte que par le système de fichiers. Un
//! arrêt en route peut laisser un fichier `.~mdreader-*.tmp` à côté du document. Partages réseau
//! et clés USB non éprouvés.

use std::fs::{File, Metadata};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, PoisonError};
use std::thread::sleep;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

use crate::disk;
use crate::rules::{follow, is_text_path};

pub const MAX_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Content {
    /// Texte tel qu'il est sur le disque, marque d'ordre des octets comprise.
    pub text: String,
    /// Faux : le fichier n'est pas en UTF-8, il ne doit pas être enregistré.
    pub utf8: bool,
    /// Empreinte des octets du disque.
    pub stamp: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ReadError {
    /// Pas un document texte.
    Refused,
    TooBig,
    /// Le fichier n'existe plus. Un serveur ou un lecteur injoignable n'est pas une absence.
    Missing,
    Unreadable(String),
}

/// Ce que l'on s'attend à trouver sur le disque avant d'écrire.
#[derive(Debug, Clone)]
pub enum Expect {
    /// Destination choisie dans la boîte « Enregistrer sous », qui a déjà demandé confirmation.
    Anything,
    Text(String),
    /// Empreinte vue au dernier conflit ; `None` : le fichier était absent.
    Stamp(Option<String>),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Saved {
    /// Rien à écrire : le disque contient déjà ce texte.
    Unchanged,
    Written,
    /// Écrit dans le document lui-même : sans la garantie contre une interruption.
    InPlace,
}

#[derive(Debug, PartialEq, Eq)]
pub enum SaveError {
    Refused,
    /// L'utilisateur n'a pas autorisé cette écriture.
    Declined,
    /// Le disque n'est pas dans l'état attendu ; `None` : le fichier a disparu.
    Conflict(Option<Content>),
    /// Un autre programme tient le fichier.
    Busy,
    Failed(String),
}

pub fn stamp(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn content(bytes: Vec<u8>) -> Content {
    let stamp = stamp(&bytes);
    match String::from_utf8(bytes) {
        // Un octet nul trahit un autre encodage (UTF-16 sans marque) : lecture seule.
        Ok(text) => Content { utf8: !text.contains('\0'), text, stamp },
        Err(error) => Content { text: String::from_utf8_lossy(error.as_bytes()).into_owned(), utf8: false, stamp },
    }
}

// Codes d'erreur Windows.
const FILE_NOT_FOUND: i32 = 2;
const PATH_NOT_FOUND: i32 = 3;
const ACCESS_DENIED: i32 = 5;
const SHARING_VIOLATION: i32 = 32;
const LOCK_VIOLATION: i32 = 33;
const FILE_EXISTS: i32 = 80;
const ALREADY_EXISTS: i32 = 183;

/// Les enregistrements passent un par un : deux commandes sur le même fichier ne peuvent pas
/// réussir toutes les deux à partir du même état.
static SAVING: Mutex<()> = Mutex::new(());

/// Vrai seulement pour une absence constatée : le dossier racine répond et le fichier n'y est pas.
fn is_missing(path: &Path, error: &io::Error) -> bool {
    match error.raw_os_error() {
        Some(FILE_NOT_FOUND) => true,
        Some(PATH_NOT_FOUND) => path.ancestors().last().is_some_and(|root| disk::metadata(root).is_ok()),
        _ => false,
    }
}

fn read_bytes(path: &Path) -> Result<Vec<u8>, ReadError> {
    let failed = |error: io::Error| {
        if is_missing(path, &error) {
            ReadError::Missing
        } else {
            ReadError::Unreadable(error.to_string())
        }
    };
    let mut file = disk::open(path).map_err(failed)?;
    disk::read_bounded(&mut file, MAX_BYTES).map_err(failed)?.ok_or(ReadError::TooBig)
}

pub fn read(path: &Path) -> Result<Content, ReadError> {
    if !is_text_path(path) {
        return Err(ReadError::Refused);
    }
    let real = match locate(path) {
        Ok(real) => real,
        Err(Unfound::Refused) => return Err(ReadError::Refused),
        Err(Unfound::Failed(message)) => return Err(ReadError::Unreadable(message)),
    };
    read_bytes(&real).map(content)
}

fn matches(expect: &Expect, current: Option<&[u8]>) -> bool {
    match expect {
        Expect::Anything => true,
        Expect::Text(text) => current == Some(text.as_bytes()),
        Expect::Stamp(wanted) => current.map(stamp) == *wanted,
    }
}

/// Forme ordinaire d'un chemin que Windows rend sous sa forme longue.
pub fn ordinary(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    PathBuf::from(match text.strip_prefix("\\\\?\\UNC\\") {
        Some(rest) => format!("\\\\{rest}"),
        None => text.strip_prefix("\\\\?\\").unwrap_or(&text).to_string(),
    })
}

enum Unfound {
    Refused,
    Failed(String),
}

/// Chemin réellement lu ou écrit. Les raccourcis sont suivis un à un, jamais vers un autre
/// serveur, et la destination doit elle aussi être un document texte.
fn locate(path: &Path) -> Result<PathBuf, Unfound> {
    let followed = follow(path, disk::link_target).ok_or(Unfound::Refused)?;
    let judged = |found: PathBuf| {
        if is_text_path(&ordinary(&found)) {
            Ok(found)
        } else {
            Err(Unfound::Refused)
        }
    };
    match disk::real_path(&followed) {
        // Windows rend le nom complet : un nom court ne déguise pas une autre extension.
        Ok(real) => judged(real),
        Err(error) if is_missing(&followed, &error) => {
            let (Some(folder), Some(name)) = (followed.parent(), followed.file_name()) else {
                return Err(Unfound::Refused);
            };
            match disk::real_path(folder) {
                Ok(real) => judged(real.join(name)),
                Err(error) if is_missing(folder, &error) => judged(followed),
                Err(error) => Err(Unfound::Failed(error.to_string())),
            }
        }
        // Système qui ne sait pas nommer le fichier, ou gêne passagère : l'ouverture tranchera.
        Err(_) => judged(followed),
    }
}

/// Chemin réel d'un document présent. Les raccourcis sont examinés un à un avant d'être
/// approchés : constater une présence ne contacte aucun autre serveur.
pub fn present(path: &Path) -> Option<PathBuf> {
    if !is_text_path(path) {
        return None;
    }
    let real = locate(path).ok()?;
    disk::metadata(&real).is_ok_and(|m| m.is_file()).then_some(real)
}

/// Fichier voisin en préparation, effacé s'il n'a pas pris la place du document.
struct Staged(PathBuf);

impl Staged {
    fn beside(target: &Path) -> Staged {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.subsec_nanos());
        let unique = COUNTER.fetch_add(1, Ordering::Relaxed);
        Staged(target.with_file_name(format!(".~mdreader-{}-{nanos:09}-{unique}.tmp", std::process::id())))
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        let _ = disk::remove_file(&self.0);
    }
}

/// Essais avant de déclarer le fichier occupé (antivirus, synchronisation).
const ATTEMPTS: u32 = 6;
const PAUSE: Duration = Duration::from_millis(50);

pub fn save(path: &Path, text: &str, expect: &Expect) -> Result<Saved, SaveError> {
    if !is_text_path(path) {
        return Err(SaveError::Refused);
    }
    let next = text.as_bytes();
    if next.len() as u64 > MAX_BYTES {
        return Err(SaveError::Failed("le document dépasse 20 Mo".into()));
    }
    let _one_at_a_time = SAVING.lock().unwrap_or_else(PoisonError::into_inner);
    let target = match locate(path) {
        Ok(target) => target,
        Err(Unfound::Refused) => return Err(SaveError::Refused),
        Err(Unfound::Failed(message)) => return Err(SaveError::Failed(message)),
    };
    let outcome = match retry(|| substitute(&target, next, expect)) {
        Err(Stop::Blocked | Stop::Forbidden) => retry(|| overwrite(&target, next, expect)),
        outcome => outcome,
    };
    outcome.map_err(|stop| match stop {
        Stop::End(error) => error,
        _ => SaveError::Busy,
    })
}

enum Stop {
    End(SaveError),
    /// Gêne passagère : un autre programme écrit le fichier, ou il vient d'apparaître.
    Again,
    /// Le remplacement est empêché pour l'instant.
    Blocked,
    /// Les droits d'accès interdisent le remplacement.
    Forbidden,
}

fn retry(mut once: impl FnMut() -> Result<Saved, Stop>) -> Result<Saved, Stop> {
    for _ in 1..ATTEMPTS {
        match once() {
            Err(Stop::Again | Stop::Blocked) => sleep(PAUSE),
            outcome => return outcome,
        }
    }
    once()
}

fn failed(error: io::Error) -> Stop {
    Stop::End(SaveError::Failed(error.to_string()))
}

fn held_or_failed(error: io::Error) -> Stop {
    match error.raw_os_error() {
        Some(SHARING_VIOLATION | LOCK_VIOLATION) => Stop::Again,
        _ => failed(error),
    }
}

/// Erreur pendant la préparation du remplacement.
fn preparing(error: io::Error) -> Stop {
    match error.raw_os_error() {
        Some(ACCESS_DENIED) => Stop::Forbidden,
        _ => held_or_failed(error),
    }
}

/// Erreur qui touche le remplacement lui-même.
fn replacing(error: io::Error) -> Stop {
    match error.raw_os_error() {
        Some(ACCESS_DENIED) => Stop::Forbidden,
        Some(SHARING_VIOLATION | LOCK_VIOLATION) => Stop::Blocked,
        _ => failed(error),
    }
}

/// Lit le document ouvert et décide s'il y a quelque chose à écrire.
fn compare(file: &mut File, target: &Path, next: &[u8], expect: &Expect) -> Result<Option<Metadata>, Stop> {
    let current = disk::read_bounded(file, MAX_BYTES)
        .map_err(failed)?
        .ok_or_else(|| Stop::End(SaveError::Failed("le fichier du disque dépasse 20 Mo".into())))?;
    if current == next {
        return Ok(None);
    }
    if !matches(expect, Some(&current)) {
        return Err(Stop::End(SaveError::Conflict(Some(content(current)))));
    }
    let info = disk::metadata(target).map_err(failed)?;
    if info.permissions().readonly() {
        return Err(Stop::End(SaveError::Failed("le fichier est en lecture seule".into())));
    }
    Ok(Some(info))
}

/// Un essai : comparer puis remplacer, sans que personne puisse écrire entre les deux.
fn substitute(target: &Path, next: &[u8], expect: &Expect) -> Result<Saved, Stop> {
    match disk::open_denying_writers(target) {
        // Tant que `guard` vit, personne d'autre ne peut écrire dans le document.
        Ok(mut guard) => {
            let Some(info) = compare(&mut guard, target, next, expect)? else { return Ok(Saved::Unchanged) };
            let created = info.created().map_err(failed)?;
            disk::check_replaceable(target).map_err(replacing)?;
            let staged = Staged::beside(target);
            disk::create_private(target, &staged.0).map_err(preparing)?;
            disk::copy_over(target, &staged.0).map_err(preparing)?;
            disk::rewrite(&staged.0, next, created).map_err(preparing)?;
            disk::rename_over(&staged.0, target).map_err(|error| match error.raw_os_error() {
                // Un programme qui lit sans autoriser le remplacement.
                Some(ACCESS_DENIED) => Stop::Blocked,
                _ => replacing(error),
            })?;
            Ok(Saved::Written)
        }
        Err(error) if is_missing(target, &error) => {
            if !matches(expect, None) {
                return Err(Stop::End(SaveError::Conflict(None)));
            }
            // Rien à préserver : le document neuf est écrit directement, sans jamais écraser.
            disk::write_new(target, next).map_err(|error| match error.raw_os_error() {
                // Apparu entre-temps : on repasse par la comparaison.
                Some(FILE_EXISTS | ALREADY_EXISTS) => Stop::Again,
                _ => failed(error),
            })?;
            Ok(Saved::Written)
        }
        Err(error) => Err(held_or_failed(error)),
    }
}

/// Repli quand le remplacement est interdit : écrire dans le document, seul à pouvoir le faire.
fn overwrite(target: &Path, next: &[u8], expect: &Expect) -> Result<Saved, Stop> {
    let mut file = match disk::open_for_overwrite(target) {
        Ok(file) => file,
        Err(error) if is_missing(target, &error) => return Err(Stop::End(SaveError::Conflict(None))),
        Err(error) => return Err(held_or_failed(error)),
    };
    if compare(&mut file, target, next, expect)?.is_none() {
        return Ok(Saved::Unchanged);
    }
    disk::overwrite(&mut file, next).map_err(failed)?;
    Ok(Saved::InPlace)
}

#[cfg(test)]
mod tests {
    #[test]
    fn un_octet_nul_interdit_d_ecrire() {
        assert!(!super::content(b"a\0b\0".to_vec()).utf8);
        assert!(super::content(b"ab".to_vec()).utf8);
    }

    use std::fs;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::process::Command;
    use std::time::Instant;

    use super::*;
    use crate::disk::trace;
    use crate::testing::Folder;

    fn expect(text: &str) -> Expect {
        Expect::Text(text.into())
    }

    #[test]
    fn lecture_fidele() {
        let dir = Folder::new();
        for (name, bytes) in [("lf.md", "a\nb\n"), ("crlf.md", "a\r\nb\r\n"), ("bom.md", "\u{feff}é\r\n"), ("vide.md", "")] {
            let path = dir.write(name, bytes.as_bytes());
            let got = read(&path).unwrap();
            assert_eq!((got.text.as_str(), got.utf8), (bytes, true), "{name}");
            assert_eq!(got.stamp, stamp(bytes.as_bytes()));
        }
    }

    #[test]
    fn fichier_non_utf8_signale() {
        let dir = Folder::new();
        let got = read(&dir.write("ansi.md", &[0xC9, 0x74, 0xE9])).unwrap();
        assert!(!got.utf8);
        assert_eq!(got.stamp, stamp(&[0xC9, 0x74, 0xE9]));
    }

    #[test]
    fn lecture_refusee_sans_toucher_au_disque() {
        trace::take();
        for bad in ["C:\\d\\a.exe", "C:\\d\\a.bat:x.md", "\\\\.\\pipe\\a.md", "a.md"] {
            assert_eq!(read(Path::new(bad)), Err(ReadError::Refused), "{bad}");
            assert_eq!(save(Path::new(bad), "x", &Expect::Anything), Err(SaveError::Refused), "{bad}");
        }
        assert_eq!(trace::take(), Vec::<PathBuf>::new());
    }

    #[test]
    fn limite_de_taille() {
        let dir = Folder::new();
        let big = dir.write("gros.md", &vec![b'a'; MAX_BYTES as usize + 1]);
        assert_eq!(read(&big), Err(ReadError::TooBig));
        let edge = dir.write("juste.md", &vec![b'a'; MAX_BYTES as usize]);
        assert!(read(&edge).is_ok());
    }

    #[test]
    fn absence_constatee() {
        let dir = Folder::new();
        assert_eq!(read(&dir.path("rien.md")), Err(ReadError::Missing));
        assert_eq!(read(&dir.path("pas\\la\\rien.md")), Err(ReadError::Missing));
    }

    #[test]
    fn serveur_ou_lecteur_injoignable_n_est_pas_une_absence() {
        for path in ["\\\\mdreader.invalid\\p\\a.md", "Q:\\absent\\a.md"] {
            assert!(matches!(read(Path::new(path)), Err(ReadError::Unreadable(_))), "{path} : {:?}", read(Path::new(path)));
        }
    }

    #[test]
    fn contenu_identique_jamais_reecrit() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"\xEF\xBB\xBFun\r\n");
        let before = fs::metadata(&path).unwrap().modified().unwrap();
        sleep(Duration::from_millis(30));
        trace::take();
        for wanted in [expect("\u{feff}un\r\n"), expect("autre"), Expect::Stamp(None), Expect::Anything] {
            assert_eq!(save(&path, "\u{feff}un\r\n", &wanted), Ok(Saved::Unchanged));
        }
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), before);
        assert!(!trace::take().iter().any(|p| p.extension().is_some_and(|e| e == "tmp")), "un fichier voisin a été créé");
    }

    #[test]
    fn enregistrement_ordinaire_sans_reste() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"un\r\n");
        assert_eq!(save(&path, "deux\r\n", &expect("un\r\n")), Ok(Saved::Written));
        assert_eq!(fs::read(&path).unwrap(), b"deux\r\n");
        assert_eq!(save(&path, "trois", &Expect::Anything), Ok(Saved::Written));
        assert_eq!(save(&dir.path("neuf.txt"), "né", &Expect::Anything), Ok(Saved::Written));
        assert_eq!(dir.names(), ["a.md", "neuf.txt"]);
    }

    #[test]
    fn conflit_le_disque_reste_intact() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"a eux");
        let Err(SaveError::Conflict(Some(seen))) = save(&path, "a moi", &expect("v1")) else { panic!("pas de conflit") };
        assert_eq!(seen.text, "a eux");
        assert_eq!(fs::read(&path).unwrap(), b"a eux");
        // « Écraser » : accepté si le disque est toujours celui qu'on a vu, refusé sinon.
        let overwrite = Expect::Stamp(Some(seen.stamp));
        fs::write(&path, "encore autre").unwrap();
        assert!(matches!(save(&path, "a moi", &overwrite), Err(SaveError::Conflict(Some(_)))));
        fs::write(&path, "a eux").unwrap();
        assert_eq!(save(&path, "a moi", &overwrite), Ok(Saved::Written));
        assert_eq!(dir.names(), ["a.md"]);
    }

    #[test]
    fn conflit_fichier_disparu_puis_recree() {
        let dir = Folder::new();
        let path = dir.path("parti.md");
        assert_eq!(save(&path, "x", &expect("v1")), Err(SaveError::Conflict(None)));
        assert_eq!(dir.names(), Vec::<String>::new());
        assert_eq!(save(&path, "x", &Expect::Stamp(None)), Ok(Saved::Written));
        // Réapparu entre-temps : « Recréer » ne l'écrase pas.
        assert!(matches!(save(&path, "y", &Expect::Stamp(None)), Err(SaveError::Conflict(Some(_)))));
    }

    #[test]
    fn un_fichier_apparu_pendant_l_ecriture_n_est_pas_ecrase() {
        let dir = Folder::new();
        let path = dir.path("neuf.md");
        trace::fail_next("création", ALREADY_EXISTS);
        assert_eq!(save(&path, "x", &Expect::Stamp(None)), Ok(Saved::Written));
        assert_eq!(dir.names(), ["neuf.md"]);
    }

    #[test]
    fn echec_en_route_ancien_contenu_et_aucun_reste() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"ancien");
        let steps = [("création voisine", 112), ("copie", 112), ("écriture", 112), ("remplacement", 112), ("verrou", 5)];
        for (step, code) in steps {
            trace::fail_next(step, code);
            assert!(matches!(save(&path, "nouveau", &expect("ancien")), Err(SaveError::Failed(_))), "{step}");
            assert_eq!(fs::read(&path).unwrap(), b"ancien", "{step}");
            assert_eq!(dir.names(), ["a.md"], "{step}");
        }
    }

    #[test]
    fn gene_passagere_on_reessaie() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"ancien");
        trace::fail_next("verrou", SHARING_VIOLATION);
        assert_eq!(save(&path, "nouveau", &expect("ancien")), Ok(Saved::Written));
    }

    #[test]
    fn programme_en_train_d_ecrire() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"ancien");
        let other = fs::OpenOptions::new().append(true).share_mode(7).open(&path).unwrap();
        assert_eq!(save(&path, "nouveau", &expect("ancien")), Err(SaveError::Busy));
        assert_eq!(fs::read(&path).unwrap(), b"ancien");
        assert_eq!(dir.names(), ["a.md"]);
        drop(other);
        assert_eq!(save(&path, "nouveau", &expect("ancien")), Ok(Saved::Written));
    }

    #[test]
    fn personne_n_ecrit_pendant_la_comparaison() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"ancien");
        let guard = disk::open_denying_writers(&path).unwrap();
        assert!(fs::OpenOptions::new().append(true).open(&path).is_err());
        drop(guard);
        assert!(fs::OpenOptions::new().append(true).open(&path).is_ok());
    }

    #[test]
    fn lecture_seule_respectee() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"ancien");
        let mut rights = fs::metadata(&path).unwrap().permissions();
        rights.set_readonly(true);
        fs::set_permissions(&path, rights.clone()).unwrap();
        let refusal = SaveError::Failed("le fichier est en lecture seule".into());
        assert_eq!(save(&path, "nouveau", &expect("ancien")), Err(refusal));
        assert_eq!(fs::read(&path).unwrap(), b"ancien");
        assert_eq!(dir.names(), ["a.md"]);
        #[allow(clippy::permissions_set_readonly_false)]
        rights.set_readonly(false);
        fs::set_permissions(&path, rights).unwrap();
    }

    #[test]
    fn flux_et_attributs_conserves() {
        let dir = Folder::new();
        let path = dir.write("recu.md", b"ancien");
        // Marque « venu d'Internet » posée par Windows sur un fichier téléchargé.
        let mark = PathBuf::from(format!("{}:Zone.Identifier", path.display()));
        fs::write(&mark, "[ZoneTransfer]\r\nZoneId=3\r\n").unwrap();
        let born = fs::metadata(&path).unwrap().created().unwrap();
        sleep(Duration::from_millis(30));
        assert_eq!(save(&path, "nouveau", &expect("ancien")), Ok(Saved::Written));
        assert_eq!(fs::read_to_string(&mark).unwrap(), "[ZoneTransfer]\r\nZoneId=3\r\n");
        assert_eq!(fs::metadata(&path).unwrap().created().unwrap(), born);
    }

    fn command(program: &str, args: &[&str], path: &Path) -> String {
        let out = Command::new(program).arg(path).args(args).output().unwrap();
        assert!(out.status.success(), "{program} {args:?}");
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    #[test]
    fn droits_d_acces_conserves() {
        let dir = Folder::new();
        // Un droit ajouté au fichier, puis un fichier coupé des droits de son dossier.
        let changes: [(&str, &[&str]); 2] =
            [("ajout.md", &["/grant", "*S-1-1-0:(R)"]), ("coupe.md", &["/inheritance:d"])];
        for (name, change) in changes {
            let path = dir.write(name, b"ancien");
            let inherited = command("icacls", &[], &path);
            command("icacls", change, &path);
            let before = command("icacls", &[], &path);
            assert_ne!(before, inherited, "{name} : le témoin n'a rien changé");
            assert_eq!(save(&path, "nouveau", &expect("ancien")), Ok(Saved::Written), "{name}");
            assert_eq!(command("icacls", &[], &path), before, "{name}");
        }
    }

    #[test]
    fn attributs_conserves() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"ancien");
        assert!(Command::new("attrib").arg("+h").arg(&path).status().unwrap().success());
        let before = fs::metadata(&path).unwrap().file_attributes();
        assert_ne!(before & 2, 0, "fichier non caché : le témoin n'a rien changé");
        assert_eq!(save(&path, "nouveau", &expect("ancien")), Ok(Saved::Written));
        assert_eq!(fs::metadata(&path).unwrap().file_attributes(), before);
        assert_eq!(fs::read(&path).unwrap(), b"nouveau");
    }

    #[test]
    fn lecteur_qui_retient_le_fichier() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"ancien");
        let held = fs::OpenOptions::new().read(true).share_mode(1).open(&path).unwrap();
        assert_eq!(save(&path, "nouveau", &expect("ancien")), Err(SaveError::Busy));
        assert_eq!(fs::read(&path).unwrap(), b"ancien");
        assert_eq!(dir.names(), ["a.md"]);
        drop(held);
        assert_eq!(save(&path, "nouveau", &expect("ancien")), Ok(Saved::Written));
    }

    #[test]
    fn un_document_neuf_n_ecrase_jamais() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"present");
        assert!(disk::write_new(&path, b"neuf").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"present");
    }

    #[test]
    fn dossier_du_document_disparu() {
        let dir = Folder::new();
        let path = dir.path("parti\\a.md");
        assert_eq!(save(&path, "x", &expect("v1")), Err(SaveError::Conflict(None)));
        assert!(matches!(save(&path, "x", &Expect::Stamp(None)), Err(SaveError::Failed(_))));
    }

    #[test]
    fn deux_enregistrements_simultanes() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"v1");
        for round in 0..60 {
            fs::write(&path, "v1").unwrap();
            let outcomes: Vec<_> = std::thread::scope(|scope| {
                let both = ["un", "deux"].map(|text| {
                    let path = &path;
                    scope.spawn(move || save(path, text, &expect("v1")))
                });
                both.into_iter().map(|t| t.join().unwrap()).collect()
            });
            let written = outcomes.iter().filter(|o| **o == Ok(Saved::Written)).count();
            let refused = outcomes.iter().filter(|o| matches!(o, Err(SaveError::Conflict(_)))).count();
            assert_eq!((written, refused), (1, 1), "tour {round} : {outcomes:?}");
        }
    }

    #[test]
    fn gene_exclusive_de_courte_duree() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"ancien");
        let held = fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
        let release = std::thread::spawn(move || {
            sleep(Duration::from_millis(100));
            drop(held);
        });
        assert_eq!(save(&path, "nouveau", &expect("ancien")), Ok(Saved::Written));
        release.join().unwrap();
    }

    #[test]
    fn personne_n_ecrit_pendant_la_preparation() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"ancien");
        for step in ["création voisine", "copie", "écriture", "remplacement"] {
            fs::write(&path, "ancien").unwrap();
            let (seen, probe) = (std::rc::Rc::new(std::cell::Cell::new(None)), path.clone());
            let note = seen.clone();
            trace::at(step, move || note.set(Some(fs::OpenOptions::new().append(true).open(&probe).is_ok())));
            assert_eq!(save(&path, "nouveau", &expect("ancien")), Ok(Saved::Written), "{step}");
            assert_eq!(seen.get(), Some(false), "{step} : un autre programme a pu écrire");
        }
    }

    fn me() -> String {
        String::from_utf8_lossy(&Command::new("whoami").output().unwrap().stdout).trim().to_string()
    }

    /// Vrai si les droits du fichier nomment « Tout le monde ».
    fn names_everyone(path: &Path) -> bool {
        let found = command("icacls", &["/findsid", "*S-1-1-0"], path);
        found.contains(&path.file_name().unwrap().to_string_lossy().into_owned())
    }

    #[test]
    fn contenu_jamais_plus_lisible_que_le_document() {
        let dir = Folder::new();
        command("icacls", &["/grant", "*S-1-1-0:(OI)(CI)(R)"], &dir.path(""));
        assert!(names_everyone(&dir.write("temoin.md", b"")), "le dossier ne partage rien : témoin nul");
        let path = dir.write("a.md", b"secret");
        command("icacls", &["/inheritance:r", "/grant:r", &format!("{}:(F)", me())], &path);
        assert!(!names_everyone(&path));
        for step in ["copie", "écriture"] {
            fs::write(&path, "secret").unwrap();
            let (seen, folder) = (std::rc::Rc::new(std::cell::Cell::new(None)), dir.path(""));
            let note = seen.clone();
            trace::at(step, move || {
                let staged = fs::read_dir(&folder).unwrap().map(|e| e.unwrap().path());
                let staged = staged.filter(|p| p.extension().is_some_and(|e| e == "tmp")).collect::<Vec<_>>();
                assert_eq!(staged.len(), 1);
                note.set(Some(names_everyone(&staged[0])));
            });
            assert_eq!(save(&path, "autre secret", &expect("secret")), Ok(Saved::Written), "{step}");
            assert_eq!(seen.get(), Some(false), "{step} : le fichier voisin est lisible par tous");
        }
    }

    /// Enregistre dans un dossier aux droits restreints, puis les rend pour le ménage.
    fn restricted(folder_rights: &str, file_rights: Option<&str>) {
        let dir = Folder::new();
        fs::create_dir(dir.path("d")).unwrap();
        let (folder, path) = (dir.path("d"), dir.path("d\\a.md"));
        if file_rights.is_none() {
            command("icacls", &["/inheritance:r", "/grant:r", &format!("{}:(OI)(CI){folder_rights}", me())], &folder);
        }
        fs::write(&path, "ancien").unwrap();
        if let Some(rights) = file_rights {
            command("icacls", &["/inheritance:r", "/grant:r", &format!("{}:{rights}", me())], &path);
            command("icacls", &["/inheritance:r", "/grant:r", &format!("{}:{folder_rights}", me())], &folder);
        }
        let outcome = save(&path, "nouveau", &expect("ancien"));
        let names: Vec<_> = fs::read_dir(&folder).unwrap().map(|e| e.unwrap().file_name()).collect();
        let text = fs::read_to_string(&path).unwrap();
        command("icacls", &["/grant", &format!("{}:(OI)(CI)(F)", me())], &folder);
        command("icacls", &["/grant", &format!("{}:(F)", me())], &path);
        assert_eq!(outcome, Ok(Saved::InPlace), "{folder_rights}");
        assert_eq!((names.len(), text.as_str()), (1, "nouveau"), "{names:?}");
    }

    #[test]
    fn dossier_sans_droit_de_supprimer() {
        restricted("(RX,W)", None);
    }

    #[test]
    fn dossier_sans_droit_de_creer() {
        restricted("(RX)", Some("(M)"));
    }

    #[test]
    fn lecteur_qui_interdit_le_remplacement() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"un texte assez long");
        let held = fs::OpenOptions::new().read(true).share_mode(3).open(&path).unwrap();
        assert_eq!(save(&path, "court", &expect("un texte assez long")), Ok(Saved::InPlace));
        assert_eq!(fs::read(&path).unwrap(), b"court");
        assert!(matches!(save(&path, "autre", &expect("faux")), Err(SaveError::Conflict(_))));
        assert_eq!(dir.names(), ["a.md"]);
        drop(held);
    }

    #[test]
    fn disque_plein_pendant_l_ecriture_sur_place() {
        let dir = Folder::new();
        let path = dir.write("a.md", b"ancien");
        let held = fs::OpenOptions::new().read(true).share_mode(3).open(&path).unwrap();
        trace::fail_next("réservation", 112);
        assert!(matches!(save(&path, "un texte plus long", &expect("ancien")), Err(SaveError::Failed(_))));
        assert_eq!(fs::read(&path).unwrap(), b"ancien");
        drop(held);
    }

    #[test]
    fn nom_court_qui_deguise_une_extension() {
        let dir = Folder::new();
        let long = dir.write("document.txtbat", b"@echo off");
        let short = crate::testing::short_name(&long);
        assert!(is_text_path(&short), "ce disque ne crée pas de noms courts : {short:?}");
        assert_eq!(read(&short), Err(ReadError::Refused));
        assert_eq!(save(&short, "x", &Expect::Anything), Err(SaveError::Refused));
        assert_eq!(fs::read(&long).unwrap(), b"@echo off");
    }

    #[test]
    fn document_atteint_par_une_jonction() {
        let dir = Folder::new();
        fs::create_dir(dir.path("vrai")).unwrap();
        dir.write("vrai\\a.md", b"un");
        let link = dir.path("porte");
        let made = Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&link).arg(dir.path("vrai")).output().unwrap();
        assert!(made.status.success());
        assert_eq!(read(&link.join("a.md")).unwrap().text, "un");
        assert_eq!(save(&link.join("a.md"), "deux", &expect("un")), Ok(Saved::Written));
        assert_eq!(fs::read(dir.path("vrai\\a.md")).unwrap(), b"deux");
        fs::remove_dir(&link).unwrap();
    }

    #[test]
    fn chemin_tres_long() {
        let dir = Folder::new();
        let deep = dir.path(&["d".repeat(80), "e".repeat(80), "f".repeat(80)].join("\\"));
        fs::create_dir_all(&deep).unwrap();
        let path = deep.join("a.md");
        assert_eq!(save(&path, "un", &Expect::Anything), Ok(Saved::Written));
        assert_eq!(save(&path, "deux", &expect("un")), Ok(Saved::Written));
        assert_eq!(read(&path).unwrap().text, "deux");
    }

    #[test]
    fn dossier_pris_pour_un_document() {
        let dir = Folder::new();
        fs::create_dir(dir.path("a.md")).unwrap();
        assert!(matches!(read(&dir.path("a.md")), Err(ReadError::Unreadable(_))));
        assert!(save(&dir.path("a.md"), "x", &Expect::Anything).is_err());
        assert_eq!(dir.names(), ["a.md"]);
    }

    const WRITER: &str = "MDCORE_ECRIVAIN";
    const SIZE: &str = "MDCORE_TAILLE";

    /// Programme secondaire des épreuves : enregistre sans fin, jusqu'à être tué.
    #[test]
    #[ignore]
    fn ecrivain() {
        let Ok(path) = std::env::var(WRITER) else { return };
        let size: usize = std::env::var(SIZE).unwrap().parse().unwrap();
        let (a, b) = ("a".repeat(size), "b".repeat(size));
        loop {
            let _ = save(Path::new(&path), &b, &Expect::Anything);
            let _ = save(Path::new(&path), &a, &Expect::Anything);
        }
    }

    struct Writer(std::process::Child);

    impl Writer {
        /// Lance l'écrivain et attend qu'un premier enregistrement soit terminé.
        fn start(path: &Path, size: usize) -> Writer {
            let before = fs::metadata(path).unwrap().modified().unwrap();
            let child = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "document::tests::ecrivain", "--ignored", "--nocapture"])
                .env(WRITER, path)
                .env(SIZE, size.to_string())
                .stdout(std::process::Stdio::null())
                .spawn()
                .unwrap();
            let writer = Writer(child);
            let start = Instant::now();
            while fs::metadata(path).and_then(|m| m.modified()).map_or(true, |m| m == before) {
                assert!(start.elapsed() < Duration::from_secs(20), "aucun enregistrement n'aboutit");
                sleep(Duration::from_millis(1));
            }
            writer
        }
    }

    impl Drop for Writer {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    /// Coupe l'écrivain à des moments variés et examine ce qu'il reste.
    fn interrupt(size: usize, rounds: u64) {
        let dir = Folder::new();
        let path = dir.write("a.md", &vec![b'a'; size]);
        let (mut absent, mut broken, mut during) = (0, 0, 0);
        for round in 0..rounds {
            let writer = Writer::start(&path, size);
            sleep(Duration::from_micros(round * 7919 % 60_000));
            drop(writer);
            match fs::read(&path) {
                Ok(bytes) => broken += usize::from(bytes.len() != size || bytes.iter().any(|&c| c != bytes[0])),
                Err(_) => {
                    absent += 1;
                    fs::write(&path, vec![b'a'; size]).unwrap();
                }
            }
            during += usize::from(dir.names().len() > 1);
            dir.remove_all_but("a.md");
        }
        println!("{size} octets, {rounds} coupures : {during} en cours d'enregistrement, {absent} document absent, {broken} abîmé");
        assert!(during > 0, "aucune coupure n'est tombée pendant un enregistrement : rien n'est prouvé");
        assert_eq!((absent, broken), (0, 0), "document absent ou abîmé");
    }

    #[test]
    fn programme_tue_pendant_un_gros_enregistrement() {
        interrupt(4 * 1024 * 1024, 60);
    }

    #[test]
    fn programme_tue_pendant_de_petits_enregistrements() {
        interrupt(64, 200);
    }

    /// Un autre programme qui regarde le document pendant les enregistrements le trouve toujours.
    #[test]
    fn document_jamais_absent_ni_partiel_pour_un_observateur() {
        let dir = Folder::new();
        let path = dir.write("a.md", &[b'a'; 64]);
        let _writer = Writer::start(&path, 64);
        let (mut looks, mut absent, mut broken, mut refused) = (0u32, 0u32, 0u32, 0u32);
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(3) {
            looks += 1;
            match fs::read(&path) {
                Ok(bytes) => broken += u32::from(bytes.len() != 64),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => absent += 1,
                Err(_) => refused += 1,
            }
        }
        println!("{looks} regards : {absent} document absent, {broken} partiel, {refused} refus passager");
        assert_eq!((absent, broken), (0, 0));
    }
}
