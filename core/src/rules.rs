//! Règles pures : elles jugent un chemin ou un lien sans jamais toucher au disque.

use std::io;
use std::path::{Component, Path, PathBuf, Prefix};

use percent_encoding::percent_decode_str;

const TEXT_EXTENSIONS: [&str; 3] = ["md", "markdown", "txt"];
const MARKDOWN_EXTENSIONS: [&str; 2] = ["md", "markdown"];

fn extension_in(path: &Path, list: &[&str]) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| list.iter().any(|x| e.eq_ignore_ascii_case(x)))
}

/// Noms que Windows réserve à des périphériques, avec ou sans extension.
fn is_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || (stem.len() >= 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(&stem[3..], "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))
}

/// Chemin absolu ordinaire : lettre de lecteur ou serveur, sans forme spéciale (`\\?\`, `\\.\`),
/// sans flux caché (`outil.bat:x.txt`), sans nom de périphérique.
fn is_plain_path(path: &Path) -> bool {
    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else { return false };
    match prefix.kind() {
        Prefix::Disk(_) => {}
        // Écrits avec des barres obliques, `//?/` et `//./` passeraient pour des serveurs.
        Prefix::UNC(server, _) if server != "?" && server != "." => {}
        _ => return false,
    }
    if components.next() != Some(Component::RootDir) {
        return false;
    }
    components.all(|c| match c {
        Component::Normal(name) => name.to_str().is_some_and(|n| !n.contains(':') && !is_device_name(n)),
        _ => false,
    })
}

/// Un document que l'application peut lire et écrire.
pub fn is_text_path(path: &Path) -> bool {
    is_plain_path(path) && extension_in(path, &TEXT_EXTENSIONS)
}

/// Serveur d'un chemin réseau, en minuscules ; `None` pour un chemin local.
pub fn server_of(path: &Path) -> Option<String> {
    match path.components().next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::UNC(server, _) | Prefix::VerbatimUNC(server, _) => Some(server.to_string_lossy().to_lowercase()),
            _ => None,
        },
        _ => None,
    }
}

/// Résout `.` et `..` sur le texte seul. On ne remonte jamais au-dessus de la racine.
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Suit un à un les raccourcis d'un chemin, en jugeant chaque destination avant de l'approcher :
/// aucune ne mène à un autre serveur que celui du chemin de départ. `target_of` rend la
/// destination d'un élément qui est un raccourci. `None` : chemin refusé.
pub fn follow(path: &Path, target_of: impl Fn(&Path) -> io::Result<Option<PathBuf>>) -> Option<PathBuf> {
    let origin = server_of(path);
    let mut current = path.to_path_buf();
    'jumps: for _ in 0..40 {
        let mut walked = PathBuf::new();
        let mut rest = current.components();
        while let Some(component) = rest.next() {
            walked.push(component.as_os_str());
            if !matches!(component, Component::Normal(_)) {
                continue;
            }
            match target_of(&walked) {
                Ok(None) => {}
                Ok(Some(target)) => {
                    let folder = walked.parent()?;
                    let next = normalize(&folder.join(target).join(rest.as_path()));
                    let device = matches!(next.components().next(),
                        Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::DeviceNS(_)));
                    if device || server_of(&next).is_some_and(|server| origin.as_ref() != Some(&server)) {
                        return None;
                    }
                    current = next;
                    continue 'jumps;
                }
                // Absent ou illisible : l'ouverture le dira.
                Err(_) => return Some(current),
            }
        }
        return Some(current);
    }
    None
}

#[derive(Debug, PartialEq, Eq)]
pub enum Link {
    /// Adresse à confier au navigateur.
    Web(String),
    /// Adresse électronique, débarrassée de tout sauf l'objet et le message.
    Mail(String),
    /// Autre document Markdown, à ouvrir dans un onglet.
    Document(PathBuf),
    Ignore,
}

fn starts_with_ignore_case(text: &str, prefix: &str) -> bool {
    text.get(..prefix.len()).is_some_and(|start| start.eq_ignore_ascii_case(prefix))
}

/// `scheme:` d'au moins deux caractères (une lettre de lecteur n'en est pas un).
fn has_scheme(href: &str) -> bool {
    let Some((scheme, _)) = href.split_once(':') else { return false };
    scheme.len() >= 2
        && scheme.starts_with(|c: char| c.is_ascii_alphabetic())
        && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
}

