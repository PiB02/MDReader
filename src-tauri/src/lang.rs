//! Langue de l'interface : celle de Windows. Français si Windows est en français, anglais sinon.
//! La variable `MDREADER_LANG` (`fr` ou `en`) force le choix, pour les contrôles.

use std::sync::OnceLock;

use windows_sys::Win32::Globalization::GetUserDefaultUILanguage;

/// Langue principale « français » dans un identifiant de langue Windows.
const FRENCH: u16 = 0x0c;

pub fn french() -> bool {
    // Les tests comparent les textes français, quel que soit le poste qui les joue.
    if cfg!(test) {
        return true;
    }
    static CHOICE: OnceLock<bool> = OnceLock::new();
    *CHOICE.get_or_init(|| match std::env::var("MDREADER_LANG").as_deref() {
        Ok("fr") => true,
        Ok("en") => false,
        // SAFETY : fonction sans argument ni effet.
        _ => (unsafe { GetUserDefaultUILanguage() } & 0x3ff) == FRENCH,
    })
}

pub fn tr(fr: &'static str, en: &'static str) -> &'static str {
    if french() {
        fr
    } else {
        en
    }
}

/// Annonce la langue à la page, avant ses scripts.
pub fn script() -> &'static str {
    tr("window.__MDR_LANG__ = 'fr';", "window.__MDR_LANG__ = 'en';")
}

/// Les messages d'erreur du cœur sont écrits en français ; ceux du système arrivent déjà dans la
/// langue de Windows et passent tels quels.
const ERRORS: &[(&str, &str)] = &[
    ("fichier trop volumineux (20 Mo au plus)", "file too large (20 MB at most)"),
    ("fichier introuvable", "file not found"),
    ("écriture non confirmée, le fichier n'a pas été modifié", "writing was not confirmed, the file was not changed"),
    ("un autre programme utilise ce fichier", "another program is using this file"),
    ("emplacement refusé", "location refused"),
    ("écriture non confirmée, l'image n'a pas été ajoutée", "writing was not confirmed, the image was not added"),
    ("image trop volumineuse (20 Mo au plus)", "image too large (20 MB at most)"),
    ("le document dépasse 20 Mo", "the document is over 20 MB"),
    ("le fichier du disque dépasse 20 Mo", "the file on disk is over 20 MB"),
    ("le fichier est en lecture seule", "the file is read only"),
    ("seuls les fichiers .md, .markdown et .txt sont pris en charge", "only .md, .markdown and .txt files are supported"),
];

pub fn error(message: &str) -> String {
    if french() {
        return message.to_string();
    }
    ERRORS.iter().find(|(fr, _)| *fr == message).map_or_else(|| message.to_string(), |(_, en)| (*en).to_string())
}
