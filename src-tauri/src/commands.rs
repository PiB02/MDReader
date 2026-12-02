//! Commandes offertes à la page. Aucune n'accepte de chemin pour lire ou écrire : tout passe
//! par un jeton de la session. Les accès au disque se font hors du fil de la fenêtre.

use crate::lang;
use std::path::PathBuf;
use std::sync::Arc;

use mdcore::rules::{shown_address, shown_path, shown_site};
use mdcore::session::{Doubt, Followed, Session};
use tauri::ipc::{InvokeBody, Request};
use tauri::{Manager, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::replies::{self, Check, Document, ImageReply, ReadReply, SaveReply};
use crate::{announce, confirm, outside};

type Shared<'a> = State<'a, Arc<Session>>;

async fn off_window<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|e| e.to_string())
}

fn owner(window: &WebviewWindow) -> Result<isize, String> {
    Ok(window.hwnd().map_err(|e| e.to_string())?.0 as isize)
}

/// Demande, s'il le faut, l'accord de l'utilisateur avant d'écrire pour ce jeton. Le cœur
/// refuse l'écriture tant qu'il n'est pas donné.
fn agree(owner: isize, session: &Session, id: &str) {
    let Some((path, doubt)) = session.doubt(id) else { return };
    let why = match doubt {
        Doubt::FromPage => lang::tr("Ce document a été ouvert depuis un lien ou la liste des récents.", "This document was opened from a link or from the recent list."),
        Doubt::Network => lang::tr("Ce document se trouve sur un partage réseau.", "This document is on a network share."),
    };
    let text = if lang::french() {
        format!("{why}\n\nMDReader va y écrire (ou ajouter une image à côté) :\n\n{}\n\nL'autoriser ?", shown_path(&path))
    } else {
        format!("{why}\n\nMDReader is about to write to it (or add an image next to it):\n\n{}\n\nAllow it?", shown_path(&path))
    };
    if confirm::ask(owner, lang::tr("Modifier ce document ?", "Modify this document?"), &text) {
        session.consent(id);
    }
}

/// Construction de contrôle : ralentit les enregistrements, pour fermer pendant l'un d'eux.
fn slow() {
    #[cfg(feature = "pilotage")]
    if let Some(ms) = std::env::var("MDREADER_LENTEUR").ok().and_then(|v| v.parse().ok()) {
        std::thread::sleep(std::time::Duration::from_millis(ms));
    }
}

#[tauri::command]
pub fn ready(session: Shared<'_>) -> Vec<Document> {
    replies::documents(session.ready())
}

#[tauri::command]
pub async fn open_dialog(window: WebviewWindow, session: Shared<'_>) -> Result<Vec<Document>, String> {
    if confirm::busy() {
        return Ok(Vec::new());
    }
    let dialog = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(lang::tr("Ouvrir un document Markdown", "Open a Markdown document"))
        .add_filter("Markdown", &["md", "markdown"])
        .add_filter(lang::tr("Texte", "Text"), &["txt"]);
    let chosen = off_window(move || dialog.blocking_pick_files()).await?.unwrap_or_default();
    let paths: Vec<PathBuf> = chosen.into_iter().filter_map(|f| f.into_path().ok()).collect();
    Ok(replies::documents(session.grant(paths)))
}

#[tauri::command]
pub async fn choose_destination(
    window: WebviewWindow,
    session: Shared<'_>,
    suggested: String,
) -> Result<Option<Document>, String> {
    if confirm::busy() {
        return Ok(None);
    }
    // Un nom seulement : la page ne choisit pas le dossier proposé.
    let name = suggested.rsplit(['\\', '/', ':']).next().filter(|n| !n.is_empty()).unwrap_or("document.md");
    let dialog = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(lang::tr("Enregistrer le document", "Save the document"))
        .set_file_name(name)
        .add_filter("Markdown", &["md"]);
    let chosen: Option<FilePath> = off_window(move || dialog.blocking_save_file()).await?;
    Ok(chosen.and_then(|f| f.into_path().ok()).map(|path| session.grant_destination(path).into()))
}

#[tauri::command]
pub fn recents(session: Shared<'_>) -> Vec<String> {
    session.recents().iter().map(|p| p.to_string_lossy().into_owned()).collect()
}

