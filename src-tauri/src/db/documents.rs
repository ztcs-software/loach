//! Writer's documents: the `documents` table, and the earlier versions kept
//! of each in `document_versions`.
//!
//! The page saves as the user types, so an update only ever changes a row
//! that's there: a save that arrives late can't bring a deleted document
//! back, or put one into another profile's database.

use anyhow::{bail, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::Database;

/// Longest document, in characters. The editor stops there too
/// (`MAX_DOCUMENT_CHARS` in `src/lib/writer.ts`).
pub const MAX_DOCUMENT_CHARS: usize = 500_000;

/// Longest title, in characters.
const MAX_TITLE_CHARS: usize = 200;

/// Versions kept of one document; older ones go.
const VERSIONS_KEPT: i64 = 50;

/// While a document is being written, how long until the next version is
/// kept, in ms.
const VERSION_EVERY_MS: i64 = 10 * 60 * 1000;

/// How much of a document's start the list gets, in characters: its name
/// until it has a title, and a few lines on its card.
const EXCERPT_CHARS: usize = 300;

/// A document with its text.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct Document {
    pub id: String,
    /// Empty until the user or the model names it; the page then shows its
    /// first line.
    pub title: String,
    pub content: String,
    /// `"markdown"` for text, else the language of a code document.
    pub language: String,
    /// About this document: a note for the model.
    #[serde(default)]
    pub instructions: String,
    pub created_at: i64,
    /// When the text last changed. A new title doesn't count.
    pub updated_at: i64,
}

/// A document as the list shows it.
#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct DocumentMeta {
    pub id: String,
    pub title: String,
    pub excerpt: String,
    pub language: String,
    pub words: usize,
    pub chars: usize,
    pub lines: usize,
    pub created_at: i64,
    pub updated_at: i64,
}

impl From<Document> for DocumentMeta {
    fn from(d: Document) -> Self {
        Self {
            excerpt: d.content.trim_start().chars().take(EXCERPT_CHARS).collect(),
            words: word_count(&d.content),
            chars: d.content.chars().count(),
            lines: d.content.split('\n').count(),
            id: d.id,
            title: d.title,
            language: d.language,
            created_at: d.created_at,
            updated_at: d.updated_at,
        }
    }
}

/// What a save changes; the rest stays.
#[derive(Debug, Default, Deserialize)]
pub struct DocumentPatch {
    pub title: Option<String>,
    pub content: Option<String>,
    pub language: Option<String>,
    pub instructions: Option<String>,
}

/// A change to keep the text before it for, however recent the last version
/// is: an accepted AI edit, or another version put back.
#[derive(Debug, Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum KeepVersion {
    Ai,
    Restore,
}

/// An earlier version of a document, without its text.
#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct DocumentVersion {
    pub id: String,
    /// What it was kept before: `"ai"`, `"restore"`, or `"time"` for a
    /// change while writing.
    pub reason: String,
    pub words: usize,
    /// When its text was last changed.
    pub saved_at: i64,
}

const DOCUMENT_SELECT: &str = "SELECT id, title, content, language, instructions, created_at, updated_at FROM documents";

fn document_from_row(r: &rusqlite::Row) -> rusqlite::Result<Document> {
    Ok(Document {
        id: r.get(0)?,
        title: r.get(1)?,
        content: r.get(2)?,
        language: r.get(3)?,
        instructions: r.get(4)?,
        created_at: r.get(5)?,
        updated_at: r.get(6)?,
    })
}

/// Every document, for the export.
pub(super) fn all_documents() -> super::Streamed<Document> {
    super::Streamed { sql: format!("{DOCUMENT_SELECT} ORDER BY created_at, rowid"), map: document_from_row }
}

fn load_document(conn: &Connection, id: &str) -> Result<Option<Document>> {
    Ok(conn.query_row(&format!("{DOCUMENT_SELECT} WHERE id = ?1"), [id], document_from_row).optional()?)
}

fn check_length(content: &str) -> Result<()> {
    if content.chars().nth(MAX_DOCUMENT_CHARS).is_some() {
        bail!("A document can hold at most 500,000 characters.");
    }
    Ok(())
}

fn cut_title(title: &str) -> String {
    title.trim().chars().take(MAX_TITLE_CHARS).collect()
}

fn insert_document(conn: &Connection, d: &Document) -> Result<()> {
    conn.execute(
        "INSERT INTO documents (id, title, content, language, instructions, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![d.id, d.title, d.content, d.language, d.instructions, d.created_at, d.updated_at],
    )?;
    Ok(())
}