/// Signes qui n'ont rien à faire dans une adresse confiée à Windows : ils servent à glisser un
/// argument de plus à un programme mal protégé.
fn unsafe_sign(c: char) -> bool {
    c.is_whitespace() || c.is_control() || matches!(c, '"' | '<' | '>' | '^' | '|' | '`' | '{' | '}')
}

fn asks_attachment(value: &str) -> bool {
    let value = value.to_lowercase();
    value.match_indices("attach").any(|(at, word)| {
        let rest = &value[at + word.len()..];
        rest.strip_prefix("ment").unwrap_or(rest).trim_start().starts_with('=')
    })
}

/// Destinataire, objet et message seulement : pas de pièce jointe glissée dans le lien.
pub fn safe_mailto(href: &str) -> Option<String> {
    if !starts_with_ignore_case(href, "mailto:") {
        return None;
    }
    let (address, query) = href.split_once('?').unwrap_or((href, ""));
    if address.chars().any(|c| c == '&' || c == '%' || unsafe_sign(c)) {
        return None;
    }
    let kept: Vec<&str> = query
        .split('&')
        .filter(|part| {
            let Some((key, value)) = part.split_once('=') else { return false };
            (key.eq_ignore_ascii_case("subject") || key.eq_ignore_ascii_case("body"))
                && percent_decode_str(value).decode_utf8().is_ok_and(|v| !asks_attachment(&v))
                && !part.chars().any(unsafe_sign)
        })
        .collect();
    Some(if kept.is_empty() { address.to_string() } else { format!("{address}?{}", kept.join("&")) })
}

/// Ce que devient un lien cliqué dans `document` (absent pour un document jamais enregistré).
pub fn link(document: Option<&Path>, href: &str) -> Link {
    if starts_with_ignore_case(href, "http://") || starts_with_ignore_case(href, "https://") {
        if href.chars().any(unsafe_sign) {
            return Link::Ignore;
        }
        // Un nom d'utilisateur placé avant le site (« banque.fr@pirate.example ») ne sert qu'à
        // tromper celui qui lit l'adresse.
        let site = authority(href);
        if site.is_empty() || site.contains('@') || ascii_form(href).len() > LONGEST_ADDRESS {
            return Link::Ignore;
        }
        return Link::Web(href.to_string());
    }
    if starts_with_ignore_case(href, "mailto:") {
        return safe_mailto(href)
            .filter(|address| ascii_form(address).len() <= LONGEST_ADDRESS)
            .map_or(Link::Ignore, Link::Mail);
    }
    if has_scheme(href) {
        return Link::Ignore;
    }
    let target = href.split('#').next().unwrap_or("");
    let Ok(target) = percent_decode_str(target).decode_utf8() else { return Link::Ignore };
    if target.is_empty() || target.chars().any(char::is_control) {
        return Link::Ignore;
    }
    let target = PathBuf::from(target.replace('/', "\\"));
    let joined = if matches!(target.components().next(), Some(Component::Prefix(_))) {
        target
    } else {
        let Some(folder) = document.and_then(Path::parent) else { return Link::Ignore };
        folder.join(target)
    };
    let path = normalize(&joined);
    // Un lien n'atteint un serveur que si le document s'y trouve déjà.
    if let Some(server) = server_of(&path) {
        if document.and_then(server_of) != Some(server) {
            return Link::Ignore;
        }
    }
    if is_plain_path(&path) && extension_in(&path, &MARKDOWN_EXTENSIONS) {
        Link::Document(path)
    } else {
        Link::Ignore
    }
}

/// Coupe en lignes courtes : une boîte de Windows tronque un long mot.
fn wrapped(text: &str) -> String {
    let characters: Vec<char> = text.chars().collect();
    characters.chunks(70).map(String::from_iter).collect::<Vec<_>>().join("\n")
}

/// Une adresse plus longue ne tiendrait pas entière dans la boîte : elle n'est pas ouverte
/// (Windows n'en transmet de toute façon guère plus).
const LONGEST_ADDRESS: usize = 2000;

