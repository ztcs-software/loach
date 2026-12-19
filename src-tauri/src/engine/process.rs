//! Running `lemond`: a fresh loopback port and fresh keys each launch, the
//! process adopted into a Windows job / Unix process group so every
//! `llama-server` it starts goes with it, a health wait, the restart policy
//! for crashes, and the Linux gate (D9).

use std::collections::VecDeque;
use std::ffi::OsString;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use parking_lot::Mutex;
use tokio::io::AsyncReadExt;
use tokio::sync::watch;

use super::client::{Client, Health};
use super::Dirs;
use crate::mcp::stdio::ProcessTree;

/// Lemonade's and Ollama's default ports: a user's own install may hold
/// either, and a client that finds Loach's engine there would be talking to
/// a server whose keys it doesn't have.
const RESERVED_PORTS: [u16; 2] = [13305, 11434];

/// This launch's keys: `LEMONADE_API_KEY` for `/v1/*`, the admin key for
/// `/internal/*`. Made fresh for every launch and held only in memory.
#[derive(Clone)]
pub struct Keys {
    pub api: String,
    pub admin: String,
}

impl Keys {
    pub fn generate() -> Self {
        // Two v4 UUIDs per key: 244 random bits from the OS generator.
        let key = || format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
        Self { api: key(), admin: key() }
    }
}

pub fn acceptable_port(port: u16) -> bool {
    port != 0 && !RESERVED_PORTS.contains(&port)
}

/// A free loopback port, asked of the OS, never one of [`RESERVED_PORTS`].
/// Another process could take it between here and `lemond` binding it; the
/// health wait then fails and the launch is retried like a crash.
pub fn free_port() -> Result<u16> {
    for _ in 0..16 {
        let port = std::net::TcpListener::bind(("127.0.0.1", 0))
            .and_then(|l| l.local_addr())
            .context("couldn't find a free port for the engine")?
            .port();
        if acceptable_port(port) {
            return Ok(port);
        }
    }
    bail!("couldn't find a free port for the engine")
}

/// `lemond`'s command line. Both positional folders always: left out, they
/// default to the user's own `~/.cache/lemonade` and `~/.config/lemonade`,
/// shared with a Lemonade they installed themselves (Phase 0).
pub fn args(dirs: &Dirs, port: u16) -> Vec<OsString> {
    let mut a: Vec<OsString> = vec![dirs.cache().into(), dirs.config().into()];
    for s in ["--port", &port.to_string(), "--host", "127.0.0.1", "--no-broadcast", "--log-file"] {
        a.push(s.into());
    }
    a.push(dirs.logs().join("lemond.log").into());
    for s in ["--log-max-size-mb", "5", "--log-max-files", "2"] {
        a.push(s.into());
    }
    a
}

/// The last few KiB `lemond` wrote to stdout and stderr: why it failed to
/// start, or its last words before a crash. Its log file has the rest.
#[derive(Clone, Default)]
pub struct OutputTail(Arc<Mutex<VecDeque<u8>>>);

impl OutputTail {
    const CAP: usize = 8 * 1024;

    fn push(&self, bytes: &[u8]) {
        let mut tail = self.0.lock();
        tail.extend(bytes);
        let excess = tail.len().saturating_sub(Self::CAP);
        tail.drain(..excess);
    }

    pub fn text(&self) -> String {
        let tail = self.0.lock();
        let (a, b) = tail.as_slices();
        String::from_utf8_lossy(&[a, b].concat()).trim().to_string()
    }
}

/// A started `lemond`: the child, the job / process group that holds what it
/// starts, and its output.
pub struct Spawned {
    pub child: tokio::process::Child,
    pub tree: ProcessTree,
    pub output: OutputTail,
}

pub fn spawn(dirs: &Dirs, lemond: &Path, port: u16, keys: &Keys) -> Result<Spawned> {
    let mut cmd = tokio::process::Command::new(lemond);
    cmd.args(args(dirs, port))
        .current_dir(dirs.engine())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // Lemonade reads `LEMONADE_*` from the environment (defaults, backend
    // source, allowed origins, keys): one set for the user's own Lemonade
    // must not reach Loach's.
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().to_ascii_uppercase().starts_with("LEMONADE_") {
            cmd.env_remove(name);
        }
    }
    cmd.env("LEMONADE_API_KEY", &keys.api).env("LEMONADE_ADMIN_API_KEY", &keys.admin);
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW: a console child of a GUI app otherwise opens a
        // terminal window.
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(unix)]
    {
        // Its own process group, which `ProcessTree` stops as one.
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().with_context(|| format!("couldn't start {}", lemond.display()))?;
    // Adopted at once: `llama-server` starts only when a model loads.
    let tree = ProcessTree::adopt(&child);
    let output = OutputTail::default();
    if let Some(out) = child.stdout.take() {
        tokio::spawn(drain(out, output.clone()));
    }
    if let Some(err) = child.stderr.take() {
        tokio::spawn(drain(err, output.clone()));
    }
    Ok(Spawned { child, tree, output })
}

