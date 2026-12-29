//! Getting the engine onto disk: download the pinned archive, check its
//! size and SHA-256 against the manifest compiled into Loach, unpack it
//! (refusing any entry that would land outside the target folder), add the
//! backend digests `lemond` checks its llama.cpp downloads against (D7), and
//! write the `config.json` it starts with.

use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::sync::Notify;

use super::manifest::{Asset, Manifest, Target};
use super::Dirs;

/// The user stopped the install. Carried inside `anyhow::Error`, so callers
/// tell it from a failure with [`is_cancelled`].
#[derive(Debug)]
pub struct Cancelled;

impl std::fmt::Display for Cancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("cancelled")
    }
}

impl std::error::Error for Cancelled {}

pub fn is_cancelled(e: &anyhow::Error) -> bool {
    e.is::<Cancelled>()
}

/// The download URL's redirect may only go to GitHub's own hosts. The hash
/// is what makes the file trustworthy; this keeps the request where the
/// manifest says it goes.
const GITHUB_HOSTS: [&str; 4] = [
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
];

/// The client the engine archive downloads with. Unlike `AppState`'s, it
/// follows redirects: GitHub answers a release download with one, to its
/// asset storage, and only HTTPS hops to those hosts are followed.
pub fn download_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(concat!("Loach/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            let allowed = attempt.url().scheme() == "https"
                && attempt.url().host_str().is_some_and(|h| GITHUB_HOSTS.contains(&h));
            if attempt.previous().len() >= 5 {
                attempt.error("too many redirects")
            } else if allowed {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        // One file a time: nothing to keep a connection open for.
        .pool_max_idle_per_host(0)
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(60))
        .build()
        .context("couldn't set up the download client")
}

/// Lowercase hex of a digest.
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// At most one progress report per `every`, so a fast download doesn't
/// flood the admin channel (a model pull reports ~140,000 times per GB).
pub struct Throttle {
    every: Duration,
    last: Option<Instant>,
}

impl Throttle {
    pub fn new(every: Duration) -> Self {
        Self { every, last: None }
    }

    /// Whether a report may go out at `now`; the first always may.
    pub fn ready(&mut self, now: Instant) -> bool {
        match self.last {
            Some(last) if now.duration_since(last) < self.every => false,
            _ => {
                self.last = Some(now);
                true
            }
        }
    }
}

/// Download `asset` from `url` into `dir`, checking its size and SHA-256 as
/// it arrives, and return the path of the finished file. A file already
/// there that matches is reused (a retry after a failed unpack, or CI's
/// cache). The partial file is removed on any failure, a Stop included.
pub async fn download(
    http: &reqwest::Client,
    url: &str,
    asset: &Asset,
    dir: &Path,
    cancel: &Notify,
    mut progress: impl FnMut(u64, u64),
) -> Result<PathBuf> {
    let done = dir.join(&asset.name);
    if verify_file(&done, asset).is_ok() {
        progress(asset.size, asset.size);
        return Ok(done);
    }
    tokio::fs::create_dir_all(dir)
        .await
        .with_context(|| format!("couldn't create {}", dir.display()))?;
    let part = dir.join(format!("{}.part", asset.name));
    let result = tokio::select! {
        biased;
        _ = cancel.notified() => Err(anyhow!(Cancelled)),
        r = fetch_into(http, url, asset, &part, &mut progress) => r,
    };
    if let Err(e) = result {
        let _ = tokio::fs::remove_file(&part).await;
        return Err(e);
    }
    tokio::fs::rename(&part, &done)
        .await
        .with_context(|| format!("couldn't move the download into place at {}", done.display()))?;
    Ok(done)
}

async fn fetch_into(
    http: &reqwest::Client,
    url: &str,
    asset: &Asset,
    part: &Path,
    progress: &mut impl FnMut(u64, u64),
) -> Result<()> {
    let resp = http
        .get(url)
        .send()
        .await
        .with_context(|| format!("couldn't reach {url}"))?;
    let status = resp.status();
    if !status.is_success() {
        bail!("download of {} failed: HTTP {status}", asset.name);
    }
    if let Some(len) = resp.content_length() {
        if len != asset.size {
            bail!("{} is {len} bytes on the server, but Loach expects {}", asset.name, asset.size);
        }
    }
    let mut file = tokio::fs::File::create(part)
        .await
        .with_context(|| format!("couldn't create {}", part.display()))?;
    let mut hasher = Sha256::new();
    let mut got: u64 = 0;
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.with_context(|| format!("download of {} was interrupted", asset.name))?;
        got += chunk.len() as u64;
        if got > asset.size {
            bail!("{} is larger than the {} bytes Loach expects", asset.name, asset.size);
        }
        hasher.update(&chunk);
        file.write_all(&chunk).await.context("couldn't write the download")?;
        progress(got, asset.size);
    }
    file.flush().await.context("couldn't write the download")?;
    drop(file);
    if got != asset.size {
        bail!("{} ended after {got} of {} bytes", asset.name, asset.size);
    }
    check_digest(&asset.name, &hex(&hasher.finalize()), &asset.sha256)
}

