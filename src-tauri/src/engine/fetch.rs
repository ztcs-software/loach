//! A model's big files, fetched over many connections at once. `lemond`
//! downloads over one, and Hugging Face's CDN can hold one to about 2 MB/s
//! whatever the line takes (measured 2026-12-24 on 1 Gb/s: 2 MB/s over one
//! connection, 62 MB/s over 32). So once `lemond` has worked out what a
//! model needs, `providers::lemonade` pauses its job, has this module fetch
//! the files, and starts the job again: `lemond` finds them in place, checks
//! their hashes and finishes the model.
//!
//! Pieces are written to `lemond`'s own `<file>.partial` strictly in order,
//! so at any moment that file is what `lemond` itself would have left: after
//! a pause, a failure or a crash, either side carries on from it.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use futures_util::stream::FuturesOrdered;
use futures_util::StreamExt;
use parking_lot::Mutex;
use reqwest::header::{CONTENT_RANGE, RANGE};
use reqwest::{StatusCode, Url};
use serde::Deserialize;
use tokio::io::AsyncWriteExt;

use super::client::USER_PREFIX;
use super::install::safe_relative;

/// What one request asks for: about a second at 2 MB/s, against ~40 ms for
/// the request itself.
const PIECE: u64 = 2 * 1024 * 1024;
/// Connections a file starts with, and the most it gets.
const FIRST: usize = 4;
const MOST: usize = 32;
/// A piece that took less makes room for one more connection; one that took
/// longer than `SLOW` takes one away. A slow line is full with few, and more
/// would only leave more unwritten when the user pauses.
const QUICK: Duration = Duration::from_secs(4);
const SLOW: Duration = Duration::from_secs(8);
/// Tries a piece gets before the download goes back to `lemond`: half a
/// minute of them, as `lemond` gives its own.
const TRIES: u32 = 6;
/// A file with less than this to go is left to `lemond`.
const WORTH_IT: u64 = 16 * 1024 * 1024;

/// What a pull fetches, from the manifest `lemond` writes before it starts.
#[derive(Debug)]
pub struct Plan {
    pub files: Vec<File>,
}

#[derive(Debug)]
pub struct File {
    pub name: String,
    pub size: u64,
    url: Url,
    /// Where it goes once it's all there.
    path: PathBuf,
}

impl Plan {
    /// Every file's size.
    pub fn total(&self) -> u64 {
        self.files.iter().map(|f| f.size).sum()
    }

    /// What's on disk of them, partial files included.
    pub fn on_disk(&self) -> u64 {
        self.files.iter().map(File::on_disk).sum()
    }

    /// Whether `name` is one of the files [`fetch`] would fetch.
    pub fn wants(&self, name: &str) -> bool {
        self.files.iter().any(|f| f.name == name && f.worth_it())
    }
}

impl File {
    fn partial(&self) -> PathBuf {
        let mut p = self.path.clone().into_os_string();
        p.push(".partial");
        p.into()
    }

    fn on_disk(&self) -> u64 {
        let len = |p: &Path| std::fs::metadata(p).map(|m| m.len()).ok();
        len(&self.path).or_else(|| len(&self.partial())).unwrap_or(0).min(self.size)
    }

    fn worth_it(&self) -> bool {
        !self.path.exists() && self.size - self.on_disk() >= WORTH_IT
    }
}

#[derive(Deserialize)]
struct Manifest {
    model_name: String,
    files: Vec<Entry>,
}

#[derive(Deserialize)]
struct Entry {
    name: String,
    url: String,
    download_path: PathBuf,
    size: u64,
}