/// Keep reading a pipe so `lemond` never blocks on a full one.
async fn drain(mut pipe: impl tokio::io::AsyncRead + Unpin, tail: OutputTail) {
    let mut buf = [0u8; 4096];
    while let Ok(n) = pipe.read(&mut buf).await {
        if n == 0 {
            break;
        }
        tail.push(&buf[..n]);
    }
}

/// Poll `/v1/health` until it answers, the process exits, or `timeout`.
pub async fn wait_healthy(
    client: &Client,
    exited: &mut watch::Receiver<bool>,
    output: &OutputTail,
    timeout: Duration,
) -> Result<Health> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if *exited.borrow() {
            bail!("{}", explain_start_failure(&output.text()));
        }
        if let Ok(health) = client.health().await {
            return Ok(health);
        }
        if tokio::time::Instant::now() >= deadline {
            bail!("the engine didn't answer within {} s", timeout.as_secs());
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(250)) => {}
            _ = exited.changed() => {}
        }
    }
}

/// Restart with backoff after a crash: three attempts, 1 s, 3 s and 9 s
/// apart, then give up (the engine shows `Failed`). A run that stayed up for
/// a minute starts the count again.
#[derive(Debug, Default)]
pub struct RestartPolicy {
    attempts: usize,
    healthy_since: Option<Instant>,
}

impl RestartPolicy {
    const BACKOFF: [Duration; 3] = [Duration::from_secs(1), Duration::from_secs(3), Duration::from_secs(9)];
    const STABLE_AFTER: Duration = Duration::from_secs(60);

    pub fn reset(&mut self) {
        *self = Self::default();
    }

    pub fn healthy(&mut self, now: Instant) {
        self.healthy_since = Some(now);
    }

    /// How long to wait before the next attempt, or `None` to give up.
    pub fn on_crash(&mut self, now: Instant) -> Option<Duration> {
        if let Some(since) = self.healthy_since.take() {
            if now.duration_since(since) >= Self::STABLE_AFTER {
                self.attempts = 0;
            }
        }
        let delay = Self::BACKOFF.get(self.attempts).copied()?;
        self.attempts += 1;
        Some(delay)
    }
}

/// The oldest glibc `lemond` runs on: its Linux build references
/// GLIBC_2.38 (Phase 0, S2).
pub const GLIBC_FLOOR: (u32, u32) = (2, 38);

/// `"2.35"` (what `gnu_get_libc_version` returns) as `(2, 35)`.
#[cfg(any(target_os = "linux", test))]
pub fn parse_glibc(version: &str) -> Option<(u32, u32)> {
    let mut parts = version.trim().split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.chars().take_while(char::is_ascii_digit).collect::<String>().parse().ok()?;
    Some((major, minor))
}

fn needs_newer_glibc() -> String {
    format!(
        "The built-in engine needs a newer Linux: glibc {}.{} or later, as in Ubuntu 24.04, Debian 13 or Fedora 39 and newer.",
        GLIBC_FLOOR.0, GLIBC_FLOOR.1
    )
}

/// Why the built-in engine can't run on a system with this glibc, or `None`
/// when it can.
#[cfg(any(target_os = "linux", test))]
pub fn glibc_reason(found: Option<(u32, u32)>) -> Option<String> {
    match found {
        Some(v) if v >= GLIBC_FLOOR => None,
        Some((major, minor)) => Some(format!("{} This system has glibc {major}.{minor}.", needs_newer_glibc())),
        None => Some("The built-in engine needs a Linux system with glibc (Ubuntu 24.04, Debian 13, Fedora 39 or newer).".to_string()),
    }
}

/// The D9 check that runs before anything is downloaded: glibc on Linux,
/// nothing elsewhere.
pub fn platform_gate() -> Option<String> {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        // SAFETY: returns a pointer to a static NUL-terminated string.
        let version = unsafe { std::ffi::CStr::from_ptr(libc::gnu_get_libc_version()) };
        glibc_reason(parse_glibc(&version.to_string_lossy()))
    }
    #[cfg(all(target_os = "linux", not(target_env = "gnu")))]
    {
        glibc_reason(None)
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

/// The last line of `lemond`'s output logged as an error, if any: its
/// stdout is mostly `[Info]` lines, which say nothing about why it stopped.
pub fn last_error_line(output: &str) -> Option<&str> {
    output
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| l.contains("[Error]") || l.contains("[Fatal]") || l.to_ascii_lowercase().starts_with("error"))
}

