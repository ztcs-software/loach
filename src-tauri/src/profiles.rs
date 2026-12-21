//! Profiles: separate sets of everything Loach keeps in its database —
//! chats, Spaces, snippets, the Library, agents, MCP servers, providers and
//! settings — one open at a time, each like an install of its own. Each is
//! its own SQLite file: Default is the `loach.db` every install had before
//! profiles, so an update lands on it with nothing to migrate; the others
//! are `profiles/<id>/loach.db`. Each keeps its own API keys too (`secrets`
//! puts the keyring accounts of the others under their id). Shared by all:
//! the app lock, the built-in engine and its models, the skill folders.
//!
//! Which profiles exist, their names and the open one are in
//! `profiles.json` next to `loach.db`. No file means Default alone.

use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use once_cell::sync::Lazy;
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};

use crate::db::Database;

pub const DEFAULT_ID: &str = "default";
const DEFAULT_NAME: &str = "Default";
const REGISTRY_FILE: &str = "profiles.json";
pub const MAX_NAME_CHARS: usize = 40;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Profile {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Registry {
    /// The open profile's id.
    pub active: String,
    /// Default first, then the others in the order they were added.
    pub profiles: Vec<Profile>,
}

impl Default for Registry {
    fn default() -> Self {
        Self {
            active: DEFAULT_ID.to_string(),
            profiles: vec![Profile { id: DEFAULT_ID.to_string(), name: DEFAULT_NAME.to_string() }],
        }
    }
}

impl Registry {
    /// The registry as read from a file someone may have edited: Default
    /// there and first, every other id one Loach makes (a UUID, as a path
    /// component it can't leave `profiles/`), no id twice, and the open
    /// profile one of them.
    fn normalized(self) -> Self {
        let default_name = self
            .profiles
            .iter()
            .find(|p| p.id == DEFAULT_ID)
            .map_or(DEFAULT_NAME.to_string(), |p| p.name.clone());
        let mut profiles = vec![Profile { id: DEFAULT_ID.to_string(), name: default_name }];
        for p in self.profiles {
            if is_profile_id(&p.id) && !profiles.iter().any(|q| q.id == p.id) {
                profiles.push(p);
            }
        }
        let active = if profiles.iter().any(|p| p.id == self.active) {
            self.active
        } else {
            DEFAULT_ID.to_string()
        };
        Self { active, profiles }
    }
}

/// Whether `id` is one `create` would make: a UUID in its hyphenated form.
fn is_profile_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|u| u.hyphenated().to_string() == id)
}

/// The open profile's id, for the keyring accounts in `secrets`. Kept in
/// step with the registry by `Profiles`.
static ACTIVE: Lazy<RwLock<String>> = Lazy::new(|| RwLock::new(DEFAULT_ID.to_string()));

pub fn active_id() -> String {
    ACTIVE.read().clone()
}

fn db_path(data_dir: &Path, id: &str) -> PathBuf {
    if id == DEFAULT_ID {
        data_dir.join("loach.db")
    } else {
        profile_dir(data_dir, id).join("loach.db")
    }
}

fn profile_dir(data_dir: &Path, id: &str) -> PathBuf {
    data_dir.join("profiles").join(id)
}

/// `name` trimmed, once it's one a profile may have: not empty, not too
/// long, and not another profile's (case aside).
fn clean_name<'a>(name: &str, others: impl IntoIterator<Item = &'a str>) -> Result<String> {
    let name = name.trim();
    if name.is_empty() {
        bail!("A profile needs a name.");
    }
    if name.chars().count() > MAX_NAME_CHARS {
        bail!("A profile name can be at most {MAX_NAME_CHARS} characters.");
    }
    let lower = name.to_lowercase();
    if others.into_iter().any(|o| o.to_lowercase() == lower) {
        bail!("There's already a profile called “{name}”.");
    }
    Ok(name.to_string())
}

/// The profiles there are, as `AppState` holds them.
pub struct Profiles {
    data_dir: PathBuf,
    registry: Mutex<Registry>,
}

impl Profiles {
    /// Read `profiles.json` in `data_dir`. Missing — every install from
    /// before profiles — it's Default alone; unreadable, the same, with a
    /// warning: the other profiles' files stay where they are.
    pub fn load(data_dir: &Path) -> Self {
        let path = data_dir.join(REGISTRY_FILE);
        let registry = match std::fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str::<Registry>(&raw)
                .map(Registry::normalized)
                .unwrap_or_else(|e| {
                    tracing::warn!("couldn't read {}, opening the Default profile: {e}", path.display());
                    Registry::default()
                }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Registry::default(),
            Err(e) => {
                tracing::warn!("couldn't read {}, opening the Default profile: {e}", path.display());
                Registry::default()
            }
        };
        *ACTIVE.write() = registry.active.clone();
        Self { data_dir: data_dir.to_path_buf(), registry: Mutex::new(registry) }
    }

    pub fn registry(&self) -> Registry {
        self.registry.lock().clone()
    }

