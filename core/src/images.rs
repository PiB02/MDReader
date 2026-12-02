//! Images d'un document : lues et ajoutées sous son seul dossier.

use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};

use crate::disk;
use crate::rules::{image_names, is_text_path};

pub const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub enum ImageError {
    /// L'adresse ne désigne pas une image du dossier du document.
    Refused,
    /// L'utilisateur n'a pas autorisé cette écriture.
    Declined,
    Missing,
    TooBig,
    Failed(String),
}

/// Raccourci symbolique ou jonction : il mène ailleurs que là où son nom le dit.
fn redirects(path: &Path) -> Result<bool, ImageError> {
    const REPARSE_POINT: u32 = 0x400;
    let info = disk::link_metadata(path).map_err(|_| ImageError::Missing)?;
    // Les fichiers synchronisés (OneDrive) portent aussi cet attribut sans rediriger : seuls les
    // liens, que la bibliothèque standard reconnaît, sont refusés.
    Ok(info.file_attributes() & REPARSE_POINT != 0 && info.file_type().is_symlink())
}

/// Image désignée par `url` dans `document`. Chaque dossier traversé est examiné avant d'y
/// entrer, pour ne jamais suivre une redirection (vers un serveur, par exemple).
pub fn read(document: &Path, url: &str) -> Result<(Vec<u8>, &'static str), ImageError> {
    if !is_text_path(document) {
        return Err(ImageError::Refused);
    }
    let (names, kind) = image_names(url).ok_or(ImageError::Refused)?;
    let mut path: PathBuf = document.parent().ok_or(ImageError::Refused)?.to_path_buf();
    for name in &names {
        path.push(name);
        if redirects(&path)? {
            return Err(ImageError::Refused);
        }
    }
    let mut file = disk::open(&path).map_err(|_| ImageError::Missing)?;
    let bytes = disk::read_bounded(&mut file, MAX_IMAGE_BYTES)
        .map_err(|e| ImageError::Failed(e.to_string()))?
        .ok_or(ImageError::TooBig)?;
    Ok((bytes, kind))
}