/// A plain reason from what a `lemond` that wouldn't start printed: the
/// dynamic loader's complaint on Linux (D9), else its last error line, else
/// its last line.
pub fn explain_start_failure(output: &str) -> String {
    let wants = |s: &str| output.contains(s);
    if wants("GLIBC_2.") && wants("not found") {
        return needs_newer_glibc();
    }
    if (wants("GLIBCXX_") || wants("CXXABI_")) && wants("not found") {
        return "The built-in engine needs a newer C++ runtime (libstdc++ from GCC 13, as in Ubuntu 24.04 or newer).".into();
    }
    if wants("libssl.so.3") || wants("libcrypto.so.3") {
        return "The built-in engine needs OpenSSL 3. On Fedora 45 and newer, install the openssl3-libs package.".into();
    }
    if wants("libdrm_amdgpu.so.1") {
        return "The built-in engine needs libdrm (the libdrm package, or libdrm-amdgpu1 on Debian and Ubuntu).".into();
    }
    if let Some(lib) = output
        .split("error while loading shared libraries: ")
        .nth(1)
        .and_then(|rest| rest.split(':').next())
    {
        return format!("The built-in engine needs a library this system doesn't have: {}.", lib.trim());
    }
    match last_error_line(output).or_else(|| output.lines().rev().map(str::trim).find(|l| !l.is_empty())) {
        Some(last) => format!("The engine stopped while starting: {last}"),
        None => "The engine stopped while starting, without saying why.".into(),
    }
}