#[tauri::command]
pub fn open_recent(session: Shared<'_>, path: String) -> Option<Document> {
    session.open_recent(PathBuf::from(path).as_path()).map(Document::from)
}

#[tauri::command]
pub async fn read_document(session: Shared<'_>, id: String) -> Result<ReadReply, String> {
    let session = session.inner().clone();
    off_window(move || replies::read(session.read(&id))).await
}

#[tauri::command]
pub async fn save_document(
    window: WebviewWindow,
    session: Shared<'_>,
    id: String,
    content: String,
    check: Option<Check>,
) -> Result<SaveReply, String> {
    let session = session.inner().clone();
    let owner = owner(&window)?;
    let writing = session.writing();
    off_window(move || {
        let _writing = writing;
        agree(owner, &session, &id);
        slow();
        replies::save(session.save(&id, &content, check.map(Into::into)))
    })
    .await
}

#[tauri::command]
pub fn close_document(session: Shared<'_>, id: String) {
    session.release(&id);
}

/// L'image arrive en octets bruts ; le jeton et l'extension sont dans les en-têtes.
#[tauri::command]
pub async fn add_image(
    window: WebviewWindow,
    session: Shared<'_>,
    request: Request<'_>,
) -> Result<ImageReply, String> {
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
    let (Some(id), Some(extension)) = (header("x-document"), header("x-extension")) else {
        return Err("demande incomplète".into());
    };
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("image attendue en octets".into());
    };
    if bytes.len() as u64 > mdcore::images::MAX_IMAGE_BYTES {
        return Ok(replies::image(Err(mdcore::images::ImageError::TooBig)));
    }
    let (bytes, session) = (bytes.clone(), session.inner().clone());
    let owner = owner(&window)?;
    let writing = session.writing();
    off_window(move || {
        let _writing = writing;
        agree(owner, &session, &id);
        replies::image(session.add_image(&id, &bytes, &extension))
    })
    .await
}

/// La page signale un lien ; ce qui sort de MDReader ou du dossier du document attend que
/// l'utilisateur confirme dans une boîte de Windows, hors de portée de la page.
#[tauri::command]
pub async fn open_link(
    window: WebviewWindow,
    session: Shared<'_>,
    id: Option<String>,
    href: String,
) -> Result<(), String> {
    let session = session.inner().clone();
    let app = window.app_handle().clone();
    let owner = owner(&window)?;
    off_window(move || match session.follow(id.as_deref(), &href) {
        Some(Followed::Outside(address)) => {
            let (site, full) = (shown_site(&address), shown_address(&address));
            let text = if lang::french() {
                format!("Ce lien va s'ouvrir hors de MDReader.\n\nDestination : {site}\n\nAdresse complète :\n{full}\n\nL'ouvrir ?")
            } else {
                format!("This link opens outside MDReader.\n\nDestination: {site}\n\nFull address:\n{full}\n\nOpen it?")
            };
            if confirm::ask(owner, lang::tr("Ouvrir ce lien ?", "Open this link?"), &text) {
                outside::open(&address);
            }
        }
        Some(Followed::Document { path, elsewhere }) => {
            let text = if lang::french() {
                format!("Ce lien mène à un document rangé hors du dossier de celui que vous lisez :\n\n{}\n\nL'ouvrir ?", shown_path(&path))
            } else {
                format!("This link leads to a document outside the folder of the one you are reading:\n\n{}\n\nOpen it?", shown_path(&path))
            };
            if !elsewhere || confirm::ask(owner, lang::tr("Ouvrir ce document ?", "Open this document?"), &text) {
                announce(&app, app.state::<Arc<Session>>().deliver_followed(path));
            }
        }
        None => {}
    })
    .await
}

#[tauri::command]
pub fn set_dirty(session: Shared<'_>, dirty: bool) {
    session.set_dirty(dirty);
}

/// La page a réglé le sort du texte non enregistré : la fenêtre se ferme, après la fin des
/// écritures en cours.
#[tauri::command]
pub async fn force_close(window: WebviewWindow, session: Shared<'_>) -> Result<(), String> {
    let session = session.inner().clone();
    off_window(move || session.wait_for_writes()).await?;
    window.destroy().map_err(|e| e.to_string())
}