/// Bring a backup's documents back, without versions: the export has none.
pub(super) fn restore_documents(tx: &Transaction, rows: &[Document]) -> Result<()> {
    for d in rows {
        insert_document(tx, d)?;
    }
    Ok(())
}

/// Keep `stored`, about to be overwritten, as a version if one is due, and
/// drop the document's oldest past [`VERSIONS_KEPT`].
fn keep_version(tx: &Transaction, stored: &Document, keep: Option<KeepVersion>, now_ms: i64) -> Result<()> {
    if stored.content.trim().is_empty() {
        return Ok(());
    }
    let newest: Option<(i64, bool)> = tx
        .query_row(
            "SELECT created_at, content = ?2 FROM document_versions WHERE document_id = ?1
             ORDER BY created_at DESC, rowid DESC LIMIT 1",
            params![stored.id, stored.content],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let due = match newest {
        // The same text is there already.
        Some((_, true)) => false,
        Some((at, _)) => keep.is_some() || now_ms - at >= VERSION_EVERY_MS,
        // The text it was made with (a file, a duplicate) is always kept.
        None => {
            keep.is_some()
                || stored.updated_at == stored.created_at
                || now_ms - stored.created_at >= VERSION_EVERY_MS
        }
    };
    if !due {
        return Ok(());
    }
    let reason = match keep {
        Some(KeepVersion::Ai) => "ai",
        Some(KeepVersion::Restore) => "restore",
        None => "time",
    };
    tx.execute(
        "INSERT INTO document_versions (id, document_id, content, reason, saved_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![Uuid::new_v4().to_string(), stored.id, stored.content, reason, stored.updated_at, now_ms],
    )?;
    tx.execute(
        "DELETE FROM document_versions WHERE document_id = ?1 AND id NOT IN (
             SELECT id FROM document_versions WHERE document_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2)",
        params![stored.id, VERSIONS_KEPT],
    )?;
    Ok(())
}

impl Database {
    /// Every document, the last one written in first.
    pub fn list_documents(&self) -> Result<Vec<DocumentMeta>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(&format!("{DOCUMENT_SELECT} ORDER BY updated_at DESC, rowid DESC"))?;
            let rows = stmt.query_map([], |r| document_from_row(r).map(DocumentMeta::from))?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    pub fn get_document(&self, id: &str) -> Result<Option<Document>> {
        self.with_read(|conn| load_document(conn, id))
    }

    pub fn create_document(&self, title: &str, content: String, language: String, now_ms: i64) -> Result<DocumentMeta> {
        check_length(&content)?;
        let document = Document {
            id: Uuid::new_v4().to_string(),
            title: cut_title(title),
            content,
            language,
            instructions: String::new(),
            created_at: now_ms,
            updated_at: now_ms,
        };
        insert_document(&self.conn.lock(), &document)?;
        Ok(document.into())
    }

    /// Save `patch`, keeping the text it replaces as a version when one is
    /// due ([`keep_version`]). `None` when the document no longer exists.
    pub fn update_document(
        &self,
        id: &str,
        patch: DocumentPatch,
        keep: Option<KeepVersion>,
        now_ms: i64,
    ) -> Result<Option<DocumentMeta>> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let Some(mut document) = load_document(&tx, id)? else { return Ok(None) };
        if let Some(content) = patch.content.filter(|c| *c != document.content) {
            check_length(&content)?;
            keep_version(&tx, &document, keep, now_ms)?;
            document.content = content;
            document.updated_at = now_ms;
        }
        if let Some(title) = patch.title {
            document.title = cut_title(&title);
        }
        if let Some(language) = patch.language {
            document.language = language;
        }
        if let Some(instructions) = patch.instructions {
            document.instructions = instructions;
        }
        tx.execute(
            "UPDATE documents SET title = ?2, content = ?3, language = ?4, instructions = ?5, updated_at = ?6
             WHERE id = ?1",
            params![
                document.id,
                document.title,
                document.content,
                document.language,
                document.instructions,
                document.updated_at
            ],
        )?;
        tx.commit()?;
        Ok(Some(document.into()))
    }

    /// Delete a document and its versions.
    pub fn delete_document(&self, id: &str) -> Result<()> {
        self.conn.lock().execute("DELETE FROM documents WHERE id = ?1", [id])?;
        Ok(())
    }

    /// A document's earlier versions, newest first.
    pub fn document_versions(&self, document_id: &str) -> Result<Vec<DocumentVersion>> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, reason, content, saved_at FROM document_versions WHERE document_id = ?1
                 ORDER BY created_at DESC, rowid DESC",
            )?;
            let rows = stmt.query_map([document_id], |r| {
                let content: String = r.get(2)?;
                Ok(DocumentVersion {
                    id: r.get(0)?,
                    reason: r.get(1)?,
                    words: word_count(&content),
                    saved_at: r.get(3)?,
                })
            })?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    /// The text of one version, or `None` once it's gone.
    pub fn document_version(&self, version_id: &str) -> Result<Option<String>> {
        self.with_read(|conn| {
            Ok(conn
                .query_row("SELECT content FROM document_versions WHERE id = ?1", [version_id], |r| r.get(0))
                .optional()?)
        })
    }
}