/// Run `lemond --version` once, right after unpacking: on Linux this is
/// where a missing library shows (D9); anywhere, an antivirus block.
pub async fn test_start(lemond: &Path) -> Result<(), String> {
    let mut cmd = tokio::process::Command::new(lemond);
    cmd.arg("--version").stdin(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }
    let run = tokio::time::timeout(Duration::from_secs(20), cmd.output()).await;
    match run {
        Ok(Ok(out)) if out.status.success() => Ok(()),
        Ok(Ok(out)) => {
            let text = format!("{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
            Err(explain_start_failure(&text))
        }
        Ok(Err(e)) => Err(format!("The engine couldn't be started ({e}). An antivirus may have blocked it.")),
        Err(_) => Err("The engine didn't answer `--version` within 20 s.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ports_skip_lemonades_and_ollamas_defaults() {
        assert!(!acceptable_port(13305));
        assert!(!acceptable_port(11434));
        assert!(!acceptable_port(0));
        assert!(acceptable_port(49152));
        for _ in 0..20 {
            let p = free_port().unwrap();
            assert!(acceptable_port(p));
            // It really is free right now.
            std::net::TcpListener::bind(("127.0.0.1", p)).unwrap();
        }
    }

    #[test]
    fn keys_are_long_random_and_distinct() {
        let a = Keys::generate();
        let b = Keys::generate();
        assert_eq!(a.api.len(), 64);
        assert!(a.api.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a.api, a.admin);
        assert_ne!(a.api, b.api);
    }

    #[test]
    fn the_command_line_names_both_folders_loopback_and_no_beacon() {
        let dirs = Dirs::new(std::path::PathBuf::from("/data"));
        let a: Vec<String> = args(&dirs, 50123).iter().map(|s| s.to_string_lossy().into_owned()).collect();
        assert_eq!(a[0], dirs.cache().to_string_lossy());
        assert_eq!(a[1], dirs.config().to_string_lossy());
        let pair = |flag: &str| a.iter().position(|x| x == flag).map(|i| a[i + 1].clone());
        assert_eq!(pair("--port").as_deref(), Some("50123"));
        assert_eq!(pair("--host").as_deref(), Some("127.0.0.1"));
        assert!(a.iter().any(|x| x == "--no-broadcast"));
        assert_eq!(pair("--log-file"), Some(dirs.logs().join("lemond.log").to_string_lossy().into_owned()));
    }

    #[test]
    fn three_crashes_restart_with_backoff_then_give_up() {
        let mut p = RestartPolicy::default();
        let t = Instant::now();
        assert_eq!(p.on_crash(t), Some(Duration::from_secs(1)));
        assert_eq!(p.on_crash(t), Some(Duration::from_secs(3)));
        assert_eq!(p.on_crash(t), Some(Duration::from_secs(9)));
        assert_eq!(p.on_crash(t), None);
        assert_eq!(p.on_crash(t), None, "it stays given up");
    }

    #[test]
    fn a_run_that_stayed_up_starts_the_count_again() {
        let mut p = RestartPolicy::default();
        let t = Instant::now();
        p.on_crash(t);
        p.on_crash(t);
        // Up for ten seconds only: still counting.
        p.healthy(t);
        assert_eq!(p.on_crash(t + Duration::from_secs(10)), Some(Duration::from_secs(9)));
        // Up for over a minute: a fresh count.
        p.healthy(t + Duration::from_secs(20));
        assert_eq!(p.on_crash(t + Duration::from_secs(90)), Some(Duration::from_secs(1)));
        p.reset();
        assert_eq!(p.on_crash(t), Some(Duration::from_secs(1)));
    }

    #[test]
    fn glibc_versions_parse_and_compare_against_the_floor() {
        assert_eq!(parse_glibc("2.35"), Some((2, 35)));
        assert_eq!(parse_glibc("2.39\n"), Some((2, 39)));
        assert_eq!(parse_glibc("2.38.9000"), Some((2, 38)));
        assert_eq!(parse_glibc("2"), None);
        assert_eq!(parse_glibc("glibc"), None);
        assert_eq!(glibc_reason(Some((2, 38))), None);
        assert_eq!(glibc_reason(Some((2, 39))), None);
        assert_eq!(glibc_reason(Some((3, 0))), None);
        let ubuntu_22 = glibc_reason(Some((2, 35))).unwrap();
        assert!(ubuntu_22.contains("2.38") && ubuntu_22.contains("2.35") && ubuntu_22.contains("Ubuntu 24.04"), "{ubuntu_22}");
        assert!(glibc_reason(None).unwrap().contains("glibc"));
        // Windows and macOS have nothing to check.
        #[cfg(not(target_os = "linux"))]
        assert_eq!(platform_gate(), None);
    }

    #[test]
    fn loader_errors_become_plain_reasons() {
        // As printed by the loader on Ubuntu 22.04 (S2) and Fedora 45.
        let glibc = "./lemond: /lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.38' not found (required by ./lemond)";
        assert!(explain_start_failure(glibc).contains("glibc 2.38"), "{}", explain_start_failure(glibc));
        let cxx = "./lemond: /lib/x86_64-linux-gnu/libstdc++.so.6: version `GLIBCXX_3.4.32' not found (required by ./lemond)";
        assert!(explain_start_failure(cxx).contains("C++ runtime"));
        let ssl = "./lemond: error while loading shared libraries: libssl.so.3: cannot open shared object file: No such file or directory";
        assert!(explain_start_failure(ssl).contains("openssl3-libs"));
        let drm = "./lemond: error while loading shared libraries: libdrm_amdgpu.so.1: cannot open shared object file: No such file or directory";
        assert!(explain_start_failure(drm).contains("libdrm"));
        // Captured from `lemond --version` in containers (2026-12-19): ubuntu:22.04
        // with libdrm-amdgpu1 installed, and the bare ubuntu:22.04 / 24.04 images.
        let jammy = "/eng/lemond: /lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.38' not found (required by /eng/lemond)\n\
                     /eng/lemond: /lib/x86_64-linux-gnu/libstdc++.so.6: version `GLIBCXX_3.4.32' not found (required by /eng/lemond)";
        assert!(explain_start_failure(jammy).contains("glibc 2.38"), "{}", explain_start_failure(jammy));
        let bare = "/eng/lemond: error while loading shared libraries: libdrm_amdgpu.so.1: cannot open shared object file: No such file or directory";
        assert!(explain_start_failure(bare).contains("libdrm-amdgpu1"), "{}", explain_start_failure(bare));
        let other = "./lemond: error while loading shared libraries: libzstd.so.1: cannot open shared object file: No such file or directory";
        assert_eq!(explain_start_failure(other), "The built-in engine needs a library this system doesn't have: libzstd.so.1.");
        assert_eq!(explain_start_failure("starting\nport in use\n"), "The engine stopped while starting: port in use");
        let logged = "2026-12-19 04:12:02.400 [Error] (Server) Failed to bind 127.0.0.1:5000\n2026-12-19 04:12:02.432 [Info] (Server) Cleanup complete";
        assert_eq!(
            explain_start_failure(logged),
            "The engine stopped while starting: 2026-12-19 04:12:02.400 [Error] (Server) Failed to bind 127.0.0.1:5000"
        );
        assert_eq!(last_error_line("[Info] a\n[Info] b"), None);
        assert!(explain_start_failure("").contains("without saying why"));
    }

    #[test]
    fn the_output_tail_keeps_the_last_bytes() {
        let tail = OutputTail::default();
        tail.push(&vec![b'a'; OutputTail::CAP]);
        tail.push(b"\nthe end");
        let text = tail.text();
        assert!(text.ends_with("the end"));
        assert!(text.len() <= OutputTail::CAP);
    }
}
