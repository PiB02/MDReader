//! Seul module qui touche au disque. En construction de contrôle, chaque accès est noté : on
//! peut ainsi prouver qu'un chemin refusé n'a jamais été touché.

use std::ffi::OsStr;
use std::fs::{self, File, FileTimes, Metadata, OpenOptions};
use std::io::{self, Read, Seek, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::{FileTimesExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use windows_sys::Win32::Security::{GetFileSecurityW, SetFileSecurityW, DACL_SECURITY_INFORMATION};
use windows_sys::Win32::Storage::FileSystem::{
    GetDriveTypeW,
    CopyFileW, FILE_SHARE_DELETE, FILE_SHARE_READ,
};

#[cfg(test)]
pub(crate) mod trace {
    use std::cell::RefCell;
    use std::path::PathBuf;

    thread_local! {
        static SEEN: RefCell<Vec<PathBuf>> = const { RefCell::new(Vec::new()) };
        static FAIL: RefCell<Option<(&'static str, i32)>> = const { RefCell::new(None) };
        static HOOK: RefCell<Option<Hook>> = const { RefCell::new(None) };
    }
    type Hook = (&'static str, Box<dyn FnOnce()>);

    /// Exécute `action` au moment où commencera l'opération nommée.
    pub fn at(step: &'static str, action: impl FnOnce() + 'static) {
        HOOK.with(|h| *h.borrow_mut() = Some((step, Box::new(action))));
    }
    pub fn reach(step: &str) {
        let hit = HOOK.with(|h| {
            let hit = matches!(&*h.borrow(), Some((s, _)) if *s == step);
            hit.then(|| h.borrow_mut().take()).flatten()
        });
        if let Some((_, action)) = hit {
            action();
        }
    }
    pub fn note(path: &std::path::Path) {
        SEEN.with(|s| s.borrow_mut().push(path.to_path_buf()));
    }
    /// Chemins touchés depuis le dernier appel, sur ce fil.
    pub fn take() -> Vec<PathBuf> {
        SEEN.with(|s| std::mem::take(&mut *s.borrow_mut()))
    }
    /// Fait échouer la prochaine opération nommée, avec ce code d'erreur Windows.
    pub fn fail_next(step: &'static str, code: i32) {
        FAIL.with(|f| *f.borrow_mut() = Some((step, code)));
    }
    pub fn failure(step: &str) -> Option<std::io::Error> {
        FAIL.with(|f| {
            let hit = matches!(*f.borrow(), Some((s, _)) if s == step);
            hit.then(|| std::io::Error::from_raw_os_error(f.borrow_mut().take().unwrap().1))
        })
    }
}

fn touch(path: &Path) {
    #[cfg(test)]
    trace::note(path);
    #[cfg(not(test))]
    let _ = path;
}

fn step(name: &str) -> io::Result<()> {
    #[cfg(test)]
    {
        trace::reach(name);
        if let Some(error) = trace::failure(name) {
            return Err(error);
        }
    }
    let _ = name;
    Ok(())
}

pub fn metadata(path: &Path) -> io::Result<Metadata> {
    touch(path);
    fs::metadata(path)
}

/// Destination d'un raccourci (lien symbolique ou jonction), sans l'approcher.
pub fn link_target(path: &Path) -> io::Result<Option<PathBuf>> {
    if !link_metadata(path)?.file_type().is_symlink() {
        return Ok(None);
    }
    fs::read_link(path).map(Some)
}

/// Décrit l'élément lui-même, sans suivre un lien symbolique ou une jonction.
pub fn link_metadata(path: &Path) -> io::Result<Metadata> {
    touch(path);
    fs::symlink_metadata(path)
}

pub fn real_path(path: &Path) -> io::Result<PathBuf> {
    touch(path);
    fs::canonicalize(path)
}

/// Vrai si la lettre de ce chemin désigne un partage réseau. Rien n'est contacté.
pub fn network_drive(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    let Some(Component::Prefix(prefix)) = path.components().next() else { return false };
    let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = prefix.kind() else { return false };
    let root: Vec<u16> = format!("{}:\\", letter as char).encode_utf16().chain([0]).collect();
    // SAFETY : chaîne UTF-16 terminée par zéro, vivante pendant l'appel.
    // 4 : DRIVE_REMOTE.
    unsafe { GetDriveTypeW(root.as_ptr()) == 4 }
}

/// Lit au plus `limit` octets ; un fichier plus long rend `None`.
pub fn read_bounded(file: &mut File, limit: u64) -> io::Result<Option<Vec<u8>>> {
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    Ok((bytes.len() as u64 <= limit).then_some(bytes))
}

pub fn open(path: &Path) -> io::Result<File> {
    touch(path);
    File::open(path)
}

/// Ouvre en interdisant aux autres programmes d'écrire tant que le fichier reste ouvert ;
/// le remplacement ou le renommage restent permis. Échoue si quelqu'un est en train d'écrire.
pub fn open_denying_writers(path: &Path) -> io::Result<File> {
    touch(path);
    step("verrou")?;
    OpenOptions::new().read(true).share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE).open(path)
}

/// Crée un fichier qui n'existait pas, y écrit tout, et attend qu'il soit sur le disque.
pub fn write_new(path: &Path, bytes: &[u8]) -> io::Result<()> {
    touch(path);
    step("création")?;
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    let written = step("écriture").and_then(|_| file.write_all(bytes)).and_then(|_| file.sync_all());
    drop(file);
    if written.is_err() {
        let _ = fs::remove_file(path);
    }
    written
}

fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain(std::iter::once(0)).collect()
}

fn check(success: i32) -> io::Result<()> {
    if success != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Copie sur un fichier existant le contenu, les attributs et les flux annexes (dont la marque
/// « venu d'Internet ») ; les droits d'accès de la destination restent les siens.
pub fn copy_over(from: &Path, to: &Path) -> io::Result<()> {
    touch(to);
    step("copie")?;
    let (f, t) = (wide(from.as_os_str()), wide(to.as_os_str()));
    // SAFETY : deux chaînes UTF-16 terminées par zéro, vivantes pendant l'appel.
    check(unsafe { CopyFileW(f.as_ptr(), t.as_ptr(), 0) })
}

/// Crée un fichier vide qui reçoit, avant tout contenu, les droits d'accès de `model`.
pub fn create_private(model: &Path, path: &Path) -> io::Result<()> {
    touch(path);
    step("création voisine")?;
    // Personne d'autre ne l'ouvre tant que ses droits ne sont pas posés.
    let held = OpenOptions::new().write(true).create_new(true).share_mode(0).open(path)?;
    copy_access(model, path)?;
    drop(held);
    Ok(())
}

/// Droits d'accès d'un fichier ; `None` si le système de fichiers n'en a pas.
fn access_rules(path: &Path) -> io::Result<Option<Vec<u32>>> {
    const INVALID_FUNCTION: i32 = 1;
    const NOT_SUPPORTED: i32 = 50;
    let name = wide(path.as_os_str());
    let mut needed = 0;
    // SAFETY : appel de mesure, sans tampon.
    unsafe { GetFileSecurityW(name.as_ptr(), DACL_SECURITY_INFORMATION, std::ptr::null_mut(), 0, &mut needed) };
    if needed == 0 {
        let error = io::Error::last_os_error();
        return match error.raw_os_error() {
            Some(INVALID_FUNCTION | NOT_SUPPORTED) => Ok(None),
            _ => Err(error),
        };
    }
    let mut buffer = vec![0u32; (needed as usize).div_ceil(4)];
    // SAFETY : tampon aligné d'au moins `needed` octets.
    check(unsafe {
        GetFileSecurityW(name.as_ptr(), DACL_SECURITY_INFORMATION, buffer.as_mut_ptr().cast(), needed, &mut needed)
    })?;
    Ok(Some(buffer))
}

/// Donne à `to` les droits d'accès de `from`, quand ils diffèrent de ceux reçus du dossier.
fn copy_access(from: &Path, to: &Path) -> io::Result<()> {
    step("droits")?;
    let Some(mut wanted) = access_rules(from)? else { return Ok(()) };
    if access_rules(to)?.as_ref() == Some(&wanted) {
        return Ok(());
    }
    let name = wide(to.as_os_str());
    // SAFETY : descripteur rendu par GetFileSecurityW, chaîne terminée par zéro.
    check(unsafe { SetFileSecurityW(name.as_ptr(), DACL_SECURITY_INFORMATION, wanted.as_mut_ptr().cast()) })
}

/// Remplace le contenu d'un fichier existant, lui donne sa date de création et attend que le tout
/// soit sur le disque.
pub fn rewrite(path: &Path, bytes: &[u8], created: SystemTime) -> io::Result<()> {
    touch(path);
    let mut file = OpenOptions::new().write(true).truncate(true).open(path)?;
    step("écriture")?;
    file.write_all(bytes)?;
    file.set_times(FileTimes::new().set_created(created))?;
    file.sync_all()
}

/// Met `from` à la place de `to` en une seule opération : le nom ne cesse jamais d'exister.
pub fn rename_over(from: &Path, to: &Path) -> io::Result<()> {
    touch(to);
    step("remplacement")?;
    fs::rename(from, to)
}

/// Échoue si Windows ne permettra pas de remplacer `path` (droit de suppression refusé, ou
/// programme qui tient le fichier sans l'autoriser).
pub fn check_replaceable(path: &Path) -> io::Result<()> {
    const DELETE: u32 = 0x0001_0000;
    touch(path);
    OpenOptions::new().access_mode(DELETE).share_mode(7).open(path).map(drop)
}

/// Ouvre pour écrire sur place, en interdisant à tout autre programme d'écrire.
pub fn open_for_overwrite(path: &Path) -> io::Result<File> {
    touch(path);
    OpenOptions::new().read(true).write(true).share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE).open(path)
}

/// Écrit dans un fichier ouvert. La place est réservée avant de toucher à l'ancien contenu :
/// un disque plein le laisse intact. Un arrêt en pleine écriture, lui, peut l'abîmer.
pub fn overwrite(file: &mut File, bytes: &[u8]) -> io::Result<()> {
    let length = bytes.len() as u64;
    if length > file.metadata()?.len() {
        step("réservation")?;
        file.set_len(length)?;
    }
    file.rewind()?;
    file.write_all(bytes)?;
    file.set_len(length)?;
    file.sync_all()
}

pub fn remove_file(path: &Path) -> io::Result<()> {
    touch(path);
    fs::remove_file(path)
}

pub fn create_dir(path: &Path) -> io::Result<()> {
    touch(path);
    fs::create_dir(path)
}

/// Petit fichier propre à l'application (jamais un document), remplacé d'un seul coup.
pub fn store(path: &Path, bytes: &[u8]) -> io::Result<()> {
    touch(path);
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder)?;
    }
    let next = path.with_extension("tmp");
    step("liste")?;
    fs::write(&next, bytes)?;
    fs::rename(&next, path)
}