fn check_digest(name: &str, actual: &str, expected: &str) -> Result<()> {
    if actual != expected {
        bail!("{name} failed its integrity check (SHA-256 {actual}, expected {expected}); nothing was installed");
    }
    Ok(())
}

/// Size and SHA-256 of a file on disk against the manifest. Run on the
/// archive right before it's unpacked, whatever put it there.
pub fn verify_file(path: &Path, asset: &Asset) -> Result<()> {
    let mut file = std::fs::File::open(path).with_context(|| format!("couldn't open {}", path.display()))?;
    let len = file.metadata()?.len();
    if len != asset.size {
        bail!("{} is {len} bytes, but Loach expects {}", asset.name, asset.size);
    }
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    check_digest(&asset.name, &hex(&hasher.finalize()), &asset.sha256)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ArchiveKind {
    Zip,
    TarGz,
}

impl ArchiveKind {
    pub fn of(name: &str) -> Option<Self> {
        if name.ends_with(".zip") {
            Some(Self::Zip)
        } else if name.ends_with(".tar.gz") {
            Some(Self::TarGz)
        } else {
            None
        }
    }
}

/// An archive entry's name as a path inside the target folder, or an error
/// for one that could land anywhere else (zip-slip): absolute paths, drive
/// letters and other prefixes, `..`, and `:` (a Windows drive or alternate
/// data stream). Both `/` and `\` separate, whatever the host: a zip made on
/// Unix may carry `..\..\x`, which Windows would walk.
pub fn safe_relative(name: &str) -> Result<PathBuf> {
    if name.starts_with(['/', '\\']) || name.contains('\0') {
        bail!("archive entry {name:?} isn't a relative path");
    }
    let mut out = PathBuf::new();
    for part in name.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => bail!("archive entry {name:?} points outside its folder"),
            p if p.contains(':') => bail!("archive entry {name:?} isn't a plain relative path"),
            p => out.push(p),
        }
    }
    // Belt and braces: what's left must be nothing but normal components.
    if out.as_os_str().is_empty() || !out.components().all(|c| matches!(c, Component::Normal(_))) {
        bail!("archive entry {name:?} isn't a plain relative path");
    }
    Ok(out)
}

/// Unpack `archive` into `dest`, which must not exist yet. Links are
/// refused (the engine archives hold none), as is any entry
/// [`safe_relative`] refuses; on an error, `dest` may hold part of the
/// archive and is the caller's to remove.
pub fn extract(archive: &Path, kind: ArchiveKind, dest: &Path) -> Result<()> {
    std::fs::create_dir(dest).with_context(|| format!("couldn't create {}", dest.display()))?;
    let file = std::fs::File::open(archive).with_context(|| format!("couldn't open {}", archive.display()))?;
    match kind {
        ArchiveKind::Zip => extract_zip(file, dest),
        ArchiveKind::TarGz => extract_tar_gz(file, dest),
    }
}

fn extract_zip(file: std::fs::File, dest: &Path) -> Result<()> {
    let mut zip = zip::ZipArchive::new(std::io::BufReader::new(file)).context("the engine archive isn't a valid zip")?;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).context("couldn't read the engine archive")?;
        let name = entry.name().context("an engine archive entry has an unreadable name")?.into_owned();
        let rel = safe_relative(&name)?;
        // zip's own check, as a second opinion.
        if entry.enclosed_name().is_none() {
            bail!("archive entry {name:?} points outside its folder");
        }
        if entry.is_symlink() {
            bail!("archive entry {name:?} is a link; the engine archive should hold none");
        }
        let path = dest.join(&rel);
        if entry.is_dir() {
            std::fs::create_dir_all(&path)?;
            continue;
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut out = std::fs::File::create(&path).with_context(|| format!("couldn't create {}", path.display()))?;
        std::io::copy(&mut entry, &mut out).with_context(|| format!("couldn't unpack {}", rel.display()))?;
        #[cfg(unix)]
        if let Some(mode) = entry.unix_mode() {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode & 0o755))?;
        }
    }
    Ok(())
}

