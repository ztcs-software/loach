//! stdio transport for MCP.
//!
//! Loach spawns the server as a child process and exchanges newline-
//! delimited JSON-RPC over its stdin / stdout, the way Claude Desktop,
//! LM Studio and Jan do. One [`StdioSession`] owns one child; dropping the
//! session stops it the way the MCP spec asks — stdin closed, a moment to
//! exit, and only then a kill of the process and everything it started
//! ([`shut_down`], [`ProcessTree`]) — and a process that exits on its own
//! flips [`StdioSession::is_alive`] so the pool in `mod.rs` respawns it on
//! the next call.
//!
//! What the child sees:
//!   - Loach's own environment, plus the row's `env` map layered on top —
//!     stdio servers take API keys that way, and inheriting `PATH` / `HOME`
//!     is what lets `npx` and `uvx` find their toolchains.
//!   - stdin / stdout as the protocol pipes. stderr is drained into a small
//!     ring so a failed handshake can quote the server's own complaint
//!     (`npm ERR! 404`, a Python traceback) instead of "exited".
//!
//! Consent to *run* a given command line is not this module's job — see
//! `commands::confirm_stdio_spawn`, which gates every save / test of a
//! stdio row behind a native dialog. By the time a row reaches the pool
//! the user has seen the exact command.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::oneshot;

use super::client::{assemble_call_result, unwrap_response, PreExecutionFailure};
use super::types::{
    CallToolResult, InitializeResult, JsonRpcResponse, ListToolsResult, McpCallResult,
    McpTestResult, McpTool, McpToolRaw, MAX_TOOL_CALL_TIME, MAX_TOOL_PAGES, PROTOCOL_VERSION,
};
use crate::db::McpServer;

/// Ceiling on the `initialize` round-trip. Longer than the per-request
/// timeout because `npx -y …` / `uvx …` may have to download the package
/// on first run, and the handshake only answers once the process is up.
const START_TIMEOUT: Duration = Duration::from_secs(60);

/// Per-request ceiling once the server is up — same budget as the HTTP
/// transport so a tool call behaves identically whichever way it is wired.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// How long a server gets to exit once its stdin is closed, before it is
/// killed with everything it started.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

/// The same moment at app exit, shared by every server rather than given to
/// each: the app waits on it, so it is kept short, and it ends as soon as
/// the last of them has exited — which a server reading its stdin does
/// almost at once.
const EXIT_GRACE: Duration = Duration::from_secs(1);

/// Marks a request the server didn't answer within its timeout. It may
/// still be working on it — so unlike a dead process, this is no reason
/// to stop the server (see `mcp::dispatch_tool_call`).
#[derive(Debug)]
pub struct ReplyTimeout;

impl std::fmt::Display for ReplyTimeout {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("it may still be working on it")
    }
}

impl std::error::Error for ReplyTimeout {}

/// True when `err` is a [`ReplyTimeout`].
pub fn is_reply_timeout(err: &anyhow::Error) -> bool {
    err.chain().any(|c| c.is::<ReplyTimeout>())
}

/// Marks a reply Loach couldn't take in: too big (over [`MAX_LINE_BYTES`])
/// or not a JSON-RPC response it can read. The server did answer and is
/// still running, so this fails the call only — no reason to stop the
/// server either.
#[derive(Debug)]
pub struct UnreadableReply;

impl std::fmt::Display for UnreadableReply {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the server is still running")
    }
}

impl std::error::Error for UnreadableReply {}

/// True when `err` is an [`UnreadableReply`].
pub fn is_unreadable_reply(err: &anyhow::Error) -> bool {
    err.chain().any(|c| c.is::<UnreadableReply>())
}

/// Requests in a row a server may leave unanswered before it counts as
/// hung. One late reply is a slow tool, and stopping the server would stop
/// whatever it was still doing; with nothing answered across two, its event
/// loop is likely blocked, and every later call would sit out the timeout.
const HUNG_AFTER_MISSED_REPLIES: u32 = 2;

/// Starts the stderr tail [`StdioSession::stderr_suffix`] appends to an
/// error message.
const STDERR_MARK: &str = " — stderr: ";

/// `message` without the stderr tail an error from this module may carry —
/// for text that leaves the log (the model, the transcript). A server's
/// stderr can print anything, credentials included.
pub fn without_stderr(message: &str) -> &str {
    message.find(STDERR_MARK).map_or(message, |at| &message[..at])
}

/// Longest stdout line we'll buffer. A JSON-RPC message is one line, so
/// this is the per-message cap; matches the HTTP transport's body cap. A
/// line past it (a screenshot tool's base64 image, a runaway log) is
/// skipped to its newline rather than grown into — and the request it
/// answers, when it can be told, fails saying why ([`LineRead::TooLong`]).
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;

/// How much of the start and the end of an over-long line is kept, to find
/// the id of the request it answers.
const ID_SEARCH_BYTES: usize = 4 * 1024;

/// How much of the child's stderr we keep for diagnostics.
const STDERR_TAIL_BYTES: usize = 8 * 1024;

const CLIENT_NAME: &str = "loach";
const CLIENT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Requests waiting for their reply.
type Pending = Arc<Mutex<HashMap<i64, Waiter>>>;
type StderrTail = Arc<Mutex<Vec<u8>>>;
/// The server's stdin, shared with the reader (which answers its pings).
/// `None` once closed for shutdown — taking it closes the pipe for every
/// holder at once, which dropping one handle of several doesn't.
type SharedStdin = Arc<tokio::sync::Mutex<Option<ChildStdin>>>;

/// One request's side of the reader. The reader delivers either the reply
/// or why Loach couldn't read one — a reply too big to take in, or one that
/// isn't a valid response — and pokes `progress` when the server reports
/// progress on the request.
struct Waiter {
    reply: oneshot::Sender<Result<JsonRpcResponse, String>>,
    progress: Arc<tokio::sync::Notify>,
}

/// A live stdio MCP server: the child plus the reader task that pairs its
/// replies to our outstanding requests.
pub struct StdioSession {
    /// Taken by `Drop` and handed to [`shut_down`]; `Some` for as long as
    /// the session exists.
    process: Option<Process>,
    stdin: SharedStdin,
    pending: Pending,
    alive: Arc<AtomicBool>,
    stderr_tail: StderrTail,
    next_id: i64,
    /// Requests timed out since the last one the server answered.
    missed_replies: u32,
    /// Set while a request is being written, and left set when the write
    /// never finished — timed out, or dropped by a Stop. Part of a line is
    /// then in the pipe, and the server would read it as the start of the
    /// next message, so the session is done for.
    torn_write: bool,
    /// For error messages.
    label: String,
}

/// What stopping a server needs, apart from its stdin.
struct Process {
    /// Held for `try_wait` / `wait` and its `kill_on_drop` — all I/O goes
    /// through the pipes we took out of it.
    child: Child,
    /// Stops the processes the child started.
    tree: ProcessTree,
    reader: tokio::task::JoinHandle<()>,
    stderr_pump: tokio::task::JoinHandle<()>,
}

impl Drop for StdioSession {
    fn drop(&mut self) {
        let Some(process) = self.process.take() else {
            return;
        };
        match tokio::runtime::Handle::try_current() {
            Ok(rt) => {
                rt.spawn(shut_down(process, self.stdin.clone()));
            }
            // Off the runtime — app exit, from `RunEvent::Exit` — no task
            // would be left to wait out a graceful exit. Close stdin now and
            // leave the waiting to `kill_all_now`, which the exit runs next:
            // every server closed this way gets one shared moment to exit
            // before what's left is stopped. Stdin held mid-write can't be
            // closed, and a server that isn't told to go won't — stop that
            // one now: dropping `child` (kill_on_drop) and `tree` does that.
            Err(_) => {
                process.reader.abort();
                process.stderr_pump.abort();
                if let Ok(mut stdin) = self.stdin.try_lock() {
                    stdin.take();
                    EXITING.lock().expect("exiting list poisoned").push(process);
                }
            }
        }
    }
}

/// Servers whose stdin was closed as the app exits, waiting for
/// [`kill_all_now`] to give them their moment.
static EXITING: Mutex<Vec<Process>> = Mutex::new(Vec::new());