/// Words, not counting the `#` and `-` of Markdown.
fn word_count(text: &str) -> usize {
    text.split_whitespace().filter(|w| w.contains(char::is_alphanumeric)).count()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    const MIN: i64 = 60_000;

    fn fresh_db() -> (Database, TempDir) {
        let dir = TempDir::new().expect("tempdir");
        let db = Database::open(&dir.path().join("loach.db")).expect("open");
        db.migrate().expect("migrate");
        (db, dir)
    }

    fn write(db: &Database, id: &str, content: &str, keep: Option<KeepVersion>, now_ms: i64) -> DocumentMeta {
        let patch = DocumentPatch { content: Some(content.into()), ..Default::default() };
        db.update_document(id, patch, keep, now_ms).unwrap().expect("the document is there")
    }

    /// A document's versions as (reason, text, when it was written).
    fn versions(db: &Database, id: &str) -> Vec<(String, String, i64)> {
        let list = db.document_versions(id).unwrap();
        list.into_iter().map(|v| (v.reason, db.document_version(&v.id).unwrap().unwrap(), v.saved_at)).collect()
    }

    #[test]
    fn a_document_is_made_changed_and_deleted() {
        let (db, _dir) = fresh_db();
        let doc = db.create_document("", String::new(), "markdown".into(), 1_000).unwrap();
        let other = db.create_document("  Other  ", "x".into(), "python".into(), 2_000).unwrap();
        assert_eq!((other.title.as_str(), other.words, other.lines), ("Other", 1, 1));

        let saved = write(&db, &doc.id, "\n# Zażółć gęślą\n\n- jaźń", None, 3_000);
        assert_eq!((saved.words, saved.lines, saved.updated_at), (3, 4, 3_000));
        assert!(saved.excerpt.starts_with("# Zażółć"));

        // A name alone doesn't count as writing in it.
        let patch = DocumentPatch {
            title: Some("Notes".into()),
            language: Some("text".into()),
            instructions: Some("For Ola.".into()),
            ..Default::default()
        };
        let named = db.update_document(&doc.id, patch, None, 9_000).unwrap().unwrap();
        assert_eq!((named.title.as_str(), named.language.as_str(), named.updated_at), ("Notes", "text", 3_000));
        let stored = db.get_document(&doc.id).unwrap().unwrap();
        assert_eq!((stored.content.as_str(), stored.instructions.as_str()), ("\n# Zażółć gęślą\n\n- jaźń", "For Ola."));
        assert_eq!(db.list_documents().unwrap().iter().map(|d| d.id.clone()).collect::<Vec<_>>(), [doc.id.clone(), other.id]);

        // A save that arrives after the delete doesn't bring it back.
        db.delete_document(&doc.id).unwrap();
        let late = DocumentPatch { content: Some("late".into()), ..Default::default() };
        assert!(db.update_document(&doc.id, late, None, 10_000).unwrap().is_none());
        assert_eq!(db.list_documents().unwrap().len(), 1);
    }

    #[test]
    fn versions_are_kept_every_ten_minutes_and_before_an_ai_edit_or_a_restore() {
        let (db, _dir) = fresh_db();
        let doc = db.create_document("", String::new(), "markdown".into(), 0).unwrap();
        write(&db, &doc.id, "one", None, 1);
        write(&db, &doc.id, "two", None, 9 * MIN);
        assert!(versions(&db, &doc.id).is_empty(), "nothing yet: it was started nine minutes ago");

        write(&db, &doc.id, "three", None, 10 * MIN);
        write(&db, &doc.id, "four", None, 11 * MIN);
        let two = ("time".to_string(), "two".to_string(), 9 * MIN);
        assert_eq!(versions(&db, &doc.id), std::slice::from_ref(&two));

        write(&db, &doc.id, "five", Some(KeepVersion::Ai), 12 * MIN);
        write(&db, &doc.id, "four", Some(KeepVersion::Restore), 13 * MIN);
        let four = ("ai".to_string(), "four".to_string(), 11 * MIN);
        let five = ("restore".to_string(), "five".to_string(), 12 * MIN);
        assert_eq!(versions(&db, &doc.id), [five, four, two]);

        // Back after a pause: the text as it was left, once, by the time it
        // was written.
        write(&db, &doc.id, "six", None, 90 * MIN);
        write(&db, &doc.id, "seven", None, 90 * MIN + 1);
        assert_eq!(versions(&db, &doc.id)[0], ("time".into(), "four".into(), 13 * MIN));
        assert_eq!(versions(&db, &doc.id).len(), 4);

        // The same text again is no change, and a delete takes them all.
        write(&db, &doc.id, "seven", Some(KeepVersion::Ai), 91 * MIN);
        assert_eq!(versions(&db, &doc.id).len(), 4);
        db.delete_document(&doc.id).unwrap();
        assert!(versions(&db, &doc.id).is_empty());
    }

    #[test]
    fn the_text_a_document_was_made_with_is_kept_at_its_first_change() {
        let (db, _dir) = fresh_db();
        let doc = db.create_document("notes.py", "print(1)".into(), "python".into(), 0).unwrap();
        write(&db, &doc.id, "print(2)", None, 5);
        write(&db, &doc.id, "print(3)", None, 6);
        assert_eq!(versions(&db, &doc.id), [("time".into(), "print(1)".into(), 0)]);
    }

    #[test]
    fn only_the_newest_versions_are_kept() {
        let (db, _dir) = fresh_db();
        let doc = db.create_document("", "0".into(), "markdown".into(), 0).unwrap();
        let other = db.create_document("", "a".into(), "markdown".into(), 0).unwrap();
        write(&db, &other.id, "b", None, 1);
        for i in 1..=60 {
            write(&db, &doc.id, &i.to_string(), Some(KeepVersion::Ai), i);
        }
        let kept = versions(&db, &doc.id);
        assert_eq!(kept.len(), VERSIONS_KEPT as usize);
        assert_eq!((kept[0].1.as_str(), kept[49].1.as_str()), ("59", "10"));
        assert_eq!(versions(&db, &other.id).len(), 1, "another document's stay");
    }

    #[test]
    fn a_document_has_a_longest_length() {
        let (db, _dir) = fresh_db();
        let longest = "ż".repeat(MAX_DOCUMENT_CHARS);
        let doc = db.create_document("", longest.clone(), "markdown".into(), 0).unwrap();
        assert!(db.create_document("", format!("{longest}x"), "markdown".into(), 0).is_err());
        let patch = DocumentPatch { content: Some(format!("{longest}x")), ..Default::default() };
        assert!(db.update_document(&doc.id, patch, None, 1).is_err());
        assert_eq!(db.get_document(&doc.id).unwrap().unwrap().content, longest);
    }

    #[test]
    fn an_export_carries_documents_and_a_restore_brings_them_back_without_versions() {
        let (db, _dir) = fresh_db();
        let doc = db.create_document("Plan", "one".into(), "markdown".into(), 5).unwrap();
        write(&db, &doc.id, "two", Some(KeepVersion::Ai), 6);
        let snap = db.snapshot().unwrap();
        assert!(!serde_json::to_string(&snap).unwrap().contains("\"one\""), "versions stay behind");

        let (other, _other_dir) = fresh_db();
        let gone = other.create_document("Gone", "x".into(), "markdown".into(), 1).unwrap();
        write(&other, &gone.id, "y", None, 2);
        let stats = other.restore_snapshot(&snap).unwrap();
        assert_eq!((stats.documents, stats.left_out), (1, 0));
        assert_eq!(other.get_document(&doc.id).unwrap(), db.get_document(&doc.id).unwrap());
        assert!(other.get_document(&gone.id).unwrap().is_none());
        assert!(versions(&other, &gone.id).is_empty());
    }

    #[test]
    fn both_erases_remove_documents_and_their_versions() {
        for wipe in [Database::wipe_user_data, Database::wipe_all] {
            let (db, _dir) = fresh_db();
            let doc = db.create_document("", "one".into(), "markdown".into(), 0).unwrap();
            write(&db, &doc.id, "two", None, 1);
            assert_eq!(versions(&db, &doc.id).len(), 1);
            wipe(&db).unwrap();
            assert!(db.list_documents().unwrap().is_empty());
            assert!(versions(&db, &doc.id).is_empty());
        }
    }
}