/// The plan of `model`'s running pull, by its listed name (without `user.`):
/// the newest manifest in the models folder that names it. `None` when
/// there's none.
pub fn plan(models: &Path, model: &str) -> Result<Option<Plan>> {
    let mut newest = None;
    for repo in std::fs::read_dir(models)?.flatten() {
        let Ok(snapshots) = std::fs::read_dir(repo.path().join("snapshots")) else {
            continue;
        };
        for snapshot in snapshots.flatten() {
            let path = snapshot.path().join(".download_manifest.json");
            let Ok(written) = std::fs::metadata(&path).and_then(|m| m.modified()) else {
                continue;
            };
            // One that doesn't parse may be half-written, or not this pull's.
            let read = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice::<Manifest>(&b).ok());
            let Some(manifest) = read.filter(|m| m.model_name.strip_prefix(USER_PREFIX).unwrap_or(&m.model_name) == model) else {
                continue;
            };
            if newest.as_ref().is_none_or(|(at, _)| written > *at) {
                newest = Some((written, manifest));
            }
        }
    }
    let Some((_, manifest)) = newest else {
        return Ok(None);
    };
    let models = models.canonicalize()?;
    let files = manifest
        .files
        .into_iter()
        .map(|f| {
            let dir = f.download_path.canonicalize()?;
            if !dir.starts_with(&models) {
                bail!("{} goes outside the models folder", f.name);
            }
            let path = dir.join(safe_relative(&f.name)?);
            Ok(File { url: f.url.parse()?, path, name: f.name, size: f.size })
        })
        .collect::<Result<_>>()?;
    Ok(Some(Plan { files }))
}

