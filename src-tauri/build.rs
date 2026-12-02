// Chaque commande de l'application doit être accordée dans capabilities/ : rien n'est permis
// par défaut.
const COMMANDS: &[&str] = &[
    "ready",
    "open_dialog",
    "choose_destination",
    "recents",
    "open_recent",
    "read_document",
    "save_document",
    "close_document",
    "add_image",
    "open_link",
    "set_dirty",
    "force_close",
];

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).expect("préparation impossible");
}