fn extract_tar_gz(file: std::fs::File, dest: &Path) -> Result<()> {
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(std::io::BufReader::new(file)));
    for entry in tar.entries().context("the engine archive isn't a valid .tar.gz")? {
        let mut entry = entry.context("couldn't read the engine archive")?;
        let name = String::from_utf8_lossy(&entry.path_bytes()).into_owned();
        let rel = safe_relative(&name)?;
        let path = dest.join(&rel);
        match entry.header().entry_type() {
            tar::EntryType::Directory => std::fs::create_dir_all(&path)?,
            tar::EntryType::Regular | tar::EntryType::Continuous => {
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                // `unpack` to an exact path writes that file and its mode,
                // and never follows the entry's own name.
                entry.unpack(&path).with_context(|| format!("couldn't unpack {}", rel.display()))?;
            }
            // pax / GNU long-name headers are folded into the next entry by
            // the reader; anything else (links, devices, FIFOs) has no place
            // in the engine archive.
            tar::EntryType::XGlobalHeader | tar::EntryType::XHeader => {}
            other => bail!("archive entry {name:?} is a {other:?}; the engine archive should hold only files"),
        }
    }
    Ok(())
}

/// The folder an archive's files really start in: the one top-level folder
/// when that is all it holds (`lemonade-embeddable-<version>-<os>/…`), else
/// the folder itself.
fn content_root(dir: &Path) -> Result<PathBuf> {
    let entries: Vec<_> = std::fs::read_dir(dir)?.collect::<std::io::Result<_>>()?;
    match entries.as_slice() {
        [only] if only.file_type()?.is_dir() => Ok(only.path()),
        _ => Ok(dir.to_path_buf()),
    }
}

/// The `lemond` executable in an unpacked engine folder.
pub fn lemond_path(version_dir: &Path) -> PathBuf {
    version_dir.join(if cfg!(windows) { "lemond.exe" } else { "lemond" })
}

/// Unpack a downloaded engine archive into `engine/lemonade-<version>/`:
/// check it against the manifest first (whatever put it on disk), unpack it
/// into a staging folder, pin the backend digests, then move it into place.
pub fn unpack_engine(archive: &Path, manifest: &Manifest, target: &Target, dirs: &Dirs) -> Result<PathBuf> {
    verify_file(archive, &target.engine)?;
    let kind = ArchiveKind::of(&target.engine.name)
        .ok_or_else(|| anyhow!("{} isn't a .zip or .tar.gz", target.engine.name))?;
    let version = &manifest.lemonade.version;
    let staging = dirs.engine().join(format!(".staging-{version}"));
    let final_dir = dirs.version_dir(version);
    remove_dir_if_present(&staging)?;
    std::fs::create_dir_all(dirs.engine())?;
    let result = (|| {
        extract(archive, kind, &staging)?;
        let root = content_root(&staging)?;
        if !lemond_path(&root).is_file() {
            bail!("the engine archive holds no {}", lemond_path(Path::new("")).display());
        }
        pin_backend_digests(&root.join("resources").join("backend_versions.json"), manifest, target)?;
        remove_dir_if_present(&final_dir)?;
        std::fs::rename(&root, &final_dir).with_context(|| format!("couldn't move the engine into {}", final_dir.display()))?;
        Ok(final_dir.clone())
    })();
    let _ = remove_dir_if_present(&staging);
    result
}

pub fn remove_file_if_present(file: &Path) -> Result<()> {
    match std::fs::remove_file(file) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e).with_context(|| format!("couldn't remove {}", file.display())),
        _ => Ok(()),
    }
}

pub fn remove_dir_if_present(dir: &Path) -> Result<()> {
    match std::fs::remove_dir_all(dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e).with_context(|| format!("couldn't remove {}", dir.display())),
    }
}