/// Stop a server the way the MCP spec asks for stdio: close its stdin,
/// give it [`SHUTDOWN_GRACE`] to exit, and only then kill it.
///
/// A server that exits on its own is taken at its word, and whatever it
/// left running is released rather than killed — `mcp-remote` opens the
/// browser to sign in, and a browser that wasn't running yet starts as its
/// descendant. One that doesn't exit in time is killed together with
/// everything it started.
async fn shut_down(process: Process, stdin: SharedStdin) {
    let Process {
        mut child,
        tree,
        reader,
        stderr_pump,
    } = process;
    // The reader holds a handle to stdin too (it answers the server's
    // pings); the pipe closes only once both are gone.
    reader.abort();
    let _ = reader.await;
    drop(stdin);
    let exited = matches!(
        tokio::time::timeout(SHUTDOWN_GRACE, child.wait()).await,
        Ok(Ok(_))
    );
    stderr_pump.abort();
    if exited {
        tree.release();
    }
    // Otherwise `child` (kill_on_drop) and `tree` drop here and stop it all.
}

/// Every process a server starts, so stopping the server stops them too.
/// `npx.cmd` is `cmd.exe` → `node` (npx) → `node` (the server): killing
/// only the direct child — all `kill_on_drop` does — left the server
/// running, still holding its ports and files.
///
/// Windows: a job object with kill-on-close. Processes the child starts
/// join it on their own, and the OS closes the handle if Loach dies, so a
/// crash doesn't strand them either. Only a grandchild started in the
/// moment between spawn and assignment could escape; `cmd.exe` takes far
/// longer than that to launch anything.
///
/// A packaged app's children don't join it, though: the Microsoft Store's
/// Python is one, and what a script run with it started outlived Stop. So
/// stopping the tree also stops what the child started outside the job,
/// found by parent id ([`outside_job`]) — while Loach runs; a crash still
/// strands those. A process whose parent has exited is found only through
/// that parent if it was held while alive ([`track`](Self::track)).
///
/// The job handle is kept as an integer: a kernel handle is valid from any
/// thread, and a raw pointer field would make every session `!Send`.
///
/// Script runs (`skills::script::run`) hold one the same way, so a script
/// can't leave anything running behind it.
#[cfg(windows)]
pub(crate) struct ProcessTree {
    job: Option<isize>,
    /// The child first, then what it started as found so far — held, so an
    /// exited one's id stays its own and what it started still traces back
    /// to the child through it.
    held: Vec<Held>,
}

#[cfg(windows)]
impl ProcessTree {
    pub(crate) fn adopt(child: &Child) -> Self {
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        // Opened while `child` still holds the process, so the id is its own.
        let held: Vec<Held> = child.id().and_then(Held::open).into_iter().collect();
        let Some(process) = child.raw_handle() else {
            return Self { job: None, held };
        };
        // SAFETY: plain Win32 calls on handles we own; `info` outlives the
        // call that reads it.
        unsafe {
            let Ok(job) = CreateJobObjectW(None, windows::core::PCWSTR::null()) else {
                return Self { job: None, held };
            };
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let limited = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                std::ptr::from_ref(&info).cast(),
                std::mem::size_of_val(&info) as u32,
            );
            if limited.is_err() || AssignProcessToJobObject(job, HANDLE(process)).is_err() {
                let _ = CloseHandle(job);
                tracing::warn!("couldn't put a child process in a job; what it starts will be found by parent id");
                return Self { job: None, held };
            }
            Self { job: Some(job.0 as isize), held }
        }
    }

    /// Hold what the child has started so far. Called while it runs, so a
    /// process whose parent exits later — `cmd /c start`, a shell running
    /// something in the background — can still be traced back and stopped.
    pub(crate) fn track(&mut self) {
        if !self.held.is_empty() {
            let more = outside_job(&self.held);
            self.held.extend(more);
        }
    }

    /// Let go of the job without ending what is still in it: kill-on-close
    /// is switched off before the handle closes.
    fn release(mut self) {
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::System::JobObjects::{
            JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        };
        // Closing the handles stops nothing.
        self.held.clear();
        if let Some(job) = self.job.take() {
            let job = HANDLE(job as *mut std::ffi::c_void);
            let info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            // SAFETY: `job` came from `CreateJobObjectW` and is closed once;
            // `info` outlives the call that reads it. If clearing the limit
            // fails, closing still kills the rest — the old behaviour.
            unsafe {
                let _ = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    std::ptr::from_ref(&info).cast(),
                    std::mem::size_of_val(&info) as u32,
                );
                let _ = CloseHandle(job);
            }
        }
    }
}

#[cfg(windows)]
impl Drop for ProcessTree {
    fn drop(&mut self) {
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::System::Threading::TerminateProcess;
        // What the job won't stop, found while the tree still stands: a
        // process the job stops first could no longer be traced through.
        // The child itself is the job's to stop, or `kill_on_drop`'s.
        self.track();
        let outside = std::mem::take(&mut self.held).into_iter().skip(1);
        if let Some(job) = self.job.take() {
            // Closing the last handle to a kill-on-close job ends every
            // process in it.
            // SAFETY: `job` came from `CreateJobObjectW` and is closed once.
            unsafe {
                let _ = CloseHandle(HANDLE(job as *mut std::ffi::c_void));
            }
        }
        for process in outside {
            // SAFETY: a handle opened with `PROCESS_TERMINATE`, still open.
            // One the job already stopped, or that exited, just fails.
            unsafe {
                let _ = TerminateProcess(HANDLE(process.handle as *mut std::ffi::c_void), 1);
            }
        }
    }
}

/// A process held open — while it is, its id can't pass to another — with
/// its id and when it started.
#[cfg(windows)]
struct Held {
    handle: isize,
    pid: u32,
    /// `FILETIME` ticks.
    created: u64,
}

#[cfg(windows)]
impl Held {
    fn open(pid: u32) -> Option<Self> {
        use windows::Win32::Foundation::FILETIME;
        use windows::Win32::System::Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
        };
        // SAFETY: plain Win32 calls; the handle is closed when `held` drops.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, false, pid).ok()?;
            let mut held = Self { handle: handle.0 as isize, pid, created: 0 };
            let (mut created, mut exited, mut kernel, mut user) =
                (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
            GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user).ok()?;
            held.created = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
            Some(held)
        }
    }
}

#[cfg(windows)]
impl Drop for Held {
    fn drop(&mut self) {
        // SAFETY: opened in `open` and closed once, here.
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(windows::Win32::Foundation::HANDLE(
                self.handle as *mut std::ffi::c_void,
            ));
        }
    }
}

/// What the `known` processes started, beyond them, held open: every process
/// whose parent is one of them or of these, and that started after its
/// parent — an exited parent's id stays on its children, and may name a
/// newer process by now (not while it's held: then it's still its own, which
/// is how a process can be traced through a parent that has exited). Each is
/// held as it's found, so its id stays its own, and listed again before it's
/// returned: one that exited between the first list and being opened may
/// have passed its id to a process that isn't ours, which shows its own
/// parent in the second.
#[cfg(windows)]
fn outside_job(known: &[Held]) -> Vec<Held> {
    let Some(listed) = parent_ids() else {
        return Vec::new();
    };
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for &(pid, ppid) in &listed {
        children.entry(ppid).or_default().push(pid);
    }
    let mut created: HashMap<u32, u64> = known.iter().map(|held| (held.pid, held.created)).collect();
    // Each with its parent's id; parents come before their children.
    let mut found: Vec<(Held, u32)> = Vec::new();
    let mut parents: Vec<u32> = known.iter().map(|held| held.pid).collect();
    while let Some(parent) = parents.pop() {
        let parent_created = created[&parent];
        for &pid in children.get(&parent).into_iter().flatten() {
            if created.contains_key(&pid) {
                continue;
            }
            if let Some(held) = Held::open(pid).filter(|held| held.created >= parent_created) {
                created.insert(pid, held.created);
                parents.push(pid);
                found.push((held, parent));
            }
        }
    }
    if found.is_empty() {
        return Vec::new();
    }
    let Some(relisted) = parent_ids() else {
        return Vec::new();
    };
    let relisted: std::collections::HashSet<(u32, u32)> = relisted.into_iter().collect();
    let mut ours: std::collections::HashSet<u32> = known.iter().map(|held| held.pid).collect();
    found
        .into_iter()
        .filter(|(held, parent)| {
            let kept = ours.contains(parent) && relisted.contains(&(held.pid, *parent));
            if kept {
                ours.insert(held.pid);
            }
            kept
        })
        .map(|(held, _)| held)
        .collect()
}

/// Every running process's id, with its parent's.
#[cfg(windows)]
fn parent_ids() -> Option<Vec<(u32, u32)>> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    // SAFETY: plain Win32 calls; `entry` carries its own size, and the
    // snapshot is closed once.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut ids = Vec::new();
        let mut more = Process32FirstW(snapshot, &mut entry).is_ok();
        while more {
            ids.push((entry.th32ProcessID, entry.th32ParentProcessID));
            more = Process32NextW(snapshot, &mut entry).is_ok();
        }
        let _ = CloseHandle(snapshot);
        Some(ids)
    }
}