/// Range une image collée dans `<nom>.assets`, sans jamais écraser, et rend son adresse
/// relative (non encodée).
pub fn add(document: &Path, bytes: &[u8], extension: &str) -> Result<String, ImageError> {
    if !is_text_path(document) {
        return Err(ImageError::Refused);
    }
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err(ImageError::TooBig);
    }
    // Comme la 1.2.0 : « a.md » range dans « a.assets », « a.txt » dans « a.txt.assets ».
    let markdown = document.extension().is_some_and(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"));
    let base = if markdown { document.file_stem() } else { document.file_name() };
    let (Some(folder), Some(stem)) = (document.parent(), base.and_then(|s| s.to_str())) else {
        return Err(ImageError::Refused);
    };
    let extension = extension.to_ascii_lowercase();
    let extension = match extension.as_str() {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" => extension.as_str(),
        _ => "png",
    };
    let failed = |e: std::io::Error| ImageError::Failed(e.to_string());
    let assets_name = format!("{stem}.assets");
    let assets = folder.join(&assets_name);
    match disk::create_dir(&assets) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            if redirects(&assets)? {
                return Err(ImageError::Refused);
            }
        }
        Err(e) => return Err(failed(e)),
    }
    for number in 1..10_000 {
        let name = format!("image-{number}.{extension}");
        let candidate = assets.join(&name);
        // Un raccourci qui porte ce nom, même sans destination, ne doit pas être traversé.
        if disk::link_metadata(&candidate).is_ok() {
            continue;
        }
        match disk::write_new(&candidate, bytes) {
            Ok(()) => return Ok(format!("{assets_name}/{name}")),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(failed(e)),
        }
    }
    Err(ImageError::Failed("trop d'images dans le dossier".into()))
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::process::Command;

    use super::*;
    use crate::disk::trace;
    use crate::testing::Folder;

    fn junction(link: &Path, target: &Path) {
        let status = Command::new("cmd").args(["/c", "mklink", "/J"]).arg(link).arg(target).output().unwrap();
        assert!(status.status.success(), "jonction non créée");
    }

    #[test]
    fn image_du_dossier_lue() {
        let dir = Folder::new();
        let doc = dir.write("a.md", b"");
        fs::create_dir(dir.path("a.assets")).unwrap();
        dir.write("a.assets\\été (1).png", b"PNG");
        assert_eq!(read(&doc, "a.assets/%C3%A9t%C3%A9%20(1).png"), Ok((b"PNG".to_vec(), "image/png")));
        assert_eq!(read(&doc, "rien.png"), Err(ImageError::Missing));
    }

    #[test]
    fn adresse_refusee_sans_toucher_au_disque() {
        let doc = Path::new("C:\\d\\a.md");
        trace::take();
        for bad in ["//s.invalid/p/a.png", "%5C%5Cs.invalid%5Cp%5Ca.png", "C:/a.png", "../a.png", "x.js", "a.bat:b.png"] {
            assert_eq!(read(doc, bad), Err(ImageError::Refused), "{bad}");
        }
        assert_eq!(trace::take(), Vec::<PathBuf>::new());
    }

    #[test]
    fn chaque_acces_reste_sous_le_dossier_du_document() {
        let dir = Folder::new();
        let doc = dir.write("a.md", b"");
        trace::take();
        let _ = read(&doc, "x/y/z.png");
        let seen = trace::take();
        assert!(!seen.is_empty() && seen.iter().all(|p| p.starts_with(doc.parent().unwrap())), "{seen:?}");
    }

    #[test]
    fn l_image_d_un_autre_dossier_n_est_pas_trouvee() {
        let dir = Folder::new();
        fs::create_dir(dir.path("un")).unwrap();
        fs::create_dir(dir.path("deux")).unwrap();
        dir.write("deux\\logo.png", b"PNG");
        assert_eq!(read(&dir.write("un\\a.md", b""), "logo.png"), Err(ImageError::Missing));
    }

    #[test]
    fn jonction_jamais_suivie() {
        let dir = Folder::new();
        fs::create_dir(dir.path("doc")).unwrap();
        fs::create_dir(dir.path("ailleurs")).unwrap();
        dir.write("ailleurs\\secret.png", b"secret");
        let doc = dir.write("doc\\a.md", b"");
        junction(&dir.path("doc\\porte"), &dir.path("ailleurs"));
        trace::take();
        assert_eq!(read(&doc, "porte/secret.png"), Err(ImageError::Refused));
        assert!(!trace::take().iter().any(|p| p.ends_with("secret.png")), "le fichier visé a été touché");
        junction(&dir.path("doc\\a.assets"), &dir.path("ailleurs"));
        assert_eq!(add(&doc, b"x", "png"), Err(ImageError::Refused));
        assert!(!dir.path("ailleurs\\image-1.png").exists());
        fs::remove_dir(dir.path("doc\\porte")).unwrap();
        fs::remove_dir(dir.path("doc\\a.assets")).unwrap();
    }

    #[test]
    fn jonction_en_profondeur_jamais_suivie() {
        let dir = Folder::new();
        fs::create_dir_all(dir.path("doc\\un\\deux")).unwrap();
        fs::create_dir(dir.path("ailleurs")).unwrap();
        dir.write("ailleurs\\secret.png", b"secret");
        let doc = dir.write("doc\\a.md", b"");
        junction(&dir.path("doc\\un\\deux\\porte"), &dir.path("ailleurs"));
        assert_eq!(read(&doc, "un/deux/porte/secret.png"), Err(ImageError::Refused));
        fs::remove_dir(dir.path("doc\\un\\deux\\porte")).unwrap();
    }

    #[test]
    fn raccourci_au_nom_d_une_image_contourne() {
        let dir = Folder::new();
        let doc = dir.write("a.md", b"");
        fs::create_dir(dir.path("a.assets")).unwrap();
        fs::create_dir(dir.path("ailleurs")).unwrap();
        junction(&dir.path("a.assets\\image-1.png"), &dir.path("ailleurs"));
        assert_eq!(add(&doc, b"x", "png").unwrap(), "a.assets/image-2.png");
        fs::remove_dir(dir.path("a.assets\\image-1.png")).unwrap();
    }

    #[test]
    fn dossier_d_images_d_un_fichier_texte() {
        let dir = Folder::new();
        assert_eq!(add(&dir.write("n.txt", b""), b"x", "png").unwrap(), "n.txt.assets/image-1.png");
        assert_eq!(add(&dir.write("n.MARKDOWN", b""), b"x", "png").unwrap(), "n.assets/image-1.png");
    }

    #[test]
    fn image_trop_grosse() {
        let dir = Folder::new();
        let doc = dir.write("a.md", b"");
        dir.write("g.png", &vec![0; MAX_IMAGE_BYTES as usize + 1]);
        assert_eq!(read(&doc, "g.png"), Err(ImageError::TooBig));
        assert_eq!(add(&doc, &vec![0; MAX_IMAGE_BYTES as usize + 1], "png"), Err(ImageError::TooBig));
    }

    #[test]
    fn images_ajoutees_sans_ecraser() {
        let dir = Folder::new();
        let doc = dir.write("neuf doc (1).md", b"");
        assert_eq!(add(&doc, b"un", "PNG").unwrap(), "neuf doc (1).assets/image-1.png");
        assert_eq!(add(&doc, b"deux", "png").unwrap(), "neuf doc (1).assets/image-2.png");
        assert_eq!(fs::read(dir.path("neuf doc (1).assets\\image-1.png")).unwrap(), b"un");
    }

    #[test]
    fn une_image_collee_reste_une_image() {
        let dir = Folder::new();
        let doc = dir.write("a.md", b"");
        for bad in ["bat", "exe", "png.bat", "../x", "svg"] {
            assert!(add(&doc, b"x", bad).unwrap().ends_with(".png"), "{bad}");
        }
        assert_eq!(add(Path::new("C:\\d\\a.exe"), b"x", "png"), Err(ImageError::Refused));
    }
}
