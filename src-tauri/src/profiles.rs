//! Profiles: separate sets of everything Loach keeps in its database —
//! chats, Spaces, snippets, the Library, agents, MCP servers, providers and
//! settings — one open at a time, each like an install of its own. Each is
//! its own SQLite file: Default is the `loach.db` every install had before
//! profiles, so an update lands on it with nothing to migrate; the others
//! are `profiles/<id>/loach.db`. Each keeps its own API keys too (`secrets`
//! puts the keyring accounts of the others under their id). Shared by all:
//! the app lock, when it locks by itself and Internet cutoff
//! (`SHARED_SETTINGS`), the built-in engine and its models, the skill folders.
//!
//! Which profiles exist, their names and the open one are in
//! `profiles.json` next to `loach.db`. Without a readable one, they are found
//! by their folders again, under made-up names ([`Registry::recovered`]).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use once_cell::sync::Lazy;
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};

use crate::db::Database;

pub const DEFAULT_ID: &str = "default";
const DEFAULT_NAME: &str = "Default";
const REGISTRY_FILE: &str = "profiles.json";
const SHARED_FILE: &str = "auto_lock.json";
pub const MAX_NAME_CHARS: usize = 40;

/// The settings every profile shares, each with its values strictest first
/// and the default last. One app lock guards all profiles, so when it locks
/// by itself is one choice too: kept in each database, a new profile opened
/// with auto-lock off, and a restore changed it. They are in
/// `auto_lock.json` next to `profiles.json` instead, and so is Internet
/// cutoff: it covers the whole app, and switching profile mustn't end it.
const SHARED_SETTINGS: [(&str, &[&str]); 3] = [
    ("lock_idle_timeout", &["1m", "5m", "15m", "30m", "off"]),
    ("lock_on_hide", &["true", "false"]),
    (crate::cutoff::SETTING_KEY, &["true", "false"]),
];

pub fn is_shared_setting(key: &str) -> bool {
    SHARED_SETTINGS.iter().any(|(k, _)| *k == key)
}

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

    /// The registry without a readable `profiles.json`: Default, open, and a
    /// profile for each folder with a database, oldest first. Their names were
    /// only in that file. Listing Default alone, as for an install from before
    /// profiles, lost the others for good with the next change.
    fn recovered(data_dir: &Path) -> Self {
        let mut found: Vec<(Option<std::time::SystemTime>, String)> = std::fs::read_dir(data_dir.join("profiles"))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| {
                let id = e.file_name().into_string().ok()?;
                (is_profile_id(&id) && db_path(data_dir, &id).is_file())
                    .then(|| (e.metadata().and_then(|m| m.created()).ok(), id))
            })
            .collect();
        found.sort();
        let mut registry = Self::default();
        for (n, (_, id)) in (1..).zip(found) {
            let name = if n == 1 { "Recovered profile".to_string() } else { format!("Recovered profile {n}") };
            registry.profiles.push(Profile { id, name });
        }
        registry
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

/// The first column of `sql`'s rows in the database file at `path`. A plain
/// connection, closed on return: on Windows a file still open can't be
/// deleted, and `Database`'s reader pool closes its own a moment later.
fn read_column(path: &Path, sql: &str) -> Result<Vec<String>> {
    use rusqlite::OpenFlags;
    let conn = rusqlite::Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(std::time::Duration::from_secs(2))?;
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(rows)
}

/// A deleted profile, whose API keys are the caller's to clear.
#[derive(Debug, PartialEq, Eq)]
pub struct Deleted {
    pub id: String,
    pub name: String,
    /// The connection ids its keys are under.
    pub key_ids: Vec<String>,
    /// Its database couldn't be read, so there may be keys under other ids.
    pub ids_missing: bool,
}

/// Put Internet cutoff on or off, as the shared settings say.
fn apply_cutoff(shared: &BTreeMap<String, String>) {
    crate::cutoff::set(shared.get(crate::cutoff::SETTING_KEY).is_some_and(|v| v == "true"));
}

/// The profiles there are, as `AppState` holds them.
pub struct Profiles {
    data_dir: PathBuf,
    registry: Mutex<Registry>,
    /// `SHARED_SETTINGS`' values, once `load_shared_settings` has run.
    shared: Mutex<BTreeMap<String, String>>,
}