    /// The open profile's database file. Its folder is made if it's gone.
    pub fn active_db_path(&self) -> Result<PathBuf> {
        let path = db_path(&self.data_dir, &self.registry.lock().active);
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
        }
        Ok(path)
    }

    /// Profile `id`'s database file, or an error when there's no such profile.
    pub fn db_path(&self, id: &str) -> Result<PathBuf> {
        let registry = self.registry.lock();
        if !registry.profiles.iter().any(|p| p.id == id) {
            bail!("That profile no longer exists.");
        }
        Ok(db_path(&self.data_dir, id))
    }

    /// Add a profile called `name`, empty like a fresh install but past the
    /// setup wizard. It isn't opened: `mark_active` does that.
    pub fn create(&self, name: &str) -> Result<Profile> {
        let mut registry = self.registry.lock();
        let name = clean_name(name, registry.profiles.iter().map(|p| p.name.as_str()))?;
        let id = uuid::Uuid::new_v4().to_string();
        let dir = profile_dir(&self.data_dir, &id);
        let made = (|| {
            std::fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
            let db = Database::open(&db_path(&self.data_dir, &id))?;
            db.migrate()?;
            db.set_setting("onboarding_completed", "true")?;
            let mut next = registry.clone();
            next.profiles.push(Profile { id: id.clone(), name: name.clone() });
            self.save(&next)?;
            *registry = next;
            anyhow::Ok(())
        })();
        if let Err(e) = made {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(e);
        }
        Ok(Profile { id, name })
    }

    pub fn rename(&self, id: &str, name: &str) -> Result<()> {
        let mut registry = self.registry.lock();
        let name = clean_name(
            name,
            registry.profiles.iter().filter(|p| p.id != id).map(|p| p.name.as_str()),
        )?;
        let mut next = registry.clone();
        let profile = next
            .profiles
            .iter_mut()
            .find(|p| p.id == id)
            .ok_or_else(|| anyhow!("That profile no longer exists."))?;
        profile.name = name;
        self.save(&next)?;
        *registry = next;
        Ok(())
    }

    /// Record `id` as the open profile, the one the next launch opens too.
    /// The database is the caller's to reopen first.
    pub fn mark_active(&self, id: &str) -> Result<()> {
        let mut registry = self.registry.lock();
        if !registry.profiles.iter().any(|p| p.id == id) {
            bail!("That profile no longer exists.");
        }
        *ACTIVE.write() = id.to_string();
        let mut next = registry.clone();
        next.active = id.to_string();
        // Already in effect for this launch: a file that can't be written
        // only means the next one opens the profile before.
        if let Err(e) = self.save(&next) {
            tracing::warn!("couldn't record the open profile: {e:#}");
        }
        *registry = next;
        Ok(())
    }

    /// Delete profile `id`: its entry and its folder. Not Default, and not
    /// the open one. Returns its connections' ids, read first, whose API
    /// keys are the caller's to clear.
    pub fn delete(&self, id: &str) -> Result<Vec<String>> {
        let mut registry = self.registry.lock();
        if id == DEFAULT_ID {
            bail!("The Default profile can't be deleted.");
        }
        if registry.active == id {
            bail!("Switch to another profile before deleting this one.");
        }
        if !registry.profiles.iter().any(|p| p.id == id) {
            return Ok(Vec::new());
        }
        let keys = self.connection_ids(id);
        let mut next = registry.clone();
        next.profiles.retain(|p| p.id != id);
        self.save(&next)?;
        *registry = next;
        self.remove_files(id);
        Ok(keys)
    }

    /// Delete every profile but Default, and open Default (a factory reset,
    /// once the database is on it). Returns the ids of those deleted, each
    /// with its connections' ids, whose API keys are the caller's to clear.
    pub fn delete_all_but_default(&self) -> Result<Vec<(String, Vec<String>)>> {
        let mut registry = self.registry.lock();
        let gone: Vec<(String, Vec<String>)> = registry
            .profiles
            .iter()
            .filter(|p| p.id != DEFAULT_ID)
            .map(|p| (p.id.clone(), self.connection_ids(&p.id)))
            .collect();
        let next = Registry::default();
        *ACTIVE.write() = DEFAULT_ID.to_string();
        self.save(&next)?;
        *registry = next;
        for (id, _) in &gone {
            self.remove_files(id);
        }
        Ok(gone)
    }

    /// The ids of a listed profile's provider connections — whose API keys
    /// are under its keyring accounts — plus the legacy `openai` one, which
    /// may hold a key without a row, and web search's You.com one. Empty, with a warning, when its
    /// database can't be read.
    fn connection_ids(&self, id: &str) -> Vec<String> {
        let read = Database::open(&db_path(&self.data_dir, id)).and_then(|db| db.list_provider_connections());
        let mut ids: Vec<String> = match read {
            Ok(conns) => conns.into_iter().map(|c| c.id).collect(),
            Err(e) => {
                tracing::warn!("couldn't list a profile's connections: {e:#}");
                return Vec::new();
            }
        };
        let legacy = crate::providers::registry::LEGACY_OPENAI_ID;
        if !ids.iter().any(|c| c == legacy) {
            ids.push(legacy.to_string());
        }
        ids.push(crate::tools::web_search::KEY_ID.to_string());
        ids
    }

    fn remove_files(&self, id: &str) {
        let dir = profile_dir(&self.data_dir, id);
        if let Err(e) = std::fs::remove_dir_all(&dir) {
            if e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("couldn't remove {}: {e}", dir.display());
            }
        }
    }

    /// Write the registry: to a file beside it, then over it, so a crash
    /// mid-write leaves the old one.
    fn save(&self, registry: &Registry) -> Result<()> {
        let path = self.data_dir.join(REGISTRY_FILE);
        let tmp = self.data_dir.join(format!("{REGISTRY_FILE}.tmp"));
        std::fs::write(&tmp, serde_json::to_vec_pretty(registry)?)
            .with_context(|| format!("write {}", tmp.display()))?;
        std::fs::rename(&tmp, &path).with_context(|| format!("replace {}", path.display()))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn uuid() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    /// An install from before profiles has no `profiles.json`: it opens on
    /// Default, its `loach.db` where it always was.
    #[test]
    fn an_install_without_a_registry_opens_default_on_its_old_file() {
        let dir = TempDir::new().unwrap();
        let profiles = Profiles::load(dir.path());
        assert_eq!(profiles.registry(), Registry::default());
        assert_eq!(profiles.active_db_path().unwrap(), dir.path().join("loach.db"));
    }

    #[test]
    fn a_hand_edited_registry_is_put_right() {
        let other = uuid();
        let read = Registry {
            active: "../../elsewhere".into(),
            profiles: vec![
                Profile { id: other.clone(), name: "Work".into() },
                Profile { id: "../../elsewhere".into(), name: "Escape".into() },
                Profile { id: other.clone(), name: "Twice".into() },
                Profile { id: other.to_uppercase(), name: "Not canonical".into() },
                Profile { id: DEFAULT_ID.into(), name: "Home".into() },
            ],
        }
        .normalized();
        assert_eq!(read.active, DEFAULT_ID);
        assert_eq!(
            read.profiles,
            vec![
                Profile { id: DEFAULT_ID.into(), name: "Home".into() },
                Profile { id: other, name: "Work".into() },
            ]
        );
    }

    #[test]
    fn names_are_trimmed_bounded_and_unique() {
        assert_eq!(clean_name("  Work ", ["Default"]).unwrap(), "Work");
        assert!(clean_name("   ", []).is_err());
        assert!(clean_name(&"x".repeat(MAX_NAME_CHARS + 1), []).is_err());
        assert!(clean_name(&"ż".repeat(MAX_NAME_CHARS), []).is_ok());
        assert!(clean_name("default", ["Default"]).is_err());
    }

    /// A new profile is a database of its own, past the setup wizard, and
    /// the registry — read again by the next launch — keeps it, its name
    /// and which profile is open.
    #[test]
    fn a_new_profile_has_its_own_database_and_survives_a_restart() {
        let dir = TempDir::new().unwrap();
        let profiles = Profiles::load(dir.path());
        let work = profiles.create("Work").unwrap();
        assert!(profiles.create("work").is_err(), "same name");

        let path = profiles.db_path(&work.id).unwrap();
        assert_eq!(path, dir.path().join("profiles").join(&work.id).join("loach.db"));
        let db = Database::open(&path).unwrap();
        assert_eq!(db.get_setting("onboarding_completed").unwrap().as_deref(), Some("true"));
        drop(db);

        profiles.rename(DEFAULT_ID, "Home").unwrap();
        profiles.mark_active(&work.id).unwrap();

        let again = Profiles::load(dir.path());
        assert_eq!(again.registry().active, work.id);
        assert_eq!(again.registry().profiles[0].name, "Home");
        assert_eq!(again.active_db_path().unwrap(), path);
    }

    #[test]
    fn deleting_takes_the_files_but_never_default_or_the_open_one() {
        let dir = TempDir::new().unwrap();
        let profiles = Profiles::load(dir.path());
        let work = profiles.create("Work").unwrap();
        let play = profiles.create("Play").unwrap();
        assert!(profiles.delete(DEFAULT_ID).is_err());

        profiles.mark_active(&work.id).unwrap();
        assert!(profiles.delete(&work.id).is_err(), "the open one");
        profiles.mark_active(DEFAULT_ID).unwrap();

        // The seeded connection, `openai`, which may hold a key without a row,
        // and web search's You.com key.
        let keys = vec!["ollama".to_string(), "openai".to_string(), crate::tools::web_search::KEY_ID.to_string()];
        assert_eq!(profiles.delete(&work.id).unwrap(), keys);
        assert!(!profile_dir(dir.path(), &work.id).exists());
        assert!(profiles.db_path(&work.id).is_err());
        assert!(profile_dir(dir.path(), &play.id).exists());

        profiles.mark_active(&play.id).unwrap();
        assert_eq!(
            profiles.delete_all_but_default().unwrap(),
            [(play.id.clone(), keys)]
        );
        assert_eq!(profiles.registry(), Registry::default());
        assert!(!profile_dir(dir.path(), &play.id).exists());
    }
}
