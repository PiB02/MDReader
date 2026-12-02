//! Remise d'une adresse à Windows (navigateur, messagerie). L'adresse a déjà été filtrée par
//! `mdcore::rules::link` ; elle part sans passer par un interpréteur de commandes.

use windows_sys::Win32::System::Com::{
    CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
};
use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW};
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

/// Construction de contrôle : garde la trace des lancements que le moteur a demandés.
#[cfg(feature = "pilotage")]
pub fn refused(address: &str) {
    use std::io::Write;
    if let Some(mut journal) = std::env::var_os("MDREADER_JOURNAL") {
        journal.push(".refus");
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(journal) {
            let _ = writeln!(file, "{address}");
        }
    }
}

pub fn open(address: &str) {
    // Construction de contrôle : l'adresse est écrite dans un journal, rien n'est lancé.
    #[cfg(feature = "pilotage")]
    if let Some(journal) = std::env::var_os("MDREADER_JOURNAL") {
        use std::io::Write;
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(journal) {
            let _ = writeln!(file, "{address}");
        }
        return;
    }
    let target = wide(address);
    // Un fil à part, préparé comme Windows le demande : certaines applications par défaut
    // (messagerie, application du Store) ne s'ouvrent pas sans cela.
    std::thread::spawn(move || {
        let verb = wide("open");
        // SAFETY : préparation puis libération sur ce même fil ; chaînes UTF-16 terminées par
        // zéro et vivantes pendant l'appel ; les champs non renseignés sont nuls.
        unsafe {
            let prepared = CoInitializeEx(std::ptr::null(), (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32);
            let mut request: SHELLEXECUTEINFOW = std::mem::zeroed();
            request.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
            // Le fil s'arrête juste après : l'appel doit aboutir avant de rendre la main.
            request.fMask = SEE_MASK_NOASYNC;
            request.lpVerb = verb.as_ptr();
            request.lpFile = target.as_ptr();
            request.nShow = SW_SHOWNORMAL;
            ShellExecuteExW(&mut request);
            if prepared >= 0 {
                CoUninitialize();
            }
        }
    });
}