impl Profiles {
    /// Read `profiles.json` in `data_dir`. Missing — every install from
    /// before profiles — or damaged, the profiles are those with a folder.
    pub fn load(data_dir: &Path) -> Self {
        let path = data_dir.join(REGISTRY_FILE);
        let registry = match std::fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str::<Registry>(&raw)
                .map(Registry::normalized)
                .unwrap_or_else(|e| {
                    tracing::warn!("couldn't read {}, opening the Default profile: {e}", path.display());
                    Registry::recovered(data_dir)
                }),
            Err(e) => {
                if e.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!("couldn't read {}, opening the Default profile: {e}", path.display());
                }
                Registry::recovered(data_dir)
            }
        };
        *ACTIVE.write() = registry.active.clone();
        Self { data_dir: data_dir.to_path_buf(), registry: Mutex::new(registry), shared: Mutex::default() }
    }

    /// Read the settings every profile shares, at startup. Without a file (an
    /// install from before them, or a damaged one), each is the strictest any
    /// profile's database has. Internet cutoff is only ever in the file, so
    /// with a damaged one it's on: whoever had it on isn't put online without
    /// a word, and anyone else is told how to turn it off.
    pub fn load_shared_settings(&self) {
        let path = self.data_dir.join(SHARED_FILE);
        let read = std::fs::read_to_string(&path)
            .and_then(|raw| Ok(serde_json::from_str::<BTreeMap<String, String>>(&raw)?));
        let damaged = match read {
            Ok(values) => {
                apply_cutoff(&values);
                *self.shared.lock() = values;
                return;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => {
                tracing::warn!("couldn't read {}: {e}", path.display());
                true
            }
        };
        let paths: Vec<PathBuf> =
            self.registry.lock().profiles.iter().map(|p| db_path(&self.data_dir, &p.id)).collect();
        let mut values = BTreeMap::new();
        for (key, strictest_first) in SHARED_SETTINGS {
            let saved: Vec<String> = paths
                .iter()
                .flat_map(|p| {
                    read_column(p, &format!("SELECT value FROM settings WHERE key = '{key}'")).unwrap_or_else(|e| {
                        tracing::warn!("couldn't read `{key}` from {}: {e:#}", p.display());
                        Vec::new()
                    })
                })
                .collect();
            if let Some(value) = strictest_first.iter().find(|v| saved.iter().any(|s| s == *v)) {
                values.insert(key.to_string(), value.to_string());
            }
        }
        if damaged {
            values.insert(crate::cutoff::SETTING_KEY.to_string(), "true".to_string());
        }
        if let Err(e) = self.write(SHARED_FILE, &values) {
            tracing::warn!("couldn't save the shared settings: {e:#}");
        }
        apply_cutoff(&values);
        *self.shared.lock() = values;
    }

    /// The shared settings that have been set, by key; the rest are at their
    /// default.
    pub fn shared_settings(&self) -> BTreeMap<String, String> {
        self.shared.lock().clone()
    }

    pub fn set_shared_setting(&self, key: &str, value: &str) -> Result<()> {
        if !SHARED_SETTINGS.iter().any(|(k, values)| *k == key && values.contains(&value)) {
            bail!("`{value}` isn't a value of `{key}`.");
        }
        let mut shared = self.shared.lock();
        let mut next = shared.clone();
        next.insert(key.to_string(), value.to_string());
        self.write(SHARED_FILE, &next)?;
        apply_cutoff(&next);
        *shared = next;
        Ok(())
    }

    /// Put the shared settings back to their defaults (a factory reset).
    pub fn reset_shared_settings(&self) -> Result<()> {
        let mut shared = self.shared.lock();
        shared.clear();
        apply_cutoff(&shared);
        self.write(SHARED_FILE, &*shared)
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

    /// Delete profile `id`: its folder, then its entry, so one whose files
    /// can't be removed stays listed to try again. Not Default, and not the
    /// open one. Its API keys are the caller's to clear; `None` when there's
    /// no such profile.
    pub fn delete(&self, id: &str) -> Result<Option<Deleted>> {
        let mut registry = self.registry.lock();
        if id == DEFAULT_ID {
            bail!("The Default profile can't be deleted.");
        }
        if registry.active == id {
            bail!("Switch to another profile before deleting this one.");
        }
        let Some(profile) = registry.profiles.iter().find(|p| p.id == id).cloned() else {
            return Ok(None);
        };
        let deleted = self.remove(&profile)?;
        let mut next = registry.clone();
        next.profiles.retain(|p| p.id != id);
        self.save(&next)?;
        *registry = next;
        Ok(Some(deleted))
    }

    /// Delete every profile but Default, and open Default (a factory reset,
    /// once the database is on it). Returns those deleted, whose API keys are
    /// the caller's to clear, and what's still there, as the user is told it:
    /// a profile whose files can't be removed stays listed.
    pub fn delete_all_but_default(&self) -> (Vec<Deleted>, Vec<String>) {
        let mut registry = self.registry.lock();
        let (mut gone, mut left) = (Vec::new(), Vec::new());
        let mut next = Registry::default();
        for profile in registry.profiles.iter().filter(|p| p.id != DEFAULT_ID) {
            match self.remove(profile) {
                Ok(deleted) => gone.push(deleted),
                Err(e) => {
                    left.push(format!("The profile “{}”, still in the profile menu. {e:#}", profile.name));
                    next.profiles.push(profile.clone());
                }
            }
        }
        *ACTIVE.write() = DEFAULT_ID.to_string();
        if let Err(e) = self.save(&next) {
            left.push(format!("The list of profiles: {e:#}"));
        }
        *registry = next;
        (gone, left)
    }

    /// Remove a profile's files, once the ids its API keys are under are read:
    /// its provider connections', the legacy `openai` one, which may hold a
    /// key without a row, and web search's You.com one.
    fn remove(&self, profile: &Profile) -> Result<Deleted> {
        let read = read_column(&db_path(&self.data_dir, &profile.id), "SELECT id FROM provider_connections");
        if let Err(e) = &read {
            tracing::warn!("couldn't list a profile's connections: {e:#}");
        }
        let ids_missing = read.is_err();
        let mut key_ids = read.unwrap_or_default();
        let legacy = crate::providers::registry::LEGACY_OPENAI_ID;
        if !key_ids.iter().any(|c| c == legacy) {
            key_ids.push(legacy.to_string());
        }
        key_ids.push(crate::tools::web_search::KEY_ID.to_string());

        let dir = profile_dir(&self.data_dir, &profile.id);
        match std::fs::remove_dir_all(&dir) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                bail!("Couldn't delete the files in {}: {e}", dir.display());
            }
            _ => {}
        }
        Ok(Deleted { id: profile.id.clone(), name: profile.name.clone(), key_ids, ids_missing })
    }

    fn save(&self, registry: &Registry) -> Result<()> {
        self.write(REGISTRY_FILE, registry)
    }

    /// Write `file` in the data folder: to a file beside it, on disk before
    /// it goes over the old one, so a crash or a power cut leaves one or the
    /// other whole.
    fn write(&self, file: &str, value: &impl Serialize) -> Result<()> {
        use std::io::Write as _;
        let path = self.data_dir.join(file);
        let tmp = self.data_dir.join(format!("{file}.tmp"));
        let json = serde_json::to_vec_pretty(value)?;
        std::fs::File::create(&tmp)
            .and_then(|mut f| f.write_all(&json).and_then(|()| f.sync_all()))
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

    /// A damaged or missing `profiles.json` listed Default alone, and the next
    /// change made that permanent: the other profiles' files stayed on disk
    /// with nothing to open them.
    #[test]
    fn profiles_are_found_by_their_folders_without_a_readable_registry() {
        let dir = TempDir::new().unwrap();
        let profiles = Profiles::load(dir.path());
        let work = profiles.create("Work").unwrap();
        let home = profiles.create("Home").unwrap();
        profiles.mark_active(&work.id).unwrap();
        // Neither a profile of Loach's nor one with anything in it.
        std::fs::create_dir_all(dir.path().join("profiles/backup")).unwrap();
        std::fs::create_dir_all(profile_dir(dir.path(), &uuid())).unwrap();

        let path = dir.path().join(REGISTRY_FILE);
        let whole = std::fs::read(&path).unwrap();
        let ids = |r: &Registry| {
            let mut ids: Vec<String> = r.profiles[1..].iter().map(|p| p.id.clone()).collect();
            ids.sort();
            ids
        };
        let mut both = vec![work.id.clone(), home.id.clone()];
        both.sort();
        for damaged in [Some(&whole[..whole.len() / 2]), Some(&b"\0\0\0\0"[..]), Some(&b""[..]), None] {
            match damaged {
                Some(bytes) => std::fs::write(&path, bytes).unwrap(),
                None => std::fs::remove_file(&path).unwrap(),
            }
            let found = Profiles::load(dir.path()).registry();
            assert_eq!(found.active, DEFAULT_ID);
            assert_eq!(ids(&found), both);
            assert_eq!(found.profiles[1].name, "Recovered profile");
            assert_eq!(found.profiles[2].name, "Recovered profile 2");
        }

        // They can be renamed and opened, and stay listed.
        let profiles = Profiles::load(dir.path());
        profiles.rename(&work.id, "Work").unwrap();
        profiles.mark_active(&work.id).unwrap();
        let read = Profiles::load(dir.path()).registry();
        assert_eq!((read.active.as_str(), ids(&read)), (work.id.as_str(), both));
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
        let deleted = |p: &Profile| Deleted {
            id: p.id.clone(),
            name: p.name.clone(),
            key_ids: vec!["ollama".into(), "openai".into(), crate::tools::web_search::KEY_ID.into()],
            ids_missing: false,
        };
        assert_eq!(profiles.delete(&work.id).unwrap(), Some(deleted(&work)));
        assert!(!profile_dir(dir.path(), &work.id).exists());
        assert!(profiles.db_path(&work.id).is_err());
        assert!(profile_dir(dir.path(), &play.id).exists());

        profiles.mark_active(&play.id).unwrap();
        assert_eq!(profiles.delete_all_but_default(), (vec![deleted(&play)], vec![]));
        assert_eq!(profiles.registry(), Registry::default());
        assert!(!profile_dir(dir.path(), &play.id).exists());
    }

    /// A profile whose folder can't be deleted used to vanish from the list
    /// with its chats still on disk, where nothing could delete them later.
    #[test]
    fn a_profile_whose_files_stay_is_still_listed() {
        let dir = TempDir::new().unwrap();
        let profiles = Profiles::load(dir.path());
        let work = profiles.create("Work").unwrap();
        // A file where its folder was: `remove_dir_all` refuses it everywhere.
        let folder = profile_dir(dir.path(), &work.id);
        std::fs::remove_dir_all(&folder).unwrap();
        std::fs::write(&folder, "").unwrap();

        assert!(profiles.delete(&work.id).is_err());
        let (gone, left) = profiles.delete_all_but_default();
        assert!(gone.is_empty());
        assert!(left.len() == 1 && left[0].contains("“Work”"), "{left:?}");
        assert_eq!(Profiles::load(dir.path()).registry().profiles[1], work);

        // Out of the way, it goes — and says its connections weren't read.
        std::fs::remove_file(&folder).unwrap();
        let (gone, left) = profiles.delete_all_but_default();
        assert!(gone[0].ids_missing && left.is_empty());
        assert_eq!(profiles.registry(), Registry::default());
    }

    /// When the app locks by itself is one choice for every profile: the
    /// strictest of what each had saved, then whatever is set, through a new
    /// profile and a restart.
    #[test]
    fn auto_lock_is_shared_starting_from_the_strictest() {
        let dir = TempDir::new().unwrap();
        let profiles = Profiles::load(dir.path());
        let default_db = Database::open(&profiles.active_db_path().unwrap()).unwrap();
        default_db.migrate().unwrap();
        default_db.set_setting("lock_idle_timeout", "15m").unwrap();
        default_db.set_setting("lock_on_hide", "false").unwrap();
        for (name, idle, hide) in [("Work", "5m", "true"), ("Play", "off", "false"), ("Odd", "2 days", "?")] {
            let p = profiles.create(name).unwrap();
            let db = Database::open(&profiles.db_path(&p.id).unwrap()).unwrap();
            db.set_setting("lock_idle_timeout", idle).unwrap();
            db.set_setting("lock_on_hide", hide).unwrap();
        }
        let values = |p: &Profiles| {
            let s = p.shared_settings();
            (s.get("lock_idle_timeout").cloned(), s.get("lock_on_hide").cloned())
        };
        profiles.load_shared_settings();
        assert_eq!(values(&profiles), (Some("5m".into()), Some("true".into())));

        profiles.set_shared_setting("lock_idle_timeout", "off").unwrap();
        assert!(profiles.set_shared_setting("lock_idle_timeout", "2 days").is_err());
        assert!(profiles.set_shared_setting("theme", "dark").is_err());
        let again = Profiles::load(dir.path());
        again.load_shared_settings();
        assert_eq!(values(&again), (Some("off".into()), Some("true".into())), "the file, not the databases");

        again.reset_shared_settings().unwrap();
        let again = Profiles::load(dir.path());
        again.load_shared_settings();
        assert_eq!(values(&again), (None, None));
    }

    #[test]
    fn internet_cutoff_holds_through_a_restart() {
        let dir = TempDir::new().unwrap();
        let profiles = Profiles::load(dir.path());
        profiles.load_shared_settings();
        assert!(!crate::cutoff::on());
        profiles.set_shared_setting("internet_cutoff", "true").unwrap();
        assert!(crate::cutoff::on());

        crate::cutoff::set(false);
        let again = Profiles::load(dir.path());
        again.load_shared_settings();
        assert!(crate::cutoff::on(), "read at startup");
        again.set_shared_setting("internet_cutoff", "false").unwrap();
        assert!(!crate::cutoff::on());
        again.set_shared_setting("internet_cutoff", "true").unwrap();
        again.reset_shared_settings().unwrap();
        assert!(!crate::cutoff::on(), "off again after a factory reset");

        // A file that can't be read isn't taken for one that says "off".
        std::fs::write(dir.path().join(SHARED_FILE), "{ \"internet_cu").unwrap();
        Profiles::load(dir.path()).load_shared_settings();
        assert!(crate::cutoff::on(), "on with a damaged file");
    }
}