/// Unix: the child leads its own process group (`process_group(0)` at
/// spawn), and dropping this kills the whole group.
#[cfg(unix)]
pub(crate) struct ProcessTree(Option<libc::pid_t>);

/// Every live server's process group, kept outside the session pool so
/// [`kill_all_now`] can reach one whose session is locked by a call in
/// flight. (Windows needs no list: the OS closes the job handles, and so
/// stops the jobs, when Loach exits.)
#[cfg(unix)]
static LIVE_GROUPS: Mutex<Vec<libc::pid_t>> = Mutex::new(Vec::new());

#[cfg(unix)]
impl ProcessTree {
    pub(crate) fn adopt(child: &Child) -> Self {
        // The group id of a group leader is its pid.
        let pgid = child.id().and_then(|pid| libc::pid_t::try_from(pid).ok());
        if let Some(g) = pgid {
            LIVE_GROUPS.lock().expect("live groups poisoned").push(g);
        }
        Self(pgid)
    }

    /// Nothing to do: the group holds everything the child starts, whether
    /// or not its parent has exited (one that leaves it with `setsid`
    /// escapes either way).
    pub(crate) fn track(&mut self) {}

    fn forget(pgid: libc::pid_t) {
        LIVE_GROUPS
            .lock()
            .expect("live groups poisoned")
            .retain(|&g| g != pgid);
    }

    /// Let go of the group without signalling what is still in it.
    fn release(mut self) {
        if let Some(pgid) = self.0.take() {
            Self::forget(pgid);
        }
    }
}

#[cfg(unix)]
impl Drop for ProcessTree {
    fn drop(&mut self) {
        if let Some(pgid) = self.0.take() {
            Self::forget(pgid);
            // SAFETY: only sends a signal; a group that is already gone
            // (ESRCH) is fine.
            unsafe {
                libc::killpg(pgid, libc::SIGKILL);
            }
        }
    }
}

/// Stop every stdio server's process group now — for app exit. Clearing
/// the pool reaches only the sessions no call is holding; one that is
/// mid-call would be cleared by a task that never runs once the app is
/// gone, and its server would outlive Loach.
///
/// The ones the pool did clear had their stdin closed as they went (see
/// `Drop for StdioSession`), the spec's way of asking a stdio server to
/// exit. They get [`EXIT_GRACE`] between them to do so; one that has is
/// taken at its word like in [`shut_down`], and the rest are killed.
pub fn kill_all_now() {
    let mut left: Vec<Process> = std::mem::take(&mut *EXITING.lock().expect("exiting list poisoned"));
    let deadline = std::time::Instant::now() + EXIT_GRACE;
    loop {
        let mut running = Vec::new();
        for mut p in left {
            match p.child.try_wait() {
                Ok(Some(_)) => p.tree.release(),
                _ => running.push(p),
            }
        }
        left = running;
        if left.is_empty() || std::time::Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    // `child` (kill_on_drop) and `tree` stop the ones still running.
    drop(left);

    #[cfg(unix)]
    for pgid in LIVE_GROUPS.lock().expect("live groups poisoned").drain(..) {
        // SAFETY: only sends a signal to a group we started.
        unsafe {
            libc::killpg(pgid, libc::SIGKILL);
        }
    }
}

impl StdioSession {
    /// Start the process. No protocol traffic yet — call [`initialize`]
    /// next. Fails when the executable can't be found or started; a server
    /// that starts and then dies surfaces on the first request instead,
    /// with its stderr attached.
    pub async fn spawn(server: &McpServer) -> Result<Self> {
        crate::cutoff::refuse_program().map_err(|e| anyhow!(e))?;
        let command = server
            .command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow!("MCP server `{}` has no command", server.name))?;
        let program = resolve_program(command);

        let mut cmd = Command::new(&program);
        crate::child_env::clean(cmd.as_std_mut());
        cmd.args(server.args())
            .envs(server.env())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        // Start in the user's home folder, not wherever Loach itself was
        // launched from (its install directory, or `/` from the Finder), so
        // relative paths in a server's arguments mean the same thing every run.
        if let Some(home) = std::env::home_dir() {
            cmd.current_dir(home);
        }
        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW — same reason as `ollama_launch::spawn_serve`:
            // a console child of a GUI process otherwise pops a terminal.
            cmd.creation_flags(0x0800_0000);
        }
        #[cfg(unix)]
        {
            // Its own process group, so `ProcessTree` can stop the group.
            cmd.process_group(0);
            // The PATH a terminal would see, unless the row sets its own.
            // std looks the program up on the child's PATH once it's set.
            if !server.env().iter().any(|(k, _)| k == "PATH") {
                if let Some(path) = login_shell_path().await {
                    cmd.env("PATH", path);
                }
            }
        }

        let mut child = cmd.spawn().with_context(|| {
            format!(
                "couldn't start `{command}` for MCP server `{}`",
                server.name
            )
        })?;
        let tree = ProcessTree::adopt(&child);
        let stdin = child.stdin.take().context("child stdin not piped")?;
        let stdout = child.stdout.take().context("child stdout not piped")?;
        let stderr = child.stderr.take().context("child stderr not piped")?;

        let stdin: SharedStdin = Arc::new(tokio::sync::Mutex::new(Some(stdin)));
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));
        let stderr_tail: StderrTail = Arc::new(Mutex::new(Vec::new()));

        let reader = tokio::spawn(pump_stdout(
            stdout,
            pending.clone(),
            alive.clone(),
            stdin.clone(),
            server.name.clone(),
        ));
        let stderr_pump = tokio::spawn(pump_stderr(stderr, stderr_tail.clone()));

        Ok(Self {
            process: Some(Process {
                child,
                tree,
                reader,
                stderr_pump,
            }),
            stdin,
            pending,
            alive,
            stderr_tail,
            next_id: 1,
            missed_replies: 0,
            torn_write: false,
            label: server.name.clone(),
        })
    }

    /// `false` once the child's stdout reached EOF — the process exited or
    /// closed its end. The pool treats a dead session as absent.
    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
    }

    /// `true` once [`HUNG_AFTER_MISSED_REPLIES`] requests in a row went
    /// unanswered, or a request was left half-written on its stdin. The pool
    /// treats a hung session like a dead one, so the next call starts the
    /// server afresh.
    pub fn is_hung(&self) -> bool {
        self.missed_replies >= HUNG_AFTER_MISSED_REPLIES || self.torn_write
    }

    fn fresh_id(&mut self) -> i64 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    /// Run the `initialize` + `notifications/initialized` handshake. Must
    /// be the first call on a fresh session.
    pub async fn initialize(&mut self) -> Result<InitializeResult> {
        let params = json!({
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": { "name": CLIENT_NAME, "version": CLIENT_VERSION },
        });
        let resp = self.request("initialize", Some(params), START_TIMEOUT).await?;
        let parsed: InitializeResult = unwrap_response(resp)?;
        self.notify("notifications/initialized").await?;
        Ok(parsed)
    }

    pub async fn list_tools_raw(&mut self) -> Result<Vec<McpToolRaw>> {
        let mut tools = Vec::new();
        let mut cursor: Option<String> = None;
        for page in 1.. {
            let params = cursor.take().map(|c| json!({ "cursor": c }));
            let resp = self.request("tools/list", params, REQUEST_TIMEOUT).await?;
            let parsed: ListToolsResult = unwrap_response(resp)?;
            tools.extend(parsed.tools);
            match parsed.next_cursor.filter(|c| !c.is_empty()) {
                None => break,
                Some(_) if page >= MAX_TOOL_PAGES => {
                    tracing::warn!(
                        "MCP stdio `{}`: tools/list still paging after {MAX_TOOL_PAGES} pages — \
                         keeping what's in",
                        self.label
                    );
                    break;
                }
                next => cursor = next,
            }
        }
        Ok(tools)
    }

    pub async fn call_tool(&mut self, name: &str, arguments: &Value) -> Result<McpCallResult> {
        let params = json!({ "name": name, "arguments": arguments });
        let resp = self
            .request("tools/call", Some(params), REQUEST_TIMEOUT)
            .await?;
        let parsed: CallToolResult = unwrap_response(resp)?;
        Ok(assemble_call_result(parsed))
    }

    /// Send one request and wait for its reply. Failures are tagged
    /// [`PreExecutionFailure`] only when the frame provably never reached
    /// the server (dead process, write error) — a timeout or an exit while
    /// we were waiting may have run the tool already, and the pool must
    /// not replay those.
    async fn request(
        &mut self,
        method: &str,
        params: Option<Value>,
        timeout: Duration,
    ) -> Result<JsonRpcResponse> {
        if !self.is_alive() {
            let suffix = self.stderr_suffix();
            return Err(
                anyhow!("MCP server `{}` process has exited{suffix}", self.label)
                    .context(PreExecutionFailure),
            );
        }
        let id = self.fresh_id();
        let mut frame = json!({ "jsonrpc": "2.0", "id": id, "method": method });
        if let Some(p) = params {
            frame["params"] = p;
        }
        // A tool call asks for progress, under its own id as the token: a
        // long tool that reports it keeps its deadline moving (see the wait
        // below), where it used to be cut off at `timeout` regardless.
        let reports_progress = method == "tools/call" && frame["params"].is_object();
        if reports_progress {
            frame["params"]["_meta"] = json!({ "progressToken": id });
        }
        let (tx, mut rx) = oneshot::channel();
        let progress = Arc::new(tokio::sync::Notify::new());
        self.pending.lock().expect("stdio pending map poisoned").insert(
            id,
            Waiter {
                reply: tx,
                progress: progress.clone(),
            },
        );
        let mut in_flight = InFlight {
            pending: self.pending.clone(),
            stdin: self.stdin.clone(),
            id,
            unanswered: false,
            // The spec forbids cancelling `initialize`.
            cancellable: method != "initialize",
        };

        // Under the request's own timeout: a server that has stopped reading
        // its stdin fills the pipe, and the write waited on it for good —
        // holding the pool's slot for this server all the while. A write
        // that doesn't finish, cut off here or dropped by a Stop, leaves
        // `torn_write` set.
        self.torn_write = true;
        match tokio::time::timeout(timeout, self.write_frame(&frame)).await {
            Ok(Ok(())) => self.torn_write = false,
            Ok(Err(e)) => {
                let suffix = self.stderr_suffix();
                return Err(e
                    .context(format!(
                        "couldn't write to MCP server `{}`{suffix}",
                        self.label
                    ))
                    .context(PreExecutionFailure));
            }
            // Never fully sent, so never run.
            Err(_) => {
                return Err(anyhow!(
                    "MCP server `{}` isn't reading its input: `{method}` couldn't be sent within {}s",
                    self.label,
                    timeout.as_secs()
                )
                .context(PreExecutionFailure));
            }
        }

        in_flight.unanswered = true;
        let started = tokio::time::Instant::now();
        let mut deadline = started + timeout;
        let reply = loop {
            tokio::select! {
                r = &mut rx => break Some(r),
                _ = progress.notified(), if reports_progress => {
                    deadline = (tokio::time::Instant::now() + timeout).min(started + MAX_TOOL_CALL_TIME);
                }
                _ = tokio::time::sleep_until(deadline) => break None,
            }
        };
        match reply {
            Some(Ok(Ok(resp))) => {
                in_flight.unanswered = false;
                self.missed_replies = 0;
                Ok(resp)
            }
            // The server did answer, and is still running: Loach just
            // couldn't take the answer in.
            Some(Ok(Err(why))) => {
                in_flight.unanswered = false;
                self.missed_replies = 0;
                Err(anyhow::Error::new(UnreadableReply)
                    .context(format!("MCP server `{}`: {why}", self.label)))
            }
            // Sender dropped: the reader task cleared the map because the
            // process went away — nobody left to tell.
            Some(Err(_)) => {
                in_flight.unanswered = false;
                let suffix = self.stderr_suffix();
                bail!(
                    "MCP server `{}` exited before replying to `{method}`{suffix}",
                    self.label
                )
            }
            // `in_flight` tells the server to stop as it drops.
            None => {
                self.missed_replies += 1;
                Err(anyhow::Error::new(ReplyTimeout).context(format!(
                    "MCP server `{}` did not reply to `{method}` within {}s",
                    self.label,
                    (deadline - started).as_secs()
                )))
            }
        }
    }

    async fn notify(&mut self, method: &str) -> Result<()> {
        let frame = json!({ "jsonrpc": "2.0", "method": method });
        self.write_frame(&frame)
            .await
            .with_context(|| format!("couldn't send `{method}` to MCP server `{}`", self.label))
    }

    async fn write_frame(&self, frame: &Value) -> Result<()> {
        // `to_string` never emits a raw newline (they're escaped inside
        // strings), which is what makes one-message-per-line framing safe.
        let mut line = serde_json::to_string(frame)?;
        line.push('\n');
        write_line(&self.stdin, line.as_bytes()).await?;
        Ok(())
    }

    /// Exit status (if the child has been reaped) plus the tail of its
    /// stderr, formatted to append to an error message. Empty when there is
    /// nothing useful to add.
    fn stderr_suffix(&mut self) -> String {
        let mut out = String::new();
        // Windows only: on Unix `try_wait` reaps the child, and a reaped
        // group leader frees its process-group id for reuse — the `killpg`
        // that stops the server later could then land on an unrelated
        // group. An unreaped leader keeps the id reserved.
        #[cfg(windows)]
        if let Some(Ok(Some(status))) = self.process.as_mut().map(|p| p.child.try_wait()) {
            out.push_str(&format!(" ({status})"));
        }
        let tail = self
            .stderr_tail
            .lock()
            .expect("stdio stderr tail poisoned")
            .clone();
        let text = String::from_utf8_lossy(&tail);
        let text = text.trim();
        if !text.is_empty() {
            // Last few lines only; the whole ring is for the log.
            let last: Vec<&str> = text.lines().rev().take(5).collect();
            let last: Vec<&str> = last.into_iter().rev().collect();
            out.push_str(STDERR_MARK);
            out.push_str(&last.join(" | "));
        }
        out
    }
}