/// Tout ce qui n'est pas une lettre, un chiffre ou un signe courant est écrit en code : rien
/// d'invisible ni de trompeur (écriture de droite à gauche, lettres imitant les nôtres).
fn ascii_form(address: &str) -> String {
    address
        .chars()
        .map(|c| {
            if c.is_ascii_graphic() {
                c.to_string()
            } else {
                c.to_string().bytes().map(|b| format!("%{b:02X}")).collect()
            }
        })
        .collect()
}

/// Partie d'une adresse web qui désigne le site, lue comme un navigateur.
fn authority(address: &str) -> &str {
    let rest = address.split_once("//").map_or("", |(_, rest)| rest);
    rest.split(['/', '?', '#', '\\']).next().unwrap_or("")
}

/// Adresse entière, telle qu'on la montre avant de l'ouvrir.
pub fn shown_address(address: &str) -> String {
    wrapped(&ascii_form(address))
}

/// À qui l'adresse mène : le site, ou le destinataire d'un courriel.
pub fn shown_site(address: &str) -> String {
    let target = if starts_with_ignore_case(address, "mailto:") {
        address[7..].split('?').next().unwrap_or("")
    } else {
        authority(address)
    };
    wrapped(&ascii_form(target))
}

/// Chemin tel qu'on le montre : les caractères qui masquent ou retournent le texte sont
/// remplacés.
pub fn shown_path(path: &Path) -> String {
    let hidden = |c: char| {
        c.is_control()
            || matches!(
                c,
                '\u{ad}' | '\u{34f}' | '\u{61c}' | '\u{115f}' | '\u{1160}' | '\u{17b4}' | '\u{17b5}'
                    | '\u{180b}'..='\u{180f}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}'
                    | '\u{2060}'..='\u{2069}' | '\u{2800}' | '\u{3164}' | '\u{fe00}'..='\u{fe0f}'
                    | '\u{feff}' | '\u{ffa0}' | '\u{e0000}'..='\u{e0fff}'
            )
    };
    wrapped(&path.to_string_lossy().chars().map(|c| if hidden(c) { '?' } else { c }).collect::<String>())
}

/// Document Markdown reçu au lancement (double-clic, ligne de commande).
pub fn launch_argument(argument: &str, folder: &Path) -> Option<PathBuf> {
    if argument.is_empty() || argument.starts_with('-') {
        return None;
    }
    let path = normalize(&folder.join(argument.replace('/', "\\")));
    (is_plain_path(&path) && extension_in(&path, &MARKDOWN_EXTENSIONS)).then_some(path)
}