/// Add `checksums.github.<repo>.<tag>.<asset> = "sha256:<hex>"` for every
/// backend archive in the manifest to the engine's `backend_versions.json`.
/// `lemond` verifies a GitHub download only when it finds its digest there,
/// and refuses one that doesn't match (D7). The engine's own llama.cpp pins
/// must be the builds the manifest's digests are for, or none would apply.
pub fn pin_backend_digests(path: &Path, manifest: &Manifest, target: &Target) -> Result<()> {
    let text = std::fs::read_to_string(path).with_context(|| format!("couldn't read {}", path.display()))?;
    let mut doc: Value = serde_json::from_str(&text).context("the engine's backend_versions.json isn't valid JSON")?;
    for (backend, build) in &manifest.llamacpp {
        let pinned = doc.pointer(&format!("/llamacpp/{backend}")).and_then(Value::as_str);
        if pinned != Some(build.as_str()) {
            bail!("the engine pins llama.cpp {backend} to {pinned:?}, but Loach's manifest has digests for {build}");
        }
    }
    for b in &target.backends {
        let slot = ["checksums", "github", &b.repo, &b.tag]
            .iter()
            .try_fold(&mut doc, |node, key| {
                let obj = node.as_object_mut().ok_or_else(|| anyhow!("backend_versions.json: `{key}`'s parent isn't an object"))?;
                Ok::<_, anyhow::Error>(obj.entry(key.to_string()).or_insert_with(|| json!({})))
            })?;
        slot.as_object_mut()
            .ok_or_else(|| anyhow!("backend_versions.json: checksums for {}@{} aren't an object", b.repo, b.tag))?
            .insert(b.name.clone(), json!(format!("sha256:{}", b.sha256)));
    }
    write_atomic(path, serde_json::to_string_pretty(&doc)?.as_bytes())
}

/// Replace `path`'s contents in one step, through a temporary file beside it.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes).with_context(|| format!("couldn't write {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("couldn't write {}", path.display()))
}

/// `lemond`'s `config.json`, written in full before every start so nothing
/// a run changed at runtime (`offline` around a download, say) outlives it.
///
/// Privacy and isolation: no UDP beacon, no telemetry, no model update
/// checks, nothing contacting GitHub unless a download the user started
/// needs it (`offline`, switched off around one with `/internal/set`), no
/// system llama.cpp, models in Loach's own folder, and `llama-server`'s
/// unauthenticated port closed to web pages (`--cors-origins localhost`,
/// Phase 0). `disable_model_filtering`, or it neither lists nor downloads a
/// model over 80% of the computer's memory: Loach doesn't judge which will do.
/// `inhibit_suspend` keeps its default: it holds off suspend only
/// while a reply is generating, and only on Linux.
pub fn config(models_dir: &Path, backend: Option<&str>) -> Value {
    json!({
        "config_version": 2,
        "broadcast": false,
        "telemetry": { "enabled": false },
        "auto_check_model_updates": false,
        "auto_update_models": false,
        "offline": true,
        "models_dir": models_dir.to_string_lossy(),
        "max_loaded_models": 1,
        "disable_model_filtering": true,
        "llamacpp": {
            "prefer_system": false,
            "args": "--cors-origins localhost",
            "backend": backend.unwrap_or("auto"),
        },
    })
}

pub fn write_config(dirs: &Dirs, backend: Option<&str>) -> Result<()> {
    std::fs::create_dir_all(dirs.config())?;
    std::fs::create_dir_all(dirs.cache())?;
    std::fs::create_dir_all(dirs.models())?;
    std::fs::create_dir_all(dirs.logs())?;
    let body = serde_json::to_string_pretty(&config(&dirs.models(), backend))?;
    write_atomic(&dirs.config().join("config.json"), body.as_bytes())
}

/// The llama.cpp build on disk for `backend` (`b12973`), as `lemond` notes it
/// beside the files it unpacked; `None` where it left no note.
pub fn llamacpp_build(dirs: &Dirs, backend: &str) -> Option<String> {
    let note = dirs.cache().join("bin").join("llamacpp").join(backend).join("version.txt");
    Some(std::fs::read_to_string(note).ok()?.trim().to_string())
}

/// `engine/current.json`: which unpacked version runs, and the llama.cpp
/// backend installed for it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Current {
    pub version: String,
    #[serde(default)]
    pub backend: Option<String>,
    pub installed_at: i64,
}