/// One request waiting for its reply. Dropping it — on every way `request`
/// ends, including its future being dropped when the user presses Stop —
/// clears the request's pending entry, and when the server got the request
/// but never answered, tells it to stop working on it
/// (`notifications/cancelled`), as the spec asks of a client that no
/// longer wants the result.
struct InFlight {
    pending: Pending,
    stdin: SharedStdin,
    id: i64,
    unanswered: bool,
    cancellable: bool,
}

/// Write one message line to the server. Fails once its stdin has been
/// closed for shutdown.
async fn write_line(stdin: &SharedStdin, line: &[u8]) -> std::io::Result<()> {
    let mut stdin = stdin.lock().await;
    let pipe = stdin
        .as_mut()
        .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::BrokenPipe))?;
    pipe.write_all(line).await?;
    pipe.flush().await
}

impl Drop for InFlight {
    fn drop(&mut self) {
        self.pending
            .lock()
            .expect("stdio pending map poisoned")
            .remove(&self.id);
        if !(self.unanswered && self.cancellable) {
            return;
        }
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let frame = json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": { "requestId": self.id, "reason": "The client no longer needs the result." },
        });
        let stdin = self.stdin.clone();
        rt.spawn(async move {
            let line = format!("{frame}\n");
            let _ = write_line(&stdin, line.as_bytes()).await;
        });
    }
}

