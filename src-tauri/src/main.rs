//! Enveloppe de MDReader : la fenêtre, ce qui lui est permis, et le passage des documents reçus.
//! Toutes les décisions sur les fichiers sont prises par `mdcore`.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod confirm;
mod lang;
mod outside;
mod replies;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use mdcore::session::{arguments, image_request, Opened, Session};
use webview2_com::LaunchingExternalUriSchemeEventHandler;
use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_18;
use windows_core::Interface;
use tauri::webview::{NewWindowResponse, PageLoadEvent, PermissionResponse};
use tauri::{
    http, AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

const WINDOW: &str = "main";

/// Passé par l'installateur à un programme déjà ouvert. Sans programme ouvert, il ne démarre rien.
const CLOSE_ARGUMENT: &str = "--fermer";

// Seconde barrière réseau, indépendante de la politique de page : toute sortie du moteur,
// adresses locales comprises, part vers un relais qui n'existe pas, et les appels en direct
// (WebRTC), qui ignorent la politique de page et le relais, n'ont plus le droit de l'éviter ;
// aucun nom n'est plus résolu (les serveurs d'appels le faisaient malgré le relais, mesuré le
// 01/12 : une vraie demande au serveur de noms).
// Les pages et protocoles de l'application sont servis sans passer par le réseau. La première
// partie reprend les réglages par défaut de wry, que ce réglage remplace.
const ENGINE: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
    --proxy-server=http://127.0.0.1:1 --proxy-bypass-list=<-loopback> \
    --webrtc-ip-handling-policy=disable_non_proxied_udp \
    --disable-blink-features=FileSystemAccessLocal,WebShare     --host-resolver-rules=\"MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1\"";

// `window.close()` détruit le contenu de la fenêtre sans passer par la garde de fermeture et
// laisse une fenêtre vide : la page n'en a pas l'usage, la fonction ne fait plus rien.
const NO_SELF_CLOSE: &str =
    "Object.defineProperty(window, 'close', { value: () => {}, writable: false, configurable: false });";

/// Réglages du moteur. La construction de contrôle peut les remplacer, pour éprouver chaque
/// barrière seule.
fn engine() -> String {
    #[cfg(feature = "pilotage")]
    if let Ok(other) = std::env::var("MDREADER_MOTEUR") {
        return other;
    }
    ENGINE.to_string()
}

/// Réglages que Tauri n'offre pas : pas de menu du clic droit (il n'existait pas dans la 1.2.0),
/// et aucune adresse (« mailto: », « ms-...: ») ne lance un autre programme depuis la page ou un
/// de ses cadres ; les liens passent par la commande qui demande confirmation.
fn restrain(window: &WebviewWindow) -> tauri::Result<()> {
    window.with_webview(|webview| {
        // SAFETY : objets du moteur, appelés sur son fil par Tauri.
        let result: windows_core::Result<()> = unsafe {
            (|| {
                let core = webview.controller().CoreWebView2()?;
                #[allow(unused_mut)]
                let mut menus = false;
                // Témoin de contrôle : prouver que le contrôle sait voir un menu.
                #[cfg(feature = "pilotage")]
                {
                    menus = std::env::var_os("MDREADER_AVEC_MENU").is_some();
                }
                core.Settings()?.SetAreDefaultContextMenusEnabled(menus)?;
                let launches = LaunchingExternalUriSchemeEventHandler::create(Box::new(|_, request| {
                    let Some(request) = request else { return Ok(()) };
                    request.SetCancel(true)?;
                    #[cfg(feature = "pilotage")]
                    {
                        let mut address = windows_core::PWSTR::null();
                        request.Uri(&mut address)?;
                        outside::refused(&webview2_com::take_pwstr(address));
                    }
                    Ok(())
                }));
                let mut token = 0;
                core.cast::<ICoreWebView2_18>()?.add_LaunchingExternalUriScheme(&launches, &mut token)
            })()
        };
        // Sans ces réglages, la fenêtre ne doit pas servir.
        if let Err(error) = result {
            eprintln!("réglages du moteur refusés : {error}");
            std::process::exit(1);
        }
    })
}

/// La fenêtre charge sa page une fois, puis ne navigue plus : un lien, un fichier déposé ou un
/// rechargement feraient perdre le texte non enregistré.
fn may_navigate(url: &Url, loaded: &AtomicBool) -> bool {
    let ours = url.scheme() == "https"
        && url.host_str() == Some("tauri.localhost")
        && matches!(url.path(), "/" | "/index.html");
    ours && !loaded.swap(true, Ordering::SeqCst)
}

fn image(session: &Session, path: &str) -> http::Response<Vec<u8>> {
    let found = image_request(path).and_then(|(id, url)| session.image(id, &url).ok());
    let (status, kind, body) = match found {
        Some((bytes, kind)) => (200, kind, bytes),
        None => (404, "text/plain", Vec::new()),
    };
    http::Response::builder()
        .status(status)
        .header("Content-Type", kind)
        .header("X-Content-Type-Options", "nosniff")
        // Un dessin vectoriel affiché seul n'aurait ni script ni accès à quoi que ce soit.
        .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
        .header("Cache-Control", "no-store")
        .body(body)
        .expect("en-têtes fixes")
}

/// Annonce à la page les documents qu'elle peut recevoir dès maintenant.
fn announce(app: &AppHandle, opened: Vec<Opened>) {
    if !opened.is_empty() {
        let _ = app.emit_to(WINDOW, "open-files", replies::documents(opened));
    }
}

/// Documents donnés au lancement (double-clic, ligne de commande), lus hors du fil de la fenêtre.
fn receive(app: AppHandle, given: Vec<String>, folder: PathBuf) {
    std::thread::spawn(move || {
        let paths = arguments(given, &folder);
        if !paths.is_empty() {
            // Mis en attente par la session si la page n'est pas prête.
            announce(&app, app.state::<Arc<Session>>().deliver(paths));
        }
    });
}

fn bring_forward(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn main() {
    // Une variable d'environnement ne doit pas pouvoir ouvrir le port de débogage.
    #[cfg(not(feature = "pilotage"))]
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().to_uppercase().starts_with("WEBVIEW2_") {
            std::env::remove_var(key);
        }
    }

    #[allow(unused_mut)]
    let mut context = tauri::generate_context!();
    #[cfg(feature = "pilotage")]
    if std::env::var_os("MDREADER_SANS_POLITIQUE").is_some() {
        context.config_mut().app.security.csp = None;
    }

    tauri::Builder::default()
        // En premier : un second lancement s'arrête là et passe ses documents au premier.
        .plugin(tauri_plugin_single_instance::init(|app, given, folder| {
            // Demande de l'installateur (mise à jour, désinstallation) : fermer la fenêtre comme
            // le ferait l'utilisateur, la page pose alors sa question sur le texte non enregistré.
            if given.iter().skip(1).any(|a| a == CLOSE_ARGUMENT) {
                bring_forward(app);
                if let Some(window) = app.get_webview_window(WINDOW) {
                    let _ = window.close();
                }
                return;
            }
            receive(app.clone(), given.into_iter().skip(1).collect(), Path::new(&folder).to_path_buf());
            bring_forward(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .register_asynchronous_uri_scheme_protocol("mdimg", |context, request, responder| {
            let session = context.app_handle().state::<Arc<Session>>().inner().clone();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(image(&session, request.uri().path()));
            });
        })
        .invoke_handler(tauri::generate_handler![
            commands::ready,
            commands::open_dialog,
            commands::choose_destination,
            commands::recents,
            commands::open_recent,
            commands::read_document,
            commands::save_document,
            commands::close_document,
            commands::add_image,
            commands::open_link,
            commands::set_dirty,
            commands::force_close,
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let session = window.state::<Arc<Session>>().inner().clone();
                if session.holds_close() {
                    api.prevent_close();
                    let _ = window.emit_to(WINDOW, "request-close", ());
                } else if session.is_writing() {
                    // Couper une écriture abîmerait le fichier : on ferme à sa fin.
                    api.prevent_close();
                    let window = window.clone();
                    std::thread::spawn(move || {
                        session.wait_for_writes();
                        let _ = window.destroy();
                    });
                }
            }
        })
        .setup(|app| {
            // Premier programme lancé avec « --fermer » : il n'y a rien à fermer, on ne démarre pas.
            if std::env::args().skip(1).any(|a| a == CLOSE_ARGUMENT) {
                std::process::exit(0);
            }
            let history = app.path().app_config_dir()?.join("recents.txt");
            app.manage(Arc::new(Session::new(history)));

            let loaded = AtomicBool::new(false);
            WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("index.html".into()))
                .title("MDReader")
                .inner_size(1240.0, 860.0)
                .min_inner_size(720.0, 480.0)
                .background_color(tauri::window::Color(0xf7, 0xf4, 0xee, 0xff))
                .visible(false)
                .use_https_scheme(true)
                .additional_browser_args(&engine())
                .browser_accelerator_keys(false)
                .disable_drag_drop_handler()
                .initialization_script(lang::script())
                .initialization_script_for_all_frames(NO_SELF_CLOSE)
                .on_navigation(move |url| may_navigate(url, &loaded))
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_download(|_, _| false)
                .on_permission_request(|_, _| PermissionResponse::Deny)
                .on_document_title_changed(|window, title| {
                    let _ = window.set_title(&title);
                })
                .on_page_load(|window, payload| {
                    if payload.event() == PageLoadEvent::Finished {
                        let _ = window.show();
                    }
                })
                .build()?;

            restrain(&app.get_webview_window(WINDOW).ok_or("fenêtre absente")?)?;

            let given = std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
            receive(app.handle().clone(), given, std::env::current_dir().unwrap_or_default());
            Ok(())
        })
        .run(context)
        .expect("démarrage impossible");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed(address: &str, loaded: &AtomicBool) -> bool {
        may_navigate(&Url::parse(address).unwrap(), loaded)
    }

    #[test]
    fn page_chargee_une_seule_fois() {
        let loaded = AtomicBool::new(false);
        for refused in [
            "https://exemple.fr/",
            "http://tauri.localhost/",
            "https://tauri.localhost.exemple.fr/",
            "https://tauri.localhost/autre.html",
            "file:///c:/a.md",
        ] {
            assert!(!allowed(refused, &loaded), "{refused}");
        }
        assert!(allowed("https://tauri.localhost/", &loaded));
        assert!(!allowed("https://tauri.localhost/", &loaded));
        assert!(!allowed("https://tauri.localhost/index.html", &loaded));
    }

    /// La liste exacte de ce que la page peut demander : tout ajout doit passer par ici.
    #[test]
    fn permissions_exactes() {
        let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        assert_eq!(std::fs::read_dir(folder).unwrap().count(), 1);
        let granted: serde_json::Value = serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        assert_eq!(granted["windows"], serde_json::json!([WINDOW]));
        assert_eq!(
            granted["permissions"],
            serde_json::json!([
                "core:event:allow-listen",
                "allow-ready",
                "allow-open-dialog",
                "allow-choose-destination",
                "allow-recents",
                "allow-open-recent",
                "allow-read-document",
                "allow-save-document",
                "allow-close-document",
                "allow-add-image",
                "allow-open-link",
                "allow-set-dirty",
                "allow-force-close"
            ])
        );
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert!(config["app"]["security"].get("capabilities").is_none());
    }

    #[test]
    fn image_refusee_sans_jeton() {
        let session = Session::new(std::env::temp_dir().join("mdreader-test-sans-fichier"));
        let reply = image(&session, "/inconnu/a.png");
        assert_eq!(reply.status(), 404);
        assert!(reply.body().is_empty());
    }
}