impl Current {
    /// The install on disk, if `current.json` names a version whose `lemond`
    /// is there.
    pub fn read(dirs: &Dirs) -> Option<Self> {
        let text = std::fs::read_to_string(dirs.current_file()).ok()?;
        let current: Self = serde_json::from_str(&text).ok()?;
        lemond_path(&dirs.version_dir(&current.version)).is_file().then_some(current)
    }

    pub fn write(&self, dirs: &Dirs) -> Result<()> {
        std::fs::create_dir_all(dirs.engine())?;
        write_atomic(&dirs.current_file(), serde_json::to_string_pretty(self)?.as_bytes())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn asset_for(bytes: &[u8]) -> Asset {
        Asset { name: "engine.zip".into(), size: bytes.len() as u64, sha256: hex(&Sha256::digest(bytes)) }
    }

    /// What tells a build `lemond` kept from the one Loach asked it for.
    #[test]
    fn the_llamacpp_build_on_disk_is_the_one_lemond_noted() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = Dirs::new(dir.path().to_path_buf());
        assert_eq!(llamacpp_build(&dirs, "cuda"), None);
        let build = dirs.cache().join("bin/llamacpp/cuda");
        std::fs::create_dir_all(&build).unwrap();
        std::fs::write(build.join("version.txt"), "b12000\n").unwrap();
        assert_eq!(llamacpp_build(&dirs, "cuda").as_deref(), Some("b12000"));
        assert_eq!(llamacpp_build(&dirs, "vulkan"), None);
    }

    #[test]
    fn verify_file_accepts_the_pinned_bytes_and_refuses_anything_else() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("engine.zip");
        std::fs::write(&path, b"the engine").unwrap();
        let good = asset_for(b"the engine");
        verify_file(&path, &good).unwrap();

        // Same size, different bytes: the hash catches it.
        let mismatch = Asset { sha256: hex(&Sha256::digest(b"THE ENGINE")), ..good.clone() };
        let e = verify_file(&path, &mismatch).unwrap_err().to_string();
        assert!(e.contains("integrity check"), "{e}");