/// Read stdout line by line, pairing responses with waiting requests and
/// answering the few requests a server may send *us*. Ends at EOF, after
/// which every outstanding request fails (their senders are dropped).
async fn pump_stdout(
    stdout: tokio::process::ChildStdout,
    pending: Pending,
    alive: Arc<AtomicBool>,
    stdin: SharedStdin,
    label: String,
) {
    let mut reader = BufReader::new(stdout);
    let mut buf: Vec<u8> = Vec::new();
    loop {
        buf.clear();
        // One big reply shouldn't keep megabytes allocated for the life of
        // the session.
        buf.shrink_to(64 * 1024);
        match read_line_capped(&mut reader, &mut buf, MAX_LINE_BYTES).await {
            Ok(LineRead::Eof) => break,
            Ok(LineRead::Line) => {}
            Ok(LineRead::TooLong { head, tail }) => {
                let waiter = reply_id(&head, &tail).and_then(|id| {
                    pending
                        .lock()
                        .expect("stdio pending map poisoned")
                        .remove(&id)
                });
                match waiter {
                    Some(w) => {
                        let _ = w.reply.send(Err(format!(
                            "its reply was over {} MiB, more than Loach reads in one go — \
                             ask the tool for less at a time",
                            MAX_LINE_BYTES / (1024 * 1024)
                        )));
                    }
                    None => tracing::warn!(
                        "MCP stdio `{label}`: skipped an over-long stdout line that answers no \
                         request in flight"
                    ),
                }
                continue;
            }
            Err(e) => {
                tracing::warn!("MCP stdio `{label}`: stdout read failed: {e:#}");
                break;
            }
        }
        let line = String::from_utf8_lossy(&buf);
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => {
                // The spec forbids non-protocol output on stdout, but a
                // banner or a stray `console.log` shouldn't kill the session.
                tracing::debug!("MCP stdio `{label}`: ignoring non-JSON stdout line");
                continue;
            }
        };
        match classify(&msg) {
            Incoming::Response(id) => {
                let waiter = pending
                    .lock()
                    .expect("stdio pending map poisoned")
                    .remove(&id);
                match (waiter, serde_json::from_value::<JsonRpcResponse>(msg)) {
                    (Some(w), Ok(resp)) => {
                        let _ = w.reply.send(Ok(resp));
                    }
                    // Dropping the sender here read as the server having
                    // exited, and got a running server stopped.
                    (Some(w), Err(e)) => {
                        tracing::warn!("MCP stdio `{label}`: malformed response for id {id}: {e}");
                        let _ = w.reply.send(Err(format!(
                            "its reply wasn't a valid JSON-RPC response ({e})"
                        )));
                    }
                    // A reply to a request that already timed out.
                    (None, _) => {}
                }
            }
            Incoming::Request { id, method } => {
                let reply = server_request_reply(&method, id);
                if let Ok(mut line) = serde_json::to_string(&reply) {
                    line.push('\n');
                    if let Err(e) = write_line(&stdin, line.as_bytes()).await {
                        tracing::debug!("MCP stdio `{label}`: couldn't answer `{method}`: {e}");
                    }
                }
            }
            Incoming::Progress(token) => {
                if let Some(w) = pending.lock().expect("stdio pending map poisoned").get(&token) {
                    w.progress.notify_one();
                }
            }
            Incoming::Notification => {}
            Incoming::Other => {
                tracing::debug!("MCP stdio `{label}`: unrecognised frame ignored");
            }
        }
    }
    alive.store(false, Ordering::Release);
    // Fail every waiter: dropping the senders wakes them with RecvError.
    pending
        .lock()
        .expect("stdio pending map poisoned")
        .clear();
}

async fn pump_stderr(stderr: tokio::process::ChildStderr, tail: StderrTail) {
    let mut stderr = stderr;
    let mut chunk = [0u8; 1024];
    loop {
        match stderr.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let mut t = tail.lock().expect("stdio stderr tail poisoned");
                t.extend_from_slice(&chunk[..n]);
                if t.len() > STDERR_TAIL_BYTES {
                    let excess = t.len() - STDERR_TAIL_BYTES;
                    t.drain(..excess);
                }
            }
        }
    }
}

/// What kind of JSON-RPC frame the server just sent. Shared with the HTTP
/// transport, which meets the same kinds on a request's SSE stream.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Incoming {
    /// A reply to one of our requests (numeric id we issued).
    Response(i64),
    /// The server is asking *us* something (`ping`, `roots/list`, …).
    Request { id: Value, method: String },
    /// `notifications/progress` on the request whose progress token — the
    /// request's own id — this is.
    Progress(i64),
    /// `method` without `id` — other progress / logging; nothing to pair.
    Notification,
    Other,
}

pub(super) fn classify(msg: &Value) -> Incoming {
    let has_id = msg.get("id").is_some_and(|v| !v.is_null());
    let method = msg.get("method").and_then(Value::as_str);
    let is_reply = msg.get("result").is_some() || msg.get("error").is_some();
    match (has_id, method, is_reply) {
        (true, None, true) => match msg["id"].as_i64() {
            Some(id) => Incoming::Response(id),
            None => Incoming::Other,
        },
        (true, Some(m), _) => Incoming::Request {
            id: msg["id"].clone(),
            method: m.to_string(),
        },
        (false, Some("notifications/progress"), _) => {
            match msg.pointer("/params/progressToken").and_then(Value::as_i64) {
                Some(token) => Incoming::Progress(token),
                None => Incoming::Notification,
            }
        }
        (false, Some(_), _) => Incoming::Notification,
        _ => Incoming::Other,
    }
}

/// Answer a server-initiated request. We advertise no capabilities, so
/// the honest reply to anything beyond a `ping` (and the roots query some
/// SDKs issue unprompted) is "method not found" — the server then carries
/// on without it rather than hanging on an unanswered id.
pub(super) fn server_request_reply(method: &str, id: Value) -> Value {
    match method {
        "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        "roots/list" => json!({ "jsonrpc": "2.0", "id": id, "result": { "roots": [] } }),
        _ => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("method not supported by this client: {method}") },
        }),
    }
}

/// What one [`read_line_capped`] produced.
#[derive(Debug, PartialEq, Eq)]
enum LineRead {
    /// End of the stream, with nothing left over.
    Eof,
    /// A line — or the unterminated rest of the stream — now in the buffer.
    Line,
    /// A line longer than the cap, read through to its newline and dropped
    /// rather than buffered. `head` and `tail` are its first and last
    /// [`ID_SEARCH_BYTES`], which is where a reply's `id` sits.
    TooLong { head: Vec<u8>, tail: Vec<u8> },
}

/// `read_until('\n')` with a byte ceiling: a line past `max` is consumed
/// without being kept — the stream stays in step, the heap stays small.
async fn read_line_capped<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max: usize,
) -> Result<LineRead> {
    let mut too_long: Option<(Vec<u8>, Vec<u8>)> = None;
    loop {
        let chunk = reader.fill_buf().await?;
        if chunk.is_empty() {
            return Ok(match too_long {
                Some((head, tail)) => LineRead::TooLong { head, tail },
                None if buf.is_empty() => LineRead::Eof,
                None => LineRead::Line,
            });
        }
        let (take, done) = match chunk.iter().position(|&b| b == b'\n') {
            Some(i) => (i + 1, true),
            None => (chunk.len(), false),
        };
        let part = &chunk[..take];
        match too_long.as_mut() {
            Some((_, tail)) => keep_last(tail, part),
            None if buf.len() + take > max => {
                buf.extend_from_slice(part);
                let head = buf[..buf.len().min(ID_SEARCH_BYTES)].to_vec();
                let mut tail = Vec::new();
                keep_last(&mut tail, buf);
                buf.clear();
                too_long = Some((head, tail));
            }
            None => buf.extend_from_slice(part),
        }
        reader.consume(take);
        if done {
            return Ok(match too_long {
                Some((head, tail)) => LineRead::TooLong { head, tail },
                None => LineRead::Line,
            });
        }
    }
}

/// Append `bytes` to `tail`, keeping only its last [`ID_SEARCH_BYTES`].
fn keep_last(tail: &mut Vec<u8>, bytes: &[u8]) {
    tail.extend_from_slice(bytes);
    if tail.len() > ID_SEARCH_BYTES {
        tail.drain(..tail.len() - ID_SEARCH_BYTES);
    }
}

/// The `id` of the reply a dropped over-long line was, if its first or last
/// few KB name one — `"id": 7` usually sits at one end of the object.
fn reply_id(head: &[u8], tail: &[u8]) -> Option<i64> {
    let value_after = |text: &str, at: usize| -> Option<i64> {
        let rest = text[at + "\"id\"".len()..].trim_start().strip_prefix(':')?.trim_start();
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        digits.parse().ok()
    };
    // The last `"id"` near the end, the first near the start: whichever end
    // the object's own id was written at, nested ids lie between.
    let tail = String::from_utf8_lossy(tail);
    let head = String::from_utf8_lossy(head);
    tail.rmatch_indices("\"id\"")
        .find_map(|(at, _)| value_after(&tail, at))
        .or_else(|| head.match_indices("\"id\"").find_map(|(at, _)| value_after(&head, at)))
}

/// Windows: `CreateProcess` finds `foo.exe` on `PATH` for a bare `foo`,
/// but not `foo.cmd` — and the npm shims (`npx.cmd`, `uvx` via pipx, …)
/// that most stdio servers are launched through are `.cmd` files. Walk
/// `PATH` × `PATHEXT` ourselves so `npx` works as typed. Anything with an
/// extension or a directory separator is passed through untouched.
#[cfg(windows)]
pub(crate) fn resolve_program(command: &str) -> std::ffi::OsString {
    use std::path::Path;
    let p = Path::new(command);
    if p.extension().is_some() || command.contains(['\\', '/']) {
        return command.into();
    }
    let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
    let exts: Vec<&str> = pathext.split(';').filter(|s| !s.is_empty()).collect();
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            for ext in &exts {
                let candidate = dir.join(format!("{command}{ext}"));
                if candidate.is_file() {
                    return candidate.into_os_string();
                }
            }
        }
    }
    command.into()
}

