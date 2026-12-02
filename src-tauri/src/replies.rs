//! Réponses rendues à la page, dans la forme que son code attend déjà (version 1.2.0).

use crate::lang;
use mdcore::document::{Content, Expect, ReadError, SaveError, Saved};
use mdcore::images::ImageError;
use mdcore::session::Opened;
use serde::{Deserialize, Serialize};

const REFUSED: &str = "seuls les fichiers .md, .markdown et .txt sont pris en charge";

#[derive(Debug, Serialize, Clone)]
pub struct Document {
    pub id: String,
    pub path: String,
}

impl From<Opened> for Document {
    fn from(opened: Opened) -> Document {
        Document { id: opened.id, path: opened.path.to_string_lossy().into_owned() }
    }
}

pub fn documents(opened: Vec<Opened>) -> Vec<Document> {
    opened.into_iter().map(Document::from).collect()
}

/// État attendu du disque avant d'écrire : le texte vu, ou l'empreinte vue au dernier conflit.
/// La page ne peut pas demander d'écrire sans contrôle.
#[derive(Debug, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Check {
    Content { content: String },
    Stamp { stamp: Option<String> },
}

impl From<Check> for Expect {
    fn from(check: Check) -> Expect {
        match check {
            Check::Content { content } => Expect::Text(content),
            Check::Stamp { stamp } => Expect::Stamp(stamp),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct ReadReply {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    utf8: Option<bool>,
    /// `ENOENT` : le fichier n'existe plus.
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

pub fn read(outcome: Result<Content, ReadError>) -> ReadReply {
    let empty = ReadReply { ok: false, content: None, utf8: None, code: None, error: None };
    let error = |message: &str| Some(lang::error(message));
    match outcome {
        Ok(c) => ReadReply { ok: true, content: Some(c.text), utf8: Some(c.utf8), ..empty },
        Err(ReadError::Refused) => ReadReply { error: error(REFUSED), ..empty },
        Err(ReadError::TooBig) => ReadReply { error: error("fichier trop volumineux (20 Mo au plus)"), ..empty },
        Err(ReadError::Missing) => ReadReply { code: Some("ENOENT"), error: error("fichier introuvable"), ..empty },
        Err(ReadError::Unreadable(message)) => ReadReply { error: error(&message), ..empty },
    }
}

#[derive(Debug, Serialize)]
pub struct Disk {
    exists: bool,
    stamp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    utf8: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveReply {
    ok: bool,
    /// Écrit directement dans le fichier, sans la protection contre une interruption.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    in_place: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    conflict: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    disk: Option<Disk>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

pub fn save(outcome: Result<Saved, SaveError>) -> SaveReply {
    let empty = SaveReply { ok: false, in_place: false, conflict: false, disk: None, error: None };
    let error = |message: &str| Some(lang::error(message));
    match outcome {
        Ok(saved) => SaveReply { ok: true, in_place: saved == Saved::InPlace, ..empty },
        Err(SaveError::Refused) => SaveReply { error: error(REFUSED), ..empty },
        Err(SaveError::Declined) => SaveReply { error: error("écriture non confirmée, le fichier n'a pas été modifié"), ..empty },
        Err(SaveError::Conflict(found)) => {
            let disk = match found {
                Some(c) => Disk { exists: true, stamp: Some(c.stamp), content: Some(c.text), utf8: Some(c.utf8) },
                None => Disk { exists: false, stamp: None, content: None, utf8: None },
            };
            SaveReply { conflict: true, disk: Some(disk), ..empty }
        }
        Err(SaveError::Busy) => SaveReply { error: error("un autre programme utilise ce fichier"), ..empty },
        Err(SaveError::Failed(message)) => SaveReply { error: error(&message), ..empty },
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageReply {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    rel_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

pub fn image(outcome: Result<String, ImageError>) -> ImageReply {
    let failed = |message: String| ImageReply { ok: false, rel_path: None, error: Some(lang::error(&message)) };
    match outcome {
        Ok(path) => ImageReply { ok: true, rel_path: Some(path), error: None },
        Err(ImageError::Refused) => failed("emplacement refusé".into()),
        Err(ImageError::Declined) => failed("écriture non confirmée, l'image n'a pas été ajoutée".into()),
        Err(ImageError::Missing) => failed("fichier introuvable".into()),
        Err(ImageError::TooBig) => failed("image trop volumineuse (20 Mo au plus)".into()),
        Err(ImageError::Failed(message)) => failed(message),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_str, json, to_value};

    fn expect(json: &str) -> Option<Expect> {
        from_str::<Check>(json).ok().map(Expect::from)
    }

    #[test]
    fn controle_recu_de_la_page() {
        assert!(matches!(expect(r#"{"content":"a"}"#), Some(Expect::Text(t)) if t == "a"));
        assert!(matches!(expect(r#"{"stamp":"ab"}"#), Some(Expect::Stamp(Some(s))) if s == "ab"));
        assert!(matches!(expect(r#"{"stamp":null}"#), Some(Expect::Stamp(None))));
        // Rien ne permet de demander une écriture sans contrôle.
        for refused in [r#""Anything""#, r#"{"anything":true}"#, r#"{"content":"a","stamp":"b"}"#, "true"] {
            assert!(expect(refused).is_none(), "{refused}");
        }
    }

    #[test]
    fn forme_des_reponses() {
        let missing = to_value(read(Err(ReadError::Missing))).unwrap();
        assert_eq!(missing, json!({"ok": false, "code": "ENOENT", "error": "fichier introuvable"}));
        assert_eq!(to_value(save(Ok(Saved::Unchanged))).unwrap(), json!({"ok": true}));
        assert_eq!(to_value(save(Ok(Saved::InPlace))).unwrap(), json!({"ok": true, "inPlace": true}));
        assert_eq!(
            to_value(save(Err(SaveError::Conflict(None)))).unwrap(),
            json!({"ok": false, "conflict": true, "disk": {"exists": false, "stamp": null}})
        );
        assert_eq!(
            to_value(image(Ok("a.assets/image-1.png".into()))).unwrap(),
            json!({"ok": true, "relPath": "a.assets/image-1.png"})
        );
    }
}