/// The client the pieces come through. HTTPS only, redirects included.
pub fn client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(concat!("Loach/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        // HTTP/2 would put every piece on one connection.
        .http1_only()
        .no_gzip()
        .no_brotli()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .build()
        .context("couldn't set up the model download client")
}

/// Fetch every file of `plan` that's worth it, telling `progress` the file
/// and how much of it is on disk. Ends early with what `stop` gives when that
/// comes first. On an error what was fetched stays, as `lemond` would leave
/// it.
pub async fn fetch<S>(
    http: &reqwest::Client,
    plan: &Plan,
    mut stop: Pin<&mut impl Future<Output = S>>,
    mut progress: impl FnMut(&File, u64),
) -> Result<Option<S>> {
    for file in plan.files.iter().filter(|f| f.worth_it()) {
        let stopped = fetch_file(http, file, stop.as_mut(), |have| progress(file, have))
            .await
            .with_context(|| format!("couldn't fetch {}", file.name))?;
        if stopped.is_some() {
            return Ok(stopped);
        }
    }
    Ok(None)
}

async fn fetch_file<S>(
    http: &reqwest::Client,
    file: &File,
    mut stop: Pin<&mut impl Future<Output = S>>,
    mut progress: impl FnMut(u64),
) -> Result<Option<S>> {
    let partial = file.partial();
    if let Some(dir) = partial.parent() {
        tokio::fs::create_dir_all(dir).await?;
    }
    let mut out = tokio::fs::OpenOptions::new().create(true).append(true).open(&partial).await?;
    let mut have = out.metadata().await?.len();
    let mut next = have;
    let mut connections = FIRST;
    let source = Source { url: &file.url, link: Mutex::new(None) };
    let mut pieces = FuturesOrdered::new();
    while have < file.size {
        while next < file.size && pieces.len() < connections {
            let to = (next + PIECE).min(file.size);
            pieces.push_back(source.piece(http, next, to));
            next = to;
        }
        let piece = tokio::select! {
            biased;
            s = &mut stop => return Ok(Some(s)),
            p = pieces.next() => p,
        };
        let (bytes, took) = piece.ok_or_else(|| anyhow!("ran out of pieces"))??;
        // Flushed, so nothing is still being written once this returns.
        out.write_all(&bytes).await?;
        out.flush().await?;
        have += bytes.len() as u64;
        connections = resize(connections, took);
        progress(have);
    }
    drop(out);
    tokio::fs::rename(&partial, &file.path).await?;
    Ok(None)
}

/// How many connections to use after a piece that took `took`.
fn resize(connections: usize, took: Duration) -> usize {
    if took < QUICK {
        (connections + 1).min(MOST)
    } else if took > SLOW {
        (connections - 1).max(1)
    } else {
        connections
    }
}

/// The server said no in a way another try won't change.
#[derive(Debug)]
struct Refused(String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Refused {}

/// Where a file comes from: its Hugging Face address, and the CDN link that
/// redirects to, which every piece shares. Hugging Face limits how often it
/// can be asked for one (3,000 times in 5 minutes), and it lasts an hour.
struct Source<'a> {
    url: &'a Url,
    link: Mutex<Option<Url>>,
}

impl Source<'_> {
    /// The bytes `from..to`, and how long they took, failed tries included.
    async fn piece(&self, http: &reqwest::Client, from: u64, to: u64) -> Result<(Vec<u8>, Duration)> {
        let started = Instant::now();
        let mut wait = Duration::from_secs(1);
        for left in (0..TRIES).rev() {
            match self.get(http, from, to).await {
                Ok(bytes) => return Ok((bytes, started.elapsed())),
                Err(e) if left == 0 || e.is::<Refused>() => return Err(e),
                Err(e) => tracing::debug!("piece at {from} failed, {left} tries left: {e:#}"),
            }
            tokio::time::sleep(wait).await;
            wait *= 2;
        }
        unreachable!("the last try returns")
    }

    async fn get(&self, http: &reqwest::Client, from: u64, to: u64) -> Result<Vec<u8>> {
        let link = self.link.lock().clone();
        let resp = http
            .get(link.as_ref().unwrap_or(self.url).clone())
            .header(RANGE, format!("bytes={from}-{}", to - 1))
            .send()
            .await?;
        let status = resp.status();
        let try_again = matches!(status, StatusCode::REQUEST_TIMEOUT | StatusCode::TOO_MANY_REQUESTS);
        if status.is_client_error() && !try_again {
            if link.is_none() {
                bail!(Refused(format!("the server answered HTTP {status}")));
            }
            // Expired: the next try asks Hugging Face for a new one.
            self.link.lock().take_if(|l| Some(&*l) == link.as_ref());
            bail!("the download link answered HTTP {status}");
        }
        if status.is_success() && status != StatusCode::PARTIAL_CONTENT {
            bail!(Refused("the server doesn't send parts of a file".into()));
        }
        if status != StatusCode::PARTIAL_CONTENT {
            bail!("the server answered HTTP {status}");
        }
        let starts = format!("bytes {from}-");
        let sent = resp.headers().get(CONTENT_RANGE).and_then(|v| v.to_str().ok()).unwrap_or_default();
        if !sent.starts_with(&starts) || resp.content_length() != Some(to - from) {
            bail!(Refused(format!("asked for bytes {from}-{}, the server sent {sent:?}", to - 1)));
        }
        if link.is_none() {
            *self.link.lock() = Some(resp.url().clone());
        }
        let bytes = resp.bytes().await?;
        if bytes.len() as u64 != to - from {
            bail!("a piece ended early");
        }
        Ok(bytes.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::AsyncReadExt;

    /// Hugging Face in small: `/file` redirects to `/cdn/<n>`, a new link
    /// each time, which serves ranges of `data`, or HTTP 403 once it has
    /// answered `link_lasts` requests.
    struct Server {
        url: Url,
        lookups: Arc<AtomicUsize>,
    }

    async fn serve(data: Arc<Vec<u8>>, link_lasts: usize, ranges: bool) -> Server {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url: Url = format!("http://{}/file", listener.local_addr().unwrap()).parse().unwrap();
        let lookups = Arc::new(AtomicUsize::new(0));
        let served: Arc<Mutex<std::collections::HashMap<String, usize>>> = Arc::default();
        let asked = lookups.clone();
        tokio::spawn(async move {
            loop {
                let (mut sock, _) = listener.accept().await.unwrap();
                let (data, asked, served) = (data.clone(), asked.clone(), served.clone());
                tokio::spawn(async move {
                    let mut req = Vec::new();
                    while !req.ends_with(b"\r\n\r\n") {
                        let mut byte = [0u8; 1];
                        if sock.read(&mut byte).await.unwrap_or(0) == 0 {
                            return;
                        }
                        req.push(byte[0]);
                    }
                    let req = String::from_utf8(req).unwrap().to_ascii_lowercase();
                    let path = req.split(' ').nth(1).unwrap().to_string();
                    let expired = |link: &str| {
                        let mut served = served.lock();
                        let n = served.entry(link.to_string()).or_default();
                        *n += 1;
                        *n > link_lasts
                    };
                    let (head, body): (String, &[u8]) = if path == "/file" {
                        let n = asked.fetch_add(1, Ordering::SeqCst);
                        (format!("302 Found\r\nLocation: /cdn/{n}"), &[])
                    } else if !ranges {
                        ("200 OK".into(), &data[..])
                    } else if expired(&path) {
                        ("403 Forbidden".into(), &[])
                    } else {
                        let range = req.split("range: bytes=").nth(1).unwrap().lines().next().unwrap();
                        let (from, to) = range.split_once('-').unwrap();
                        let (from, to): (usize, usize) = (from.parse().unwrap(), to.parse().unwrap());
                        (format!("206 Partial Content\r\nContent-Range: bytes {from}-{to}/{}", data.len()), &data[from..=to])
                    };
                    let head = format!("HTTP/1.1 {head}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                    let _ = sock.write_all(head.as_bytes()).await;
                    let _ = sock.write_all(body).await;
                });
            }
        });
        Server { url, lookups }
    }

    /// Bytes that differ everywhere, so a piece out of place shows.
    fn data(len: usize) -> Arc<Vec<u8>> {
        Arc::new((0..len as u64 / 8 + 1).flat_map(|n| n.to_le_bytes()).take(len).collect())
    }

    fn file(url: &Url, dir: &Path, size: usize) -> File {
        File { name: "m.gguf".into(), size: size as u64, url: url.clone(), path: dir.join("m.gguf") }
    }

    const LEN: usize = 21 * 1024 * 1024 + 7;

    #[tokio::test]
    async fn carries_on_from_a_partial_file_and_puts_every_piece_in_its_place() {
        let data = data(LEN);
        let server = serve(data.clone(), usize::MAX, true).await;
        let dir = tempfile::tempdir().unwrap();
        let file = file(&server.url, dir.path(), LEN);
        std::fs::write(file.partial(), &data[..1_000_003]).unwrap();
        let mut seen = Vec::new();
        let stop = std::pin::pin!(std::future::pending::<()>());
        let end = fetch_file(&reqwest::Client::new(), &file, stop, |have| seen.push(have)).await.unwrap();
        assert!(end.is_none());
        assert!(std::fs::read(&file.path).unwrap() == *data, "the file isn't what the server has");
        assert!(!file.partial().exists());
        assert!(seen.is_sorted() && seen.last() == Some(&(LEN as u64)), "{seen:?}");
        // Only the first pieces ask for a link; the rest share it.
        assert!(server.lookups.load(Ordering::SeqCst) <= FIRST);
    }

    #[tokio::test]
    async fn an_expired_link_is_renewed() {
        let data = data(LEN);
        let server = serve(data.clone(), 3, true).await;
        let dir = tempfile::tempdir().unwrap();
        let file = file(&server.url, dir.path(), LEN);
        let stop = std::pin::pin!(std::future::pending::<()>());
        fetch_file(&reqwest::Client::new(), &file, stop, |_| {}).await.unwrap();
        assert!(std::fs::read(&file.path).unwrap() == *data, "the file isn't what the server has");
    }

    /// A pause: what's there is the start of the file, without a gap, for
    /// `lemond` or the next pull to carry on from.
    #[tokio::test]
    async fn a_stop_leaves_the_start_of_the_file() {
        let data = data(LEN);
        let server = serve(data.clone(), usize::MAX, true).await;
        let dir = tempfile::tempdir().unwrap();
        let file = file(&server.url, dir.path(), LEN);
        let pause = tokio::sync::Notify::new();
        let stop = std::pin::pin!(async {
            pause.notified().await;
            "paused"
        });
        let end = fetch_file(&reqwest::Client::new(), &file, stop, |have| {
            if have > 5_000_000 {
                pause.notify_one();
            }
        })
        .await
        .unwrap();
        assert_eq!(end, Some("paused"));
        let left = std::fs::read(file.partial()).unwrap();
        assert!(left.len() > 5_000_000 && left.len() < LEN, "{}", left.len());
        assert!(left == data[..left.len()], "the partial file has a gap");
        assert!(!file.path.exists());
    }

    /// It goes back to `lemond` at once, its partial file as it was.
    #[tokio::test]
    async fn a_server_without_ranges_is_given_up_on() {
        let data = data(LEN);
        let server = serve(data.clone(), usize::MAX, false).await;
        let dir = tempfile::tempdir().unwrap();
        let file = file(&server.url, dir.path(), LEN);
        std::fs::write(file.partial(), &data[..100]).unwrap();
        let stop = std::pin::pin!(std::future::pending::<()>());
        let e = fetch_file(&reqwest::Client::new(), &file, stop, |_| {}).await.unwrap_err();
        assert!(e.is::<Refused>(), "{e:#}");
        assert_eq!(std::fs::read(file.partial()).unwrap(), &data[..100]);
    }

    #[test]
    fn a_fast_line_gets_more_connections_and_a_slow_one_fewer() {
        let secs = Duration::from_secs;
        assert_eq!(resize(4, secs(1)), 5);
        assert_eq!(resize(MOST, secs(1)), MOST);
        assert_eq!(resize(4, secs(6)), 4);
        assert_eq!(resize(4, secs(20)), 3);
        assert_eq!(resize(1, secs(60)), 1);
    }

    #[test]
    fn the_plan_is_the_newest_manifest_of_the_model() {
        let dir = tempfile::tempdir().unwrap();
        let models = dir.path().join("models");
        std::fs::create_dir_all(&models).unwrap();
        assert!(plan(&models, "M").unwrap().is_none());
        let write = |snapshot: &str, model: &str, target: &Path, name: &str| {
            let at = models.join("models--o--r/snapshots").join(snapshot);
            std::fs::create_dir_all(&at).unwrap();
            let target = if target.as_os_str().is_empty() { at.clone() } else { target.to_path_buf() };
            let manifest = serde_json::json!({
                "model_name": model,
                "files": [{ "name": name, "url": "https://huggingface.co/o/r/resolve/c/m.gguf", "download_path": target, "size": WORTH_IT + 10 }],
            });
            std::fs::write(at.join(".download_manifest.json"), manifest.to_string()).unwrap();
            at
        };
        let here = Path::new("");
        write("old", "user.M", here, "old.gguf");
        std::thread::sleep(Duration::from_millis(30));
        let at = write("new", "user.M", here, "Q4/m.gguf");
        std::thread::sleep(Duration::from_millis(30));
        write("other", "user.Other", here, "x.gguf");
        let found = plan(&models, "M").unwrap().unwrap();
        assert!(found.wants("Q4/m.gguf") && !found.wants("old.gguf"));
        assert_eq!((found.total(), found.on_disk()), (WORTH_IT + 10, 0));

        // Its partial file counts, and little enough left isn't worth it.
        std::fs::create_dir_all(at.join("Q4")).unwrap();
        std::fs::write(at.join("Q4/m.gguf.partial"), [0u8; 11]).unwrap();
        assert_eq!(found.on_disk(), 11);
        assert!(!found.wants("Q4/m.gguf"));

        // Nothing goes outside the models folder.
        std::thread::sleep(Duration::from_millis(30));
        write("new", "user.M", dir.path(), "m.gguf");
        assert!(plan(&models, "M").is_err());
        write("new", "user.M", here, "../../m.gguf");
        assert!(plan(&models, "M").is_err());
    }
}