#[cfg(not(windows))]
pub(crate) fn resolve_program(command: &str) -> std::ffi::OsString {
    command.into()
}

/// How long the login shell gets to report its environment.
#[cfg(unix)]
const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_secs(10);

/// Brackets the `env` dump so anything the shell's startup files print
/// around it is ignored.
#[cfg(any(unix, test))]
const ENV_MARK: &str = "__LOACH_ENV_7F3C__";

/// PATH for stdio servers and scripts (`skills::script`) on macOS / Linux:
/// the login shell's, followed by any of Loach's own entries it lacks.
/// `None` when the shell couldn't be asked; the child then inherits Loach's
/// PATH as before.
///
/// An app started from the Dock or a desktop launcher inherits the
/// session's bare PATH, not the one the shell builds from `.zprofile`,
/// `.zshrc`, `.bashrc`… — so `npx` from Homebrew or nvm and `uvx` from
/// `~/.local/bin` weren't found, and even a full path failed once its
/// `#!/usr/bin/env node` line looked for `node`. The shell is asked once
/// per launch, interactive and login like a terminal (VS Code does the
/// same), and the answer — or the failure — is kept.
#[cfg(unix)]
pub(crate) async fn login_shell_path() -> Option<std::ffi::OsString> {
    static PATH: tokio::sync::OnceCell<Option<std::ffi::OsString>> =
        tokio::sync::OnceCell::const_new();
    PATH.get_or_init(|| async {
        let shell = std::env::var_os("SHELL")
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "/bin/sh".into());
        let script = format!("printf '%s' {ENV_MARK}; env; printf '%s' {ENV_MARK}");
        let out = match tokio::time::timeout(LOGIN_SHELL_TIMEOUT, login_shell(&shell, &script).output()).await {
            Ok(Ok(out)) => out,
            _ => {
                tracing::warn!("couldn't read PATH from the login shell {shell:?}");
                return None;
            }
        };
        let shell_path = path_from_env_dump(&String::from_utf8_lossy(&out.stdout))?;
        Some(merge_paths(
            std::ffi::OsStr::new(&shell_path),
            crate::child_env::var_os("PATH").as_deref(),
        ))
    })
    .await
    .clone()
}