        let wrong_size = Asset { size: 11, ..good };
        assert!(verify_file(&path, &wrong_size).unwrap_err().to_string().contains("bytes"));
    }

    /// A download whose bytes don't hash to the pin leaves nothing behind:
    /// no finished file, no partial one.
    #[tokio::test]
    async fn a_download_with_the_wrong_hash_is_refused_and_removed() {
        use tokio::io::AsyncReadExt;
        let body = b"not the engine you pinned".to_vec();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let served = body.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut req = [0u8; 1024];
                let _ = sock.read(&mut req).await;
                let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", served.len());
                let _ = sock.write_all(head.as_bytes()).await;
                let _ = sock.write_all(&served).await;
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let pinned = Asset { name: "engine.zip".into(), size: body.len() as u64, sha256: "0".repeat(64) };
        let http = reqwest::Client::new();
        let url = format!("http://127.0.0.1:{port}/engine.zip");
        let mut seen = 0;
        let e = download(&http, &url, &pinned, dir.path(), &Notify::new(), |got, _| seen = got).await.unwrap_err();
        assert!(e.to_string().contains("integrity check"), "{e}");
        assert_eq!(seen, body.len() as u64);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0, "a file was left behind");

        // The right pin takes the same bytes.
        let right = asset_for(&body);
        let right = Asset { name: "engine.zip".into(), ..right };
        let path = download(&http, &url, &right, dir.path(), &Notify::new(), |_, _| {}).await.unwrap();
        assert_eq!(std::fs::read(path).unwrap(), body);
    }

    #[tokio::test]
    async fn a_stopped_download_leaves_no_partial_file() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        // Headers, then silence: the download waits until it's stopped.
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req = [0u8; 1024];
            let _ = sock.read(&mut req).await;
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nabc").await.unwrap();
            tokio::time::sleep(Duration::from_secs(30)).await;
        });
        let dir = tempfile::tempdir().unwrap();
        let pinned = Asset { name: "engine.zip".into(), size: 100, sha256: "0".repeat(64) };
        let cancel = std::sync::Arc::new(Notify::new());
        let stopper = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            stopper.notify_one();
        });
        let url = format!("http://127.0.0.1:{port}/engine.zip");
        let e = download(&reqwest::Client::new(), &url, &pinned, dir.path(), &cancel, |_, _| {}).await.unwrap_err();
        assert!(is_cancelled(&e), "{e:#}");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn safe_relative_keeps_plain_paths_and_refuses_escapes() {
        assert_eq!(safe_relative("a/b/c.txt").unwrap(), Path::new("a").join("b").join("c.txt"));
        assert_eq!(safe_relative("./a//b/").unwrap(), Path::new("a").join("b"));
        for bad in [
            "../evil", "a/../../evil", "a\\..\\..\\evil", "/etc/passwd", "\\windows\\x",
            "C:/x", "C:x", "a/b:stream", "..", ".", "", "a/\0b",
        ] {
            assert!(safe_relative(bad).is_err(), "{bad:?} was accepted");
        }
    }

    fn zip_with(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut out);
            let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            for (name, body) in entries {
                w.start_file(*name, opts).unwrap();
                w.write_all(body).unwrap();
            }
            w.finish().unwrap();
        }
        out.into_inner()
    }

    #[test]
    fn a_zip_unpacks_and_a_zip_slip_entry_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let good = dir.path().join("good.zip");
        std::fs::write(&good, zip_with(&[("top/lemond.exe", b"exe"), ("top/resources/a.json", b"{}")])).unwrap();
        let dest = dir.path().join("out");
        extract(&good, ArchiveKind::Zip, &dest).unwrap();
        assert_eq!(std::fs::read(dest.join("top").join("lemond.exe")).unwrap(), b"exe");
        assert_eq!(content_root(&dest).unwrap(), dest.join("top"));

        for name in ["../evil.txt", "top/../../evil.txt", "..\\evil.txt", "/abs.txt"] {
            let bad = dir.path().join("bad.zip");
            std::fs::write(&bad, zip_with(&[("top/ok.txt", b"ok"), (name, b"pwned")])).unwrap();
            let dest = dir.path().join("bad-out");
            let _ = std::fs::remove_dir_all(&dest);
            let e = extract(&bad, ArchiveKind::Zip, &dest).unwrap_err().to_string();
            assert!(e.contains("outside") || e.contains("relative"), "{name}: {e}");
            assert!(!dir.path().join("evil.txt").exists(), "{name} escaped");
            assert!(!dir.path().parent().unwrap().join("evil.txt").exists(), "{name} escaped");
        }
    }

    /// A tar entry whose stored name is written straight into the header,
    /// past the `tar` crate's own `..` check, as a hostile archive would be.
    fn tar_gz_with(entries: &[(&str, tar::EntryType, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        for (name, kind, body) in entries {
            let mut header = tar::Header::new_gnu();
            {
                let gnu = header.as_gnu_mut().unwrap();
                gnu.name[..name.len()].copy_from_slice(name.as_bytes());
            }
            header.set_entry_type(*kind);
            header.set_size(body.len() as u64);
            header.set_mode(0o755);
            if *kind == tar::EntryType::Symlink {
                header.set_link_name("/etc/passwd").unwrap();
            }
            header.set_cksum();
            builder.append(&header, *body).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    #[test]
    fn a_tar_gz_unpacks_and_escapes_or_links_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let good = dir.path().join("good.tar.gz");
        std::fs::write(
            &good,
            tar_gz_with(&[("top/", tar::EntryType::Directory, b""), ("top/lemond", tar::EntryType::Regular, b"elf")]),
        )
        .unwrap();
        let dest = dir.path().join("out");
        extract(&good, ArchiveKind::TarGz, &dest).unwrap();
        assert_eq!(std::fs::read(dest.join("top").join("lemond")).unwrap(), b"elf");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dest.join("top").join("lemond")).unwrap().permissions().mode();
            assert_eq!(mode & 0o111, 0o111, "lemond lost its exec bit");
        }

        let cases: [(&str, tar::EntryType); 3] = [
            ("../evil", tar::EntryType::Regular),
            ("top/../../evil", tar::EntryType::Regular),
            ("top/link", tar::EntryType::Symlink),
        ];
        for (name, kind) in cases {
            let bad = dir.path().join("bad.tar.gz");
            std::fs::write(&bad, tar_gz_with(&[("top/ok", tar::EntryType::Regular, b"ok"), (name, kind, b"pwned")])).unwrap();
            let dest = dir.path().join("bad-out");
            let _ = std::fs::remove_dir_all(&dest);
            assert!(extract(&bad, ArchiveKind::TarGz, &dest).is_err(), "{name} was unpacked");
            assert!(!dir.path().join("evil").exists(), "{name} escaped");
        }
    }

    fn test_manifest() -> Manifest {
        let v = json!({
            "lemonade": { "repo": "lemonade-sdk/lemonade", "tag": "v2026.1.2", "version": "2026.1.2" },
            "llamacpp": { "cpu": "b100", "vulkan": "b100" },
            "targets": {
                "windows-x64": {
                    "engine": { "name": "lemonade-embeddable-2026.1.2-windows-x64.zip", "size": 10, "sha256": "a".repeat(64) },
                    "backends": [
                        { "backend": "cpu", "repo": "ggml-org/llama.cpp", "tag": "b100", "name": "llama-b100-bin-win-cpu-x64.zip", "size": 5, "sha256": "1".repeat(64) },
                        { "backend": "vulkan", "repo": "ggml-org/llama.cpp", "tag": "b100", "name": "llama-b100-bin-win-vulkan-x64.zip", "size": 6, "sha256": "2".repeat(64) }
                    ]
                }
            }
        });
        super::super::manifest::parse(&v.to_string()).unwrap()
    }

    #[test]
    fn backend_digests_are_added_beside_lemonades_own() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("backend_versions.json");
        std::fs::write(
            &path,
            json!({
                "checksums": { "comment": "keep", "github": { "pwilkin/x": { "v1": { "x.zip": "sha256:abc" } } } },
                "llamacpp": { "cpu": "b100", "vulkan": "b100", "cuda": "b100" }
            })
            .to_string(),
        )
        .unwrap();
        let m = test_manifest();
        pin_backend_digests(&path, &m, m.target("windows-x64").unwrap()).unwrap();
        let doc: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let ggml = &doc["checksums"]["github"]["ggml-org/llama.cpp"]["b100"];
        assert_eq!(ggml["llama-b100-bin-win-cpu-x64.zip"], format!("sha256:{}", "1".repeat(64)));
        assert_eq!(ggml["llama-b100-bin-win-vulkan-x64.zip"], format!("sha256:{}", "2".repeat(64)));
        // What was there stays.
        assert_eq!(doc["checksums"]["comment"], "keep");
        assert_eq!(doc["checksums"]["github"]["pwilkin/x"]["v1"]["x.zip"], "sha256:abc");
    }

    #[test]
    fn digests_for_another_llamacpp_build_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("backend_versions.json");
        std::fs::write(&path, json!({ "llamacpp": { "cpu": "b101", "vulkan": "b100" } }).to_string()).unwrap();
        let m = test_manifest();
        let e = pin_backend_digests(&path, &m, m.target("windows-x64").unwrap()).unwrap_err();
        assert!(e.to_string().contains("b101"), "{e}");
    }

    #[test]
    fn the_config_keeps_the_engine_private_and_offline() {
        let c = config(Path::new("/data/models"), None);
        assert_eq!(c["broadcast"], false);
        assert_eq!(c["telemetry"]["enabled"], false);
        assert_eq!(c["auto_check_model_updates"], false);
        assert_eq!(c["offline"], true);
        assert_eq!(c["disable_model_filtering"], true);
        assert_eq!(c["llamacpp"]["prefer_system"], false);
        assert_eq!(c["llamacpp"]["args"], "--cors-origins localhost");
        assert_eq!(c["llamacpp"]["backend"], "auto");
        assert_eq!(config(Path::new("/m"), Some("cuda"))["llamacpp"]["backend"], "cuda");
    }

    #[test]
    fn the_throttle_lets_one_report_through_per_interval() {
        let mut t = Throttle::new(Duration::from_millis(250));
        let start = Instant::now();
        assert!(t.ready(start));
        assert!(!t.ready(start + Duration::from_millis(100)));
        assert!(t.ready(start + Duration::from_millis(260)));
        assert!(!t.ready(start + Duration::from_millis(300)));
    }

    #[test]
    fn current_json_counts_only_an_install_whose_lemond_is_there() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = Dirs::new(dir.path().to_path_buf());
        let current = Current { version: "2026.1.2".into(), backend: Some("cpu".into()), installed_at: 1 };
        current.write(&dirs).unwrap();
        assert_eq!(Current::read(&dirs), None, "no lemond yet");
        std::fs::create_dir_all(dirs.version_dir("2026.1.2")).unwrap();
        std::fs::write(lemond_path(&dirs.version_dir("2026.1.2")), b"").unwrap();
        assert_eq!(Current::read(&dirs), Some(current));
    }
}