pub const IMAGE_TYPES: [(&str, &str); 10] = [
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("jfif", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("bmp", "image/bmp"),
    ("svg", "image/svg+xml"),
    ("ico", "image/x-icon"),
    ("avif", "image/avif"),
];

/// Adresse d'image écrite dans un document, ramenée à des noms à suivre sous son dossier.
/// Tout ce qui pourrait désigner autre chose (chemin absolu, lecteur, serveur, flux caché,
/// remontée) est refusé ici, avant le moindre accès au disque.
pub fn image_names(url: &str) -> Option<(Vec<String>, &'static str)> {
    let url = url.split(['?', '#']).next().unwrap_or("");
    let decoded = percent_decode_str(url).decode_utf8().ok()?.replace('/', "\\");
    if decoded.is_empty() || decoded.starts_with('\\') {
        return None;
    }
    let mut names = Vec::new();
    for name in decoded.split('\\') {
        if name == "." || name.is_empty() {
            continue;
        }
        // Remonter reste permis tant qu'on ne sort pas du dossier du document.
        if name == ".." {
            names.pop()?;
            continue;
        }
        // Un point ou une espace finale désignent sous Windows un autre nom que celui écrit.
        if name.contains(':') || name.ends_with('.') || name.ends_with(' ') || is_device_name(name) {
            return None;
        }
        if name.chars().any(|c| c.is_control() || "<>\"|?*".contains(c)) {
            return None;
        }
        names.push(name.to_string());
    }
    let extension = names.last()?.rsplit_once('.')?.1.to_ascii_lowercase();
    let kind = IMAGE_TYPES.iter().find(|(e, _)| *e == extension)?.1;
    Some((names, kind))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(text: &str) -> PathBuf {
        PathBuf::from(text)
    }

    #[test]
    fn documents_acceptes() {
        for ok in ["C:\\d\\a.md", "C:\\d\\A.MARKDOWN", "C:\\d\\notes.txt", "\\\\serveur\\partage\\a.md", "C:\\été\\a b.md"] {
            assert!(is_text_path(&p(ok)), "{ok}");
        }
    }

    #[test]
    fn documents_refuses() {
        for bad in [
            "a.md", "C:a.md", "\\a.md", "C:\\d\\a.exe", "C:\\d\\a", "C:\\d\\outil.bat:x.txt", "C:\\d\\a.md:flux",
            "\\\\?\\C:\\d\\a.md", "\\\\.\\pipe\\a.md", "C:\\d\\con.md", "C:\\d\\NUL.txt", "C:\\com1.md",
            "C:\\d\\..\\a.md", "C:\\d\\a.md.exe", "//?/C:/d/a.md", "\\\\?/C:\\d\\a.md", "//?/GLOBALROOT/x/a.md",
            "//./pipe/a.md",
        ] {
            assert!(!is_text_path(&p(bad)), "{bad}");
        }
    }

    #[test]
    fn serveur_d_un_chemin() {
        assert_eq!(server_of(&p("\\\\Serveur\\p\\a.md")), Some("serveur".into()));
        assert_eq!(server_of(&p("C:\\a.md")), None);
    }

    #[test]
    fn liens_web_et_schemas() {
        assert_eq!(link(None, "https://exemple.test/a"), Link::Web("https://exemple.test/a".into()));
        assert_eq!(link(None, "HTTP://exemple.test"), Link::Web("HTTP://exemple.test".into()));
        let doc = p("C:\\d\\a.md");
        for bad in [
            "javascript:alert(1)", "file:///C:/Windows/System32/calc.exe", "ms-msdt:x", "search-ms:q", "vscode://x",
            "https:calc.exe", "https://a b", "http://a\u{0}b",
        ] {
            assert_eq!(link(Some(&doc), bad), Link::Ignore, "{bad}");
        }
    }

    #[test]
    fn liens_vers_un_document() {
        let doc = p("C:\\d\\sous\\a.md");
        let to = |h: &str| link(Some(&doc), h);
        assert_eq!(to("autre%20doc.md#partie"), Link::Document(p("C:\\d\\sous\\autre doc.md")));
        assert_eq!(to("../b.markdown"), Link::Document(p("C:\\d\\b.markdown")));
        assert_eq!(to("../../../../b.md"), Link::Document(p("C:\\b.md")));
        assert_eq!(to("/racine.md"), Link::Ignore.or_document("C:\\racine.md"));
        assert_eq!(to("D:/x/c.md"), Link::Document(p("D:\\x\\c.md")));
        for bad in ["", "#ancre", "a.exe", "notes.txt", "C:c.md", "a.bat:b.md", "con.md", "%00.md", "%FF.md"] {
            assert_eq!(to(bad), Link::Ignore, "{bad}");
        }
        assert_eq!(link(None, "autre.md"), Link::Ignore);
    }

    impl Link {
        fn or_document(self, path: &str) -> Link {
            Link::Document(PathBuf::from(path))
        }
    }

    #[test]
    fn un_lien_n_atteint_pas_un_autre_serveur() {
        let local = p("C:\\d\\a.md");
        for bad in [
            "//ailleurs.invalid/p/a.md", "\\\\ailleurs.invalid\\p\\a.md", "%5C%5Cailleurs.invalid%5Cp%5Ca.md",
            "%2F%2Failleurs.invalid%2Fp%2Fa.md", "\\\\?\\UNC\\ailleurs.invalid\\p\\a.md", "\\\\.\\pipe\\a.md", "//?/C:/a.md",
        ] {
            assert_eq!(link(Some(&local), bad), Link::Ignore, "{bad}");
            assert_eq!(link(None, bad), Link::Ignore, "{bad}");
        }
        let share = p("\\\\ici.invalid\\p\\doc.md");
        assert_eq!(link(Some(&share), "//ailleurs.invalid/p/a.md"), Link::Ignore);
        assert_eq!(link(Some(&share), "voisin.md"), Link::Document(p("\\\\ici.invalid\\p\\voisin.md")));
        assert_eq!(link(Some(&share), "//ICI.invalid/q/a.md"), Link::Document(p("\\\\ICI.invalid\\q\\a.md")));
        assert_eq!(link(Some(&share), "../../x.md"), Link::Document(p("\\\\ici.invalid\\p\\x.md")));
    }

    /// Faux système de fichiers : les chemins listés sont des raccourcis.
    fn walk(path: &str, links: &[(&str, &str)]) -> (Option<PathBuf>, Vec<PathBuf>) {
        let seen = std::cell::RefCell::new(Vec::new());
        let found = follow(&p(path), |at| {
            seen.borrow_mut().push(at.to_path_buf());
            Ok(links.iter().find(|(from, _)| at == Path::new(from)).map(|(_, to)| p(to)))
        });
        (found, seen.into_inner())
    }

    #[test]
    fn raccourcis_locaux_suivis() {
        assert_eq!(walk("C:\\d\\a.md", &[]).0, Some(p("C:\\d\\a.md")));
        assert_eq!(walk("C:\\d\\porte\\a.md", &[("C:\\d\\porte", "E:\\vrai")]).0, Some(p("E:\\vrai\\a.md")));
        assert_eq!(walk("C:\\d\\a.md", &[("C:\\d\\a.md", "..\\b.md")]).0, Some(p("C:\\b.md")));
        let share = [("\\\\ici.invalid\\p\\a.md", "\\\\ici.invalid\\q\\b.md")];
        assert_eq!(walk(share[0].0, &share).0, Some(p(share[0].1)));
    }

    #[test]
    fn raccourci_vers_un_serveur_jamais_approche() {
        for target in ["\\\\ailleurs.invalid\\p\\x.md", "\\\\?\\UNC\\ailleurs.invalid\\p\\x.md", "\\\\.\\pipe\\x"] {
            for links in [[("C:\\d\\a.md", target)], [("C:\\d", target)]] {
                let (found, seen) = walk("C:\\d\\a.md", &links);
                assert_eq!(found, None, "{target}");
                assert!(seen.iter().all(|s| s.starts_with("C:\\")), "{seen:?}");
            }
        }
        // Une chaîne de raccourcis est jugée à chaque saut, et une boucle s'arrête.
        let chain = [("C:\\a.md", "C:\\b.md"), ("C:\\b.md", "\\\\ailleurs.invalid\\p\\x.md")];
        assert_eq!(walk("C:\\a.md", &chain).0, None);
        assert_eq!(walk("C:\\a.md", &[("C:\\a.md", "C:\\a.md")]).0, None);
    }

    #[test]
    fn courriel_sans_piece_jointe() {
        assert_eq!(
            safe_mailto("mailto:a@b.invalid?subject=x&attach=C:/secret&body=y"),
            Some("mailto:a@b.invalid?subject=x&body=y".into())
        );
        assert_eq!(safe_mailto("mailto:a@b.invalid?subject=x%26attach=C:/s"), Some("mailto:a@b.invalid".into()));
        assert_eq!(safe_mailto("mailto:a@b.invalid?body=%41ttachment %3D x"), Some("mailto:a@b.invalid".into()));
        assert_eq!(safe_mailto("mailto:a@b.invalid?cc=c@d.invalid"), Some("mailto:a@b.invalid".into()));
        for bad in ["mailto:a@b.invalid\"x", "mailto:a@b.invalid|x", "mailto:a@b.invalid&attach=C:/s", "mailto:a@b.invalid%3Fattach=C:/s", "mailto:a b@c", "http://x"] {
            assert_eq!(safe_mailto(bad), None, "{bad}");
        }
    }

    #[test]
    fn adresse_montree_sans_tromperie() {
        assert_eq!(shown_address("https://exemple.fr/a?b=c"), "https://exemple.fr/a?b=c");
        // Lettre cyrillique imitant un « a », sens de lecture retourné, espace.
        assert_eq!(shown_address("https://ex\u{430}mple.fr/\u{202e}"), "https://ex%D0%B0mple.fr/%E2%80%AE");
        // Entière quelle que soit sa longueur, en lignes courtes.
        let long = format!("https://exemple.fr/{}&fin=1", "x".repeat(1500));
        let shown = shown_address(&long);
        assert!(shown.lines().all(|l| l.len() <= 70), "{shown}");
        assert_eq!(shown.replace('\n', ""), long);
    }

    #[test]
    fn site_montre_a_part() {
        assert_eq!(shown_site("https://banque.fr.pirate.example:8443/x?y=1"), "banque.fr.pirate.example:8443");
        assert_eq!(shown_site("HTTP://exemple.fr#a"), "exemple.fr");
        // Le navigateur lit une barre inversée comme une barre.
        assert_eq!(shown_site("https://exemple.fr\\@pirate.example/"), "exemple.fr");
        assert_eq!(shown_site("mailto:a@exemple.fr?body=x"), "a@exemple.fr");
    }

    #[test]
    fn adresses_trompeuses_ou_demesurees_refusees() {
        for bad in ["https://banque.fr@pirate.example/", "http://u:p@exemple.fr", "https://", "https:///exemple.fr"] {
            assert_eq!(link(None, bad), Link::Ignore, "{bad}");
        }
        // Un « @ » après le site est ordinaire.
        assert!(matches!(link(None, "https://exemple.fr/@nom?a=b@c"), Link::Web(_)));
        let fits = format!("https://exemple.fr/{}", "x".repeat(LONGEST_ADDRESS - 19));
        assert!(matches!(link(None, &fits), Link::Web(_)));
        assert_eq!(link(None, &format!("{fits}x")), Link::Ignore);
        // Comptée telle qu'elle sera montrée.
        assert_eq!(link(None, &format!("https://exemple.fr/{}", "é".repeat(400))), Link::Ignore);
        assert_eq!(link(None, &format!("mailto:a@exemple.fr?body={}", "x".repeat(LONGEST_ADDRESS))), Link::Ignore);
    }

    #[test]
    fn chemin_montre_sans_tromperie() {
        assert_eq!(shown_path(Path::new("C:\\été\\a\u{202e}dm.exe.md")), "C:\\été\\a?dm.exe.md");
        for unseen in ['\u{ad}', '\u{115f}', '\u{3164}', '\u{fe0f}', '\u{e0041}'] {
            assert_eq!(shown_path(Path::new(&format!("C:\\a{unseen}b.md"))), "C:\\a?b.md", "{unseen:?}");
        }
        let long = format!("C:\\{}.md", "é".repeat(200));
        assert!(shown_path(Path::new(&long)).lines().all(|l| l.chars().count() <= 70));
    }

    #[test]
    fn documents_recus_au_lancement() {
        let folder = p("C:\\ici");
        assert_eq!(launch_argument("a.md", &folder), Some(p("C:\\ici\\a.md")));
        assert_eq!(launch_argument("D:/x/b.MARKDOWN", &folder), Some(p("D:\\x\\b.MARKDOWN")));
        for bad in ["", "--a.md", "a.txt", "a.exe", "x.bat:y.md"] {
            assert_eq!(launch_argument(bad, &folder), None, "{bad}");
        }
    }

    #[test]
    fn images_du_dossier() {
        assert_eq!(image_names("a.assets/image-1.PNG"), Some((vec!["a.assets".into(), "image-1.PNG".into()], "image/png")));
        assert_eq!(image_names("./%C3%A9t%C3%A9%20(1).jpg?v=2"), Some((vec!["été (1).jpg".into()], "image/jpeg")));
        assert_eq!(image_names("sous/%2e%2e/a.gif"), Some((vec!["a.gif".into()], "image/gif")));
    }

    #[test]
    fn images_refusees() {
        for bad in [
            "", "a", "a.js", "a.md", "//serveur/p/a.png", "\\\\serveur\\p\\a.png", "%5C%5Cserveur%5Cp%5Ca.png",
            "%2F%2Fserveur%2Fp%2Fa.png", "/a.png", "C:/a.png", "C:a.png", "../a.png", "x/%2e%2e/%2e%2e/a.png", "con/../a.png",
            "x/..%2F..%2Fa.png", "outil.bat:a.png", "con.png", "x./a.png", "x /a.png", "a.png ", "a*.png", "a%00.png",
            "%FF.png", "https://exemple.test/a.png", "file:///C:/a.png", "data:image/png;base64,AA",
        ] {
            assert_eq!(image_names(bad), None, "{bad}");
        }
    }
}