/// `script` run by `shell` the way a terminal starts it, in a session of its
/// own: an interactive bash takes over the terminal Loach was started from,
/// and with Loach in its background (`loach &`) the kernel stopped both, the
/// whole app, timeout included. Without a terminal bash goes on without job
/// control.
#[cfg(unix)]
fn login_shell(shell: &std::ffi::OsStr, script: &str) -> Command {
    let mut cmd = Command::new(shell);
    crate::child_env::clean(cmd.as_std_mut());
    cmd.args(["-i", "-l", "-c", script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    // SAFETY: `setsid` is async-signal-safe, and all the closure calls.
    unsafe {
        cmd.pre_exec(|| match libc::setsid() {
            -1 => Err(std::io::Error::last_os_error()),
            _ => Ok(()),
        });
    }
    cmd
}

/// The `PATH=` line between the two [`ENV_MARK`]s of an `env` dump.
#[cfg(any(unix, test))]
fn path_from_env_dump(stdout: &str) -> Option<String> {
    let (_, rest) = stdout.split_once(ENV_MARK)?;
    let (dump, _) = rest.split_once(ENV_MARK)?;
    dump.lines()
        .find_map(|l| l.strip_prefix("PATH="))
        .filter(|p| !p.is_empty())
        .map(str::to_string)
}

/// `first`'s entries, then `then`'s that `first` doesn't already have.
#[cfg(any(unix, test))]
fn merge_paths(first: &std::ffi::OsStr, then: Option<&std::ffi::OsStr>) -> std::ffi::OsString {
    let mut dirs: Vec<std::path::PathBuf> = std::env::split_paths(first).collect();
    for d in then.map(std::env::split_paths).into_iter().flatten() {
        if !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| first.to_os_string())
}

/// Probe a stdio server: spawn, handshake, list tools, then drop (kill)
/// it. Never panics; any failure is packaged into `McpTestResult::failure`.
pub async fn test_server(server: &McpServer) -> McpTestResult {
    match test_inner(server).await {
        Ok(r) => r,
        Err(e) => McpTestResult::failure(format!("{e:#}")),
    }
}

async fn test_inner(server: &McpServer) -> Result<McpTestResult> {
    let mut session = StdioSession::spawn(server).await?;
    let init = session.initialize().await?;
    let tools = session.list_tools_raw().await?;
    Ok(McpTestResult {
        ok: true,
        server_name: init.server_info.as_ref().and_then(|s| s.name.clone()),
        server_version: init.server_info.as_ref().and_then(|s| s.version.clone()),
        protocol_version: init.protocol_version,
        tools: tools
            .into_iter()
            .map(|t| McpTool {
                name: t.name,
                description: t.description,
            })
            .collect(),
        error: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_responses_requests_and_notifications() {
        assert_eq!(
            classify(&json!({ "jsonrpc": "2.0", "id": 7, "result": {} })),
            Incoming::Response(7)
        );
        assert_eq!(
            classify(&json!({ "jsonrpc": "2.0", "id": 8, "error": { "code": -1, "message": "x" } })),
            Incoming::Response(8)
        );
        assert_eq!(
            classify(&json!({ "jsonrpc": "2.0", "id": "srv-1", "method": "ping" })),
            Incoming::Request { id: json!("srv-1"), method: "ping".into() }
        );
        assert_eq!(
            classify(&json!({ "jsonrpc": "2.0", "method": "notifications/progress", "params": {} })),
            Incoming::Notification
        );
        assert_eq!(
            classify(&json!({
                "jsonrpc": "2.0",
                "method": "notifications/progress",
                "params": { "progressToken": 4, "progress": 1 },
            })),
            Incoming::Progress(4)
        );
        // A response whose id isn't one of our integers can't be paired.
        assert_eq!(
            classify(&json!({ "jsonrpc": "2.0", "id": "abc", "result": {} })),
            Incoming::Other
        );
        assert_eq!(classify(&json!({ "hello": "world" })), Incoming::Other);
    }

    #[test]
    fn server_requests_get_answered_or_refused() {
        let ping = server_request_reply("ping", json!(3));
        assert_eq!(ping["id"], json!(3));
        assert!(ping.get("result").is_some());
        let roots = server_request_reply("roots/list", json!("r"));
        assert_eq!(roots["result"]["roots"], json!([]));
        let other = server_request_reply("sampling/createMessage", json!(9));
        assert_eq!(other["error"]["code"], json!(-32601));
        assert_eq!(other["id"], json!(9));
    }

    #[tokio::test]
    async fn read_line_capped_splits_on_newline_and_reports_eof() {
        let data: &[u8] = b"first\nsecond line\nlast-no-newline";
        let mut reader = BufReader::new(data);
        let mut buf = Vec::new();
        assert_eq!(read_line_capped(&mut reader, &mut buf, 1024).await.unwrap(), LineRead::Line);
        assert_eq!(buf, b"first\n");
        buf.clear();
        assert_eq!(read_line_capped(&mut reader, &mut buf, 1024).await.unwrap(), LineRead::Line);
        assert_eq!(buf, b"second line\n");
        buf.clear();
        assert_eq!(read_line_capped(&mut reader, &mut buf, 1024).await.unwrap(), LineRead::Line);
        assert_eq!(buf, b"last-no-newline");
        buf.clear();
        assert_eq!(read_line_capped(&mut reader, &mut buf, 1024).await.unwrap(), LineRead::Eof);
    }

    /// A stdio row running `command` with `args`, for the process tests.
    fn script_server(command: String, args: Vec<String>) -> McpServer {
        McpServer {
            id: "tree-test".into(),
            name: "tree-test".into(),
            transport: "stdio".into(),
            url: String::new(),
            headers_json: None,
            command: Some(command),
            args_json: Some(serde_json::to_string(&args).unwrap()),
            env_json: None,
            auto_approve: false,
            allowed_tools_json: None,
            enabled: true,
            created_at: 0,
            updated_at: 0,
        }
    }

    /// Stopping a server that ignores its closed stdin stops what it
    /// started. The script leaves a grandchild behind that writes a marker
    /// after ~5 s, while the direct child just waits; the session is dropped
    /// long before, and the grace period runs out before the marker is due.
    /// Killing only the direct child — all `kill_on_drop` did — let the
    /// grandchild live on and write it.
    #[tokio::test]
    async fn dropping_a_session_stops_the_processes_it_started() {
        let dir = tempfile::TempDir::new().unwrap();
        let marker = dir.path().join("marker.txt");
        #[cfg(windows)]
        let (command, args) = {
            std::fs::write(
                dir.path().join("inner.cmd"),
                "@ping -n 6 127.0.0.1 >nul\r\n@echo x>\"%~dp0marker.txt\"\r\n",
            )
            .unwrap();
            let outer = dir.path().join("outer.cmd");
            std::fs::write(
                &outer,
                "@start \"\" /b cmd /d /c \"%~dp0inner.cmd\"\r\n@ping -n 30 127.0.0.1 >nul\r\n",
            )
            .unwrap();
            (outer.display().to_string(), Vec::<String>::new())
        };
        #[cfg(unix)]
        let (command, args) = (
            "sh".to_string(),
            vec![
                "-c".to_string(),
                format!("(sleep 5; touch '{}') & sleep 30", marker.display()),
            ],
        );

        let session = StdioSession::spawn(&script_server(command, args)).await.expect("spawn");
        // Give the grandchild time to start before the tree is stopped.
        tokio::time::sleep(Duration::from_millis(700)).await;
        drop(session);
        tokio::time::sleep(Duration::from_secs(7)).await;
        assert!(!marker.exists(), "a process the server started outlived it");
    }

    /// A server that exits once its stdin closes has shut down properly, and
    /// what it chose to leave running — a browser it opened to sign in — is
    /// released rather than killed with it.
    #[tokio::test]
    async fn a_server_that_exits_on_its_own_keeps_what_it_left_running() {
        let dir = tempfile::TempDir::new().unwrap();
        let marker = dir.path().join("marker.txt");
        #[cfg(windows)]
        let (command, args) = {
            std::fs::write(
                dir.path().join("inner.cmd"),
                "@ping -n 3 127.0.0.1 >nul\r\n@echo x>\"%~dp0marker.txt\"\r\n",
            )
            .unwrap();
            let outer = dir.path().join("outer.cmd");
            // `set /p` returns as soon as stdin reaches end-of-file.
            std::fs::write(
                &outer,
                "@start \"\" /b cmd /d /c \"%~dp0inner.cmd\"\r\n@set /p _=\r\n",
            )
            .unwrap();
            (outer.display().to_string(), Vec::<String>::new())
        };
        #[cfg(unix)]
        let (command, args) = (
            "sh".to_string(),
            vec![
                "-c".to_string(),
                format!("(sleep 2; touch '{}') & read _; exit 0", marker.display()),
            ],
        );

        let session = StdioSession::spawn(&script_server(command, args)).await.expect("spawn");
        tokio::time::sleep(Duration::from_millis(700)).await;
        drop(session);
        tokio::time::sleep(Duration::from_secs(4)).await;
        assert!(marker.exists(), "what the server left running was killed");
    }

    /// What the child started outside its job — the Microsoft Store's
    /// Python starts everything that way — is found by parent id and
    /// stopped with the tree. Here `ping` starts before the tree is adopted,
    /// so it isn't in the job either.
    #[cfg(windows)]
    #[tokio::test]
    async fn what_the_child_started_outside_its_job_is_stopped_with_the_tree() {
        use tokio::io::AsyncBufReadExt as _;
        let mut child = Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "(Start-Process ping -ArgumentList '-n','60','127.0.0.1' -NoNewWindow -PassThru).Id; Start-Sleep 60",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .kill_on_drop(true)
            .spawn()
            .expect("spawn powershell");
        // `ping` writes to the same pipe; its id is the line that's a number.
        let mut out = tokio::io::BufReader::new(child.stdout.take().unwrap());
        let mut ping = None;
        while ping.is_none() {
            let mut line = String::new();
            assert!(out.read_line(&mut line).await.unwrap() > 0, "no process id");
            ping = line.trim().parse::<u32>().ok();
        }
        let ping = ping.unwrap();

        drop(ProcessTree::adopt(&child));
        let running = |pid: u32| parent_ids().unwrap().iter().any(|&(p, _)| p == pid);
        let mut gone = false;
        for _ in 0..50 {
            if !running(ping) {
                gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(gone, "process {ping}, started outside the job, outlived the tree");
    }

    /// A process whose parent exited before the tree stopped — `start /b`
    /// from a `cmd` that then ends — is still found through that parent, held
    /// by `track` while it ran. Outside the job (started before it), like
    /// what the Store's Python starts.
    #[cfg(windows)]
    #[tokio::test]
    async fn an_orphan_is_found_through_a_parent_held_while_it_ran() {
        use tokio::io::AsyncBufReadExt as _;
        let mut child = Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "(Start-Process cmd -ArgumentList '/d','/c','ping -n 2 127.0.0.1 >nul & start /b ping -n 60 127.0.0.1 >nul & ping -n 2 127.0.0.1 >nul' -NoNewWindow -PassThru).Id; Start-Sleep 60",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .kill_on_drop(true)
            .spawn()
            .expect("spawn powershell");
        let mut out = tokio::io::BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        assert!(out.read_line(&mut line).await.unwrap() > 0, "no process id");
        let cmd: u32 = line.trim().parse().expect("cmd's id");

        // Held while `cmd` still runs, before it starts the long `ping`.
        let mut tree = ProcessTree::adopt(&child);
        tree.track();
        let running = |pid: u32| parent_ids().unwrap().iter().any(|&(p, _)| p == pid);
        for _ in 0..100 {
            if !running(cmd) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(!running(cmd), "cmd didn't finish");
        let orphans: Vec<u32> =
            parent_ids().unwrap().iter().filter(|&&(_, ppid)| ppid == cmd).map(|&(pid, _)| pid).collect();
        assert_eq!(orphans.len(), 1, "the long ping, left behind by cmd");

        drop(tree);
        let mut gone = false;
        for _ in 0..50 {
            if !running(orphans[0]) {
                gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(gone, "process {}, left by an exited parent, outlived the tree", orphans[0]);
    }

    /// One missed reply is a slow server; two in a row is a hung one, which
    /// the pool then starts afresh instead of waiting out every call on it.
    #[tokio::test]
    async fn a_server_that_misses_two_replies_in_a_row_is_hung() {
        // Runs, reads nothing, says nothing.
        #[cfg(windows)]
        let (command, args) = (
            "cmd".to_string(),
            vec!["/d".into(), "/c".into(), "ping -n 30 127.0.0.1 >nul".into()],
        );
        #[cfg(unix)]
        let (command, args) = ("sh".to_string(), vec!["-c".into(), "sleep 30".into()]);

        let mut session = StdioSession::spawn(&script_server(command, args)).await.expect("spawn");
        let quick = Duration::from_millis(300);
        let e = session.request("tools/list", None, quick).await.expect_err("no reply");
        assert!(is_reply_timeout(&e), "{e:#}");
        assert!(!session.is_hung(), "one late reply is no reason to restart it");
        session.request("tools/list", None, quick).await.expect_err("no reply");
        assert!(session.is_hung());
        assert!(session.is_alive(), "hung, not exited");
    }

    /// A server that stops reading its stdin can't hold a request — and with
    /// it the pool's slot for the server — forever: the write gives up at the
    /// request's timeout, the request counts as never sent, and the line left
    /// half-written in the pipe ends the session.
    #[tokio::test]
    async fn a_request_the_server_never_reads_times_out_and_ends_the_session() {
        // Runs, reads nothing.
        #[cfg(windows)]
        let (command, args) = (
            "cmd".to_string(),
            vec!["/d".into(), "/c".into(), "ping -n 30 127.0.0.1 >nul".into()],
        );
        #[cfg(unix)]
        let (command, args) = ("sh".to_string(), vec!["-c".into(), "sleep 30".into()]);

        let mut session = StdioSession::spawn(&script_server(command, args)).await.expect("spawn");
        // Far more than a pipe holds.
        let pad = "x".repeat(3 * 1024 * 1024);
        let e = session
            .request("tools/list", Some(json!({ "pad": pad })), Duration::from_millis(500))
            .await
            .expect_err("nobody reads it");
        assert!(super::super::client::is_pre_execution(&e), "{e:#}");
        assert!(format!("{e:#}").contains("isn't reading its input"), "{e:#}");
        assert!(session.is_hung(), "a half-written line ends the session");
    }

    /// A tool call that reports progress outlives its timeout for as long as
    /// the reports keep coming. The server answers after ~3 s, reporting
    /// progress about once a second; with a 1.8 s timeout the call only
    /// succeeds if each report moves the deadline.
    #[tokio::test]
    async fn progress_on_a_tool_call_keeps_it_from_timing_out() {
        let progress = r#"{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":1,"progress":1}}"#;
        let reply = r#"{"jsonrpc":"2.0","id":1,"result":{"content":[]}}"#;
        #[cfg(windows)]
        let dir = tempfile::TempDir::new().unwrap();
        #[cfg(windows)]
        let (command, args) = {
            let tick = format!("@echo {progress}\r\n@ping -n 2 127.0.0.1 >nul\r\n");
            let script = dir.path().join("server.cmd");
            std::fs::write(
                &script,
                format!("@set /p _=\r\n{tick}{tick}{tick}@echo {reply}\r\n@ping -n 10 127.0.0.1 >nul\r\n"),
            )
            .unwrap();
            (script.display().to_string(), Vec::<String>::new())
        };
        #[cfg(unix)]
        let (command, args) = (
            "sh".to_string(),
            vec![
                "-c".to_string(),
                format!(
                    "read _; for i in 1 2 3; do printf '%s\\n' '{progress}'; sleep 1; done; \
                     printf '%s\\n' '{reply}'; sleep 10"
                ),
            ],
        );

        let mut session = StdioSession::spawn(&script_server(command, args)).await.expect("spawn");
        let resp = session
            .request(
                "tools/call",
                Some(json!({ "name": "slow", "arguments": {} })),
                Duration::from_millis(1800),
            )
            .await
            .expect("progress kept the call alive");
        assert!(resp.result.is_some());
    }

    /// A server that pages its catalogue has every page read, not just the
    /// first.
    #[tokio::test]
    async fn tools_list_follows_the_next_cursor() {
        let first = r#"{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"a"}],"nextCursor":"p2"}}"#;
        let second = r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"b"}]}}"#;
        #[cfg(windows)]
        let dir = tempfile::TempDir::new().unwrap();
        #[cfg(windows)]
        let (command, args) = {
            let script = dir.path().join("server.cmd");
            std::fs::write(
                &script,
                format!(
                    "@set /p _=\r\n@echo {first}\r\n@set /p _=\r\n@echo {second}\r\n\
                     @ping -n 10 127.0.0.1 >nul\r\n"
                ),
            )
            .unwrap();
            (script.display().to_string(), Vec::<String>::new())
        };
        #[cfg(unix)]
        let (command, args) = (
            "sh".to_string(),
            vec![
                "-c".to_string(),
                format!("read _; printf '%s\\n' '{first}'; read _; printf '%s\\n' '{second}'; sleep 10"),
            ],
        );

        let mut session = StdioSession::spawn(&script_server(command, args)).await.expect("spawn");
        let names: Vec<String> = session
            .list_tools_raw()
            .await
            .expect("both pages")
            .into_iter()
            .map(|t| t.name)
            .collect();
        assert_eq!(names, ["a", "b"]);
    }

    /// A reply Loach can't parse fails its call as unreadable — not as a
    /// server that exited, which got a running server stopped.
    #[tokio::test]
    async fn a_malformed_reply_reaches_its_request() {
        let reply = r#"{"jsonrpc":"2.0","id":1,"error":"boom"}"#;
        #[cfg(windows)]
        let dir = tempfile::TempDir::new().unwrap();
        #[cfg(windows)]
        let (command, args) = {
            // `set /p` takes our request off stdin before the reply goes out.
            let script = dir.path().join("server.cmd");
            std::fs::write(&script, format!("@set /p _=\r\n@echo {reply}\r\n@ping -n 10 127.0.0.1 >nul\r\n"))
                .unwrap();
            (script.display().to_string(), Vec::<String>::new())
        };
        #[cfg(unix)]
        let (command, args) = (
            "sh".to_string(),
            vec!["-c".to_string(), format!("read _; printf '%s\\n' '{reply}'; sleep 10")],
        );

        let mut session = StdioSession::spawn(&script_server(command, args)).await.expect("spawn");
        let e = session
            .request("tools/list", None, Duration::from_secs(10))
            .await
            .expect_err("the reply is malformed");
        assert!(is_unreadable_reply(&e), "{e:#}");
        assert!(format!("{e:#}").contains("valid JSON-RPC response"), "{e:#}");
        assert!(session.is_alive());
    }

    #[test]
    fn a_reply_timeout_is_recognised_through_its_context() {
        let e = anyhow::Error::new(ReplyTimeout).context("MCP server `x` did not reply");
        assert!(is_reply_timeout(&e));
        assert!(format!("{e:#}").contains("did not reply"));
        assert!(!is_reply_timeout(&anyhow!("process has exited")));
    }

    /// Whatever a shell's startup files print around the dump is ignored;
    /// only the `PATH=` line between the marks counts.
    #[test]
    fn path_is_read_from_between_the_marks() {
        let out = format!(
            "Welcome back!\nPATH=/decoy\n{ENV_MARK}HOME=/home/u\nPATH=/opt/homebrew/bin:/usr/bin\n\
             SHELL=/bin/zsh\n{ENV_MARK}bye\n"
        );
        assert_eq!(path_from_env_dump(&out).as_deref(), Some("/opt/homebrew/bin:/usr/bin"));
        assert_eq!(path_from_env_dump("no marks, PATH=/usr/bin"), None);
        assert_eq!(path_from_env_dump(&format!("{ENV_MARK}HOME=/h\n{ENV_MARK}")), None);
    }

    /// The shell's PATH leads; Loach's own entries follow, without repeats.
    #[test]
    fn merged_path_puts_the_shell_first_without_duplicates() {
        let join = |d: &[&str]| std::env::join_paths(d).unwrap();
        let merged = merge_paths(&join(&["/opt/homebrew/bin", "/usr/bin"]), Some(&join(&["/usr/bin", "/bin"])));
        assert_eq!(merged, join(&["/opt/homebrew/bin", "/usr/bin", "/bin"]));
        assert_eq!(merge_paths(&join(&["/a"]), None), join(&["/a"]));
    }

    /// In Loach's own session, a bash started from a terminal with
    /// `loach &` stopped the whole app.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_login_shell_gets_a_session_of_its_own() {
        let child = login_shell("/bin/sh".as_ref(), "sleep 5").spawn().unwrap();
        let pid = child.id().unwrap() as libc::pid_t;
        // SAFETY: only asks about a process, which is still running.
        assert_eq!(unsafe { libc::getsid(pid) }, pid);
    }

    #[tokio::test]
    async fn read_line_capped_skips_an_oversized_line_and_keeps_reading() {
        // One reply far past the cap, then an ordinary one: the big line is
        // dropped without being buffered, and the stream stays in step.
        let big = format!("{{\"jsonrpc\":\"2.0\",\"result\":\"{}\",\"id\":7}}\n", "x".repeat(20_000));
        let data = format!("{big}{{\"jsonrpc\":\"2.0\",\"id\":8,\"result\":{{}}}}\n");
        let mut reader = BufReader::with_capacity(512, data.as_bytes());
        let mut buf = Vec::new();
        match read_line_capped(&mut reader, &mut buf, 1024).await.unwrap() {
            LineRead::TooLong { head, tail } => {
                assert!(head.len() <= ID_SEARCH_BYTES && tail.len() <= ID_SEARCH_BYTES);
                assert_eq!(reply_id(&head, &tail), Some(7));
            }
            other => panic!("expected TooLong, got {other:?}"),
        }
        assert!(buf.is_empty(), "the oversized line was buffered");
        assert_eq!(read_line_capped(&mut reader, &mut buf, 1024).await.unwrap(), LineRead::Line);
        assert!(String::from_utf8_lossy(&buf).contains("\"id\":8"));
    }

    /// The object's own id, not one nested in its result — at whichever end
    /// the server wrote it.
    #[test]
    fn reply_id_prefers_the_ids_at_the_ends() {
        assert_eq!(reply_id(b"{\"jsonrpc\":\"2.0\",\"id\": 12,\"result\":{", b"...]}}"), Some(12));
        assert_eq!(
            reply_id(b"{\"result\":{\"content\":[{\"id\":99", b"...}]},\"id\":3}\n"),
            Some(3)
        );
        assert_eq!(reply_id(b"{\"result\":\"x", b"xxx\"}"), None);
    }

    #[cfg(windows)]
    #[test]
    fn resolve_program_leaves_paths_and_extensions_alone() {
        assert_eq!(resolve_program("node.exe"), std::ffi::OsString::from("node.exe"));
        assert_eq!(
            resolve_program(r"C:\tools\server"),
            std::ffi::OsString::from(r"C:\tools\server")
        );
        // A bare name that exists nowhere on PATH is passed through so the
        // spawn error names what the user typed.
        assert_eq!(
            resolve_program("definitely-not-a-real-program-xyz"),
            std::ffi::OsString::from("definitely-not-a-real-program-xyz")
        );
    }
}
