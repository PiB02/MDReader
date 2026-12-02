//! Dossier temporaire des contrôles, supprimé à la fin.

use std::ffi::OsString;
use std::fs;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

pub struct Folder(PathBuf);

/// Nom court (« 8.3 ») que Windows donne à un fichier.
pub fn short_name(path: &Path) -> PathBuf {
    let long: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut short = vec![0u16; 1024];
    // SAFETY : chaîne terminée par zéro et tampon de la taille annoncée.
    let length = unsafe { GetShortPathNameW(long.as_ptr(), short.as_mut_ptr(), short.len() as u32) };
    PathBuf::from(OsString::from_wide(&short[..length as usize]))
}

impl Folder {
    pub fn new() -> Folder {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let name = format!("mdcore-{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed));
        let path = std::env::temp_dir().join(name);
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        // Forme longue du dossier temporaire (le nom court de Windows contient un « ~ »).
        let real = fs::canonicalize(&path).unwrap().to_string_lossy().trim_start_matches("\\\\?\\").to_string();
        Folder(PathBuf::from(real))
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }

    pub fn write(&self, name: &str, bytes: &[u8]) -> PathBuf {
        let path = self.path(name);
        fs::write(&path, bytes).unwrap();
        path
    }

    /// Noms présents dans le dossier, triés.
    pub fn names(&self) -> Vec<String> {
        let mut names: Vec<String> =
            fs::read_dir(&self.0).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    }

    pub fn remove_all_but(&self, keep: &str) {
        for name in self.names().into_iter().filter(|n| n != keep) {
            let _ = fs::remove_file(self.path(&name));
        }
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
