//! Workspace filesystem tools — the model's read/write access to one
//! directory the user picked for the current chat.
//!
//! Unlike every other built-in, these are *not* pure functions of their
//! arguments: each one is resolved against the chat's workspace root
//! (`sessions.workspace_root`), which is why [`super::builtin::Dispatch`]
//! carries a `Workspace` variant. No root on the session means the tools
//! are never even offered to the model.
//!
//! Eight tools, in two groups. `list_directory`, `find_files`, `read_file`
//! and `search_files` only look; `write_file`, `edit_file`, `move_file` and
//! `delete_file` change the user's files and go through the per-call
//! approval prompt ([`requires_approval`]). There is deliberately no shell
//! and no recursive delete: every approved call touches one file, or one
//! empty directory, so the blast radius of a mistaken "Allow" is bounded.
//!
//! ## The sandbox
//!
//! Everything funnels through [`resolve_read`] / [`resolve_target`] /
//! [`resolve_entry`], which are the only places a model-supplied string
//! becomes a path. All three:
//!
//!   1. reject absolute paths, drive-qualified paths (`C:foo`), any `..`
//!      component, and names Windows would misread (`a.txt:stream`, `CON`,
//!      `name.`) *before* touching the filesystem,
//!   2. canonicalize, so symlinks are resolved rather than trusted, and
//!   3. re-check the canonical result is still under the canonical root.
//!
//! Step 3 is the one that matters: a symlink inside the workspace pointing
//! at `/etc` canonicalizes to `/etc`, fails the prefix check, and is
//! refused. Step 1 alone would not catch it. A link whose target doesn't
//! exist can't be canonicalized at all, and is refused too — writing
//! through it would create that target, wherever it points.
//!
//! Files are read and written in their own text encoding, not assumed to
//! be UTF-8 — see [`encoding`].
//!
//! The root handed to every dispatcher is canonical — `commands::chat_stream`
//! canonicalizes the stored path each turn — so the prefix comparison is
//! canonical-vs-canonical on both sides. On Windows that means both carry
//! the `\\?\` verbatim prefix and `starts_with` compares whole components
//! rather than raw strings. That prefix is an implementation detail of the
//! check, though, not something a person should read: [`display_path`]
//! strips it for anything shown to the user or the model.

use super::{err, ok};
use std::fs;
use std::io::Read as _;
use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

use crate::mcp::McpCallResult;

mod encoding;
use encoding::TextEncoding;

pub const LIST_DIRECTORY: &str = "list_directory";
pub const FIND_FILES: &str = "find_files";
pub const READ_FILE: &str = "read_file";
pub const SEARCH_FILES: &str = "search_files";
pub const WRITE_FILE: &str = "write_file";
pub const EDIT_FILE: &str = "edit_file";
pub const MOVE_FILE: &str = "move_file";
pub const DELETE_FILE: &str = "delete_file";

/// Single settings toggle for the whole group. The eight tools are one
/// capability from the user's point of view ("let the model work in a
/// folder"), and splitting them into eight switches would let someone
/// enable `write_file` while disabling `read_file` — a combination with
/// no sensible use.
///
/// Singular `_tool_enabled` despite covering eight tools: that suffix is how
/// `tests/settingsAllowlist.test.ts` recognises a key as registry-owned
/// rather than one needing a hand-written `WRITABLE_SETTING_KEYS` entry.
pub const SETTING_KEY: &str = "workspace_tool_enabled";

/// Tools that mutate the workspace. These are the ones
/// [`crate::mcp::needs_approval`] parks on the consent prompt: reads are
/// bounded by the sandbox and can only surface what is already inside a
/// directory the user deliberately picked, but a write, move or delete
/// changes their files, so it gets an explicit yes with the path and
/// payload on screen.
pub fn requires_approval(name: &str) -> bool {
    matches!(name, WRITE_FILE | EDIT_FILE | MOVE_FILE | DELETE_FILE)
}

/// Largest file `read_file` will open at all. Anything bigger is almost
/// certainly a log, a fixture or a bundle, and `search_files` is the right
/// tool for those; refusing up front also means the whole file can be held
/// in memory for line-based paging without a second thought.
const MAX_READ_FILE_BYTES: u64 = 4 * 1024 * 1024;
/// Budget for one `read_file` response. Kept under the per-result cap the
/// provider loop applies to every tool result, so the paging trailer this
/// tool writes — which names the exact `start_line` to continue from — is
/// what the model sees, rather than the generic "result truncated" note
/// that would replace it if the response were allowed to run past the cap.
const MAX_READ_OUTPUT_BYTES: usize = crate::providers::MAX_TOOL_RESULT_BYTES - 4 * 1024;
/// Longest single line echoed back before it is clipped. Minified bundles
/// and data files have lines far longer than any model needs to see.
const MAX_LINE_CHARS: usize = 2_000;
/// Ceiling on a single `write_file` payload. A model emitting more than a
/// megabyte into one file is malfunctioning, not authoring.
const MAX_WRITE_BYTES: usize = 1024 * 1024;
const MAX_LIST_ENTRIES: usize = 500;
const MAX_FIND_RESULTS: usize = 200;
/// Patterns one `find_files` pattern may stand for, its `{a,b}` written out.
const MAX_GLOBS: usize = 100;
/// Directory entries `find_files` and `search_files` will look at before
/// giving up. Bounds the wall-clock on a huge tree so the call answers with
/// a hint instead of tripping the 20 s built-in timeout — for a search whose
/// `extensions` match nothing, counting files read alone never stopped it.
const MAX_FIND_VISITED: usize = 50_000;
const MAX_SEARCH_MATCHES: usize = 100;
/// Files opened during one `search_files` call. Bounds the wall-clock so a
/// search can't eat the 20 s built-in timeout on a large tree.
const MAX_SEARCH_FILES: usize = 2_000;
const MAX_DEPTH: u32 = 8;
/// Appended when a walk reached [`MAX_DEPTH`] with more below it, so "no
/// match" isn't read as "not there".
const DEPTH_NOTE: &str = "[directories more than 8 levels below the search path weren't \
                          searched — pass one of them as `path` to look inside]";

/// Whether a walk stopped above this entry's contents: a directory at the
/// depth limit that isn't empty.
fn cut_by_depth(entry: &walkdir::DirEntry) -> bool {
    entry.depth() == MAX_DEPTH as usize
        && entry.file_type().is_dir()
        && fs::read_dir(entry.path()).is_ok_and(|mut d| d.next().is_some())
}
/// Largest file `search_files` will open. Checked against the directory
/// entry's size *before* the file is read, so a multi-gigabyte log in the
/// tree costs a stat, not an allocation.
const MAX_SEARCH_FILE_BYTES: u64 = 512 * 1024;
/// The same when `path` names one file: `read_file` sends the model here for
/// the ones too big for it. As the `table` tool reads.
const MAX_NAMED_SEARCH_BYTES: u64 = 20 * 1024 * 1024;

/// Project instructions files, in the order they're looked for at the
/// workspace root; the first usable one is read on every turn and appended
/// to the system prompt — the project's own notes on how to work in the
/// tree. Loach's own `LOACHFILE.md` wins; a project without one falls back
/// to the file it already keeps for Claude Code (`CLAUDE.md`) or Codex
/// (`AGENTS.md`), so it needn't keep a third copy — unless the user has
/// switched that off ([`INSTRUCTIONS_FALLBACK_SETTING_KEY`]).
pub const INSTRUCTIONS_FILES: [&str; 3] = ["LOACHFILE.md", "CLAUDE.md", "AGENTS.md"];
/// Settings → Tools → Workspace files → "Use CLAUDE.md or AGENTS.md". On
/// unless set to `"false"`, so an install that never touched it falls back.
pub const INSTRUCTIONS_FALLBACK_SETTING_KEY: &str = "workspace_instructions_fallback";
/// How much of an instructions file reaches the prompt. The same cap as a
/// tool result: past this the file is a document rather than instructions,
/// and local models follow short instruction files far better anyway.
const MAX_INSTRUCTIONS_BYTES: usize = crate::providers::MAX_TOOL_RESULT_BYTES;

/// The workspace's project instructions and the file they came from.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct WorkspaceInstructions {
    /// One of [`INSTRUCTIONS_FILES`].
    pub file: &'static str,
    pub text: String,
}

/// Directories skipped when *walking* (`list_directory`, `find_files`,
/// `search_files`). Naming one explicitly still works — the user may well
/// want `read_file(".git/config")` or `search_files` inside `target/` —
/// this only stops a walk from drowning in dependency and build output.
const SKIPPED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    ".svelte-kit",
    ".cache",
    ".idea",
    ".gradle",
];

// ---------------------------------------------------------------------------
// Sandbox
// ---------------------------------------------------------------------------

/// Vet the *shape* of a model-supplied relative path before it is joined
/// to anything. Returns the cleaned relative path.
///
/// Rejects absolute paths, Windows drive/root prefixes, `..`, and names the
/// tools can't safely use ([`unusable_name`]). The `..`
/// check is not the security boundary on its own (the canonical prefix
/// check below is), but rejecting it here produces a message the model can
/// act on instead of a confusing "outside the workspace" after the fact.
fn vet_relative(rel: &str) -> Result<PathBuf, String> {
    let trimmed = rel.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(PathBuf::new());
    }
    let p = Path::new(trimmed);
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::Normal(part) => {
                if let Some(why) = unusable_name(part) {
                    return Err(format!(
                        "`{}` {why}. Pick a different name.",
                        display_rel(rel)
                    ));
                }
                out.push(part)
            }
            // `./foo` is harmless — drop the segment and carry on.
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(format!(
                    "`{rel}` contains `..`. Paths must stay inside the workspace; \
                     pass a path relative to the workspace root."
                ))
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(format!(
                    "`{rel}` is an absolute path. Pass a path relative to the \
                     workspace root instead (e.g. `src/main.rs`)."
                ))
            }
        }
    }
    Ok(out)
}

/// A character an approval — the consent dialog for a stdio MCP server, a
/// card naming a file — can't show faithfully: control characters (a NUL
/// truncates what the OS runs; a newline fakes a line break), and invisible
/// or text-reordering Unicode — zero-width spaces, bidi overrides — that
/// makes the text on screen differ from what runs or is written.
pub(crate) fn unreviewable_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{00AD}'
                | '\u{034F}'
                | '\u{061C}'
                | '\u{115F}'
                | '\u{1160}'
                | '\u{180E}'
                | '\u{200B}'..='\u{200F}'
                // Line and paragraph separators: dialogs render them as
                // line breaks.
                | '\u{2028}'..='\u{202E}'
                | '\u{2060}'..='\u{206F}'
                | '\u{3164}'
                // Variation selectors.
                | '\u{FE00}'..='\u{FE0F}'
                | '\u{FEFF}'
                | '\u{FFA0}'
                | '\u{FFF9}'..='\u{FFFB}'
                // Tag characters, and the supplementary variation selectors.
                | '\u{E0000}'..='\u{E007F}'
                | '\u{E0100}'..='\u{E01EF}'
        )
}

/// Why `part` can't be a name the tools open or create, or `None` when it's
/// fine.
///
/// Everywhere: any [`unreviewable_char`] — control characters, the bidi
/// controls that reorder how text is displayed (`\u{202E}` turns `txt.exe`
/// into what reads as `exe.txt` on the approval card), and invisible ones:
/// `src/main\u{200B}.rs` is a lookalike beside `main.rs`, created unseen
/// under a standing grant, and HFS+ ignores some of them in names, so
/// `.g\u{200C}it` *is* `.git` there. (Emoji written with a joiner or a
/// variation selector are refused with them.)
///
/// On Windows, three more, because the root is a `\\?\` path and that
/// prefix switches off Win32's own name checks:
///   - a `:` — `a.txt:x` is a hidden data stream on `a.txt` (and
///     `setup.exe:Zone.Identifier` is the mark-of-the-web), while in
///     `x/C:foo` the component parses as a drive-relative path that
///     `PathBuf::push` lets replace everything before it, so the card and
///     the write would disagree about which file is meant;
///   - a reserved device name (`CON`, `nul.txt`, `COM1`), and
///   - a trailing dot or space — both are created literally through `\\?\`
///     and ordinary tools can't open or delete them afterwards.
fn unusable_name(part: &std::ffi::OsStr) -> Option<&'static str> {
    let name = part.to_string_lossy();
    if name.chars().any(unreviewable_char) {
        return Some("contains a control, invisible or text-direction character");
    }
    #[cfg(windows)]
    {
        if name.contains(':') {
            return Some("contains `:`, which Windows reads as a drive or a hidden data stream");
        }
        if name.ends_with('.') || name.ends_with(' ') {
            return Some("ends with a dot or a space, which Windows can't keep in a name");
        }
        // `nul.txt` and `NUL .tar.gz` are the device too: only the part
        // before the first dot counts, trailing spaces ignored.
        let stem = name.split('.').next().unwrap_or("").trim_end().to_uppercase();
        let numbered = |prefix: &str| {
            stem.strip_prefix(prefix).is_some_and(|n| {
                matches!(n, "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
            })
        };
        if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
            || numbered("COM")
            || numbered("LPT")
        {
            return Some("is a device name Windows reserves (CON, NUL, COM1, …)");
        }
    }
    None
}

/// Whether `name` has the shape of a Windows 8.3 short name: a `~` then a
/// digit, as in `PROGRA~1` or `IMPORT~1.MD`.
fn looks_like_short_name(name: &str) -> bool {
    name.as_bytes()
        .windows(2)
        .any(|w| w[0] == b'~' && w[1].is_ascii_digit())
}

/// Whether `requested` is a short name the disk knows by a different long
/// name, `on_disk`. A difference in case alone is the same name on the
/// case-insensitive filesystems that have short names.
fn is_short_name_alias(requested: &str, on_disk: &str) -> bool {
    looks_like_short_name(requested) && requested.to_lowercase() != on_disk.to_lowercase()
}

/// Refuse a path that reaches an entry through its 8.3 short name. Windows
/// opens `IMPORT~1.MD` as `important-notes.md`, so the approval card, which
/// shows the path as the model wrote it, would name a different file from
/// the one changed. Run once a resolver's own prefix checks have passed.
/// Only components shaped like a short name are looked up, so an ordinary
/// path costs nothing extra; a link is left alone, since its canonical name
/// is its target's.
fn refuse_short_names(root: &Path, vetted: &Path, rel: &str) -> Result<(), String> {
    let mut walked = root.to_path_buf();
    for part in vetted.iter() {
        walked.push(part);
        let requested = part.to_string_lossy();
        if !looks_like_short_name(&requested)
            || fs::symlink_metadata(&walked).map_or(true, |m| m.file_type().is_symlink())
        {
            continue;
        }
        let on_disk = walked.canonicalize().ok();
        if let Some(name) = on_disk.as_deref().and_then(Path::file_name) {
            if is_short_name_alias(&requested, &name.to_string_lossy()) {
                // Deliberately not naming the long name: only the resolved
                // path was prefix-checked, not every step of this walk.
                return Err(format!(
                    "`{}` reaches `{requested}` by its Windows short (8.3) name, which \
                     stands for a longer one. Use the full name (list_directory shows \
                     it), so the approval names the file that will actually change.",
                    display_rel(rel)
                ));
            }
        }
    }
    Ok(())
}

/// Confirm `candidate` — already canonical — sits inside `root`.
fn ensure_inside(root: &Path, candidate: &Path, rel: &str) -> Result<(), String> {
    if candidate.starts_with(root) {
        return Ok(());
    }
    // Deliberately does not echo the resolved path: on a symlink escape it
    // would disclose a location outside the workspace to the model.
    Err(format!(
        "`{rel}` resolves outside the workspace (it is, or goes through, a \
         link that leaves the root). Refused."
    ))
}

/// Resolve a path that must already exist.
pub(crate) fn resolve_read(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let vetted = vet_relative(rel)?;
    let joined = root.join(&vetted);
    let canon = joined
        .canonicalize()
        .map_err(|e| format!("`{}` is not readable: {e}", display_rel(rel)))?;
    ensure_inside(root, &canon, rel)?;
    refuse_short_names(root, &vetted, rel)?;
    Ok(canon)
}

/// Resolve a path that may not exist yet — the target of a write, or the
/// destination of a move.
///
/// The target itself can't be canonicalized (it may not be there), so we
/// canonicalize the deepest ancestor that *does* exist, prefix-check that,
/// and re-append the remaining components. Those components came out of
/// [`vet_relative`], so every one is `Normal` — no `..`, no root — and
/// appending them to an in-root canonical base therefore cannot leave the
/// root.
///
/// "Doesn't exist" has to mean *nothing* is there. A link whose target is
/// missing fails to canonicalize exactly like an absent name, but a write
/// through it creates that target — possibly far outside the root — so a
/// component that fails to resolve while still having an entry of its own
/// is refused, not treated as new.
fn resolve_target(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let vetted = vet_relative(rel)?;
    if vetted.as_os_str().is_empty() {
        return Err(
            "the path must name something inside the workspace, not the workspace root itself"
                .into(),
        );
    }

    // Walk down from the root through the components that already exist.
    let mut base = root
        .canonicalize()
        .map_err(|e| format!("the workspace root is no longer readable: {e}"))?;
    let mut remaining: Vec<&std::ffi::OsStr> = Vec::new();
    let mut descending = true;
    for part in vetted.iter() {
        if descending {
            let next = base.join(part);
            match next.canonicalize() {
                Ok(canon) => {
                    // Check every step, not just the last: a symlink halfway
                    // down is the escape we care about.
                    ensure_inside(root, &canon, rel)?;
                    base = canon;
                    continue;
                }
                Err(_) if fs::symlink_metadata(&next).is_err() => descending = false,
                // Deliberately silent about where the link points, for the
                // same reason as `ensure_inside`.
                Err(_) => {
                    return Err(format!(
                        "`{}` is, or goes through, a link that doesn't resolve (its \
                         target is missing or it loops). Refused: writing through it \
                         could create a file outside the workspace.",
                        display_rel(rel)
                    ))
                }
            }
        }
        remaining.push(part);
    }
    refuse_short_names(root, &vetted, rel)?;

    // `base` is canonical and inside the root; anything left over is a
    // plain name that doesn't exist yet. If everything existed, `base` is
    // the canonical target itself — a link inside the root that points
    // inside the root resolves to its real file, which is still the user's
    // directory and still theirs to change.
    let mut target = base;
    for part in &remaining {
        target.push(part);
    }
    Ok(target)
}

/// Resolve an existing entry that is about to be moved or deleted *as an
/// entry*: its directory is canonicalized and prefix-checked like any other
/// path, but the last component is not followed. A link is therefore the
/// link itself — deleting one removes the link and leaves what it points
/// at alone, wherever that is — while anything else resolves exactly as
/// [`resolve_read`] would. The empty path is the root, as there; callers
/// refuse it in their own words.
fn resolve_entry(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let vetted = vet_relative(rel)?;
    let (Some(parent), Some(name)) = (vetted.parent(), vetted.file_name()) else {
        return resolve_read(root, rel);
    };
    let unreadable = |e: std::io::Error| format!("`{}` is not readable: {e}", display_rel(rel));
    let dir = root.join(parent).canonicalize().map_err(unreadable)?;
    ensure_inside(root, &dir, rel)?;
    refuse_short_names(root, &vetted, rel)?;
    let entry = dir.join(name);
    let meta = fs::symlink_metadata(&entry).map_err(unreadable)?;
    if meta.file_type().is_symlink() {
        return Ok(entry);
    }
    // Canonical for everything else, so the name carries its on-disk case.
    entry.canonicalize().map_err(unreadable)
}

/// Resolve a file to create or overwrite.
fn resolve_write(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let target = resolve_target(root, rel)?;
    if target.is_dir() {
        return Err(format!(
            "`{}` is a directory, not a file",
            display_rel(rel)
        ));
    }
    Ok(target)
}

/// `Some(reason)` when `path` exists but is neither a regular file nor a
/// directory — a FIFO, socket or device node. Opening a FIFO waits for a
/// writer that may never come, so a call would hang until its timeout and
/// leave the thread blocked behind it.
fn not_a_regular_file(path: &Path, rel: &str) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    (!meta.is_file() && !meta.is_dir())
        .then(|| format!("`{}` is not a regular file", display_rel(rel)))
}

/// Normalise a path for messages so Windows and POSIX read the same.
fn display_rel(rel: &str) -> String {
    rel.replace('\\', "/")
}

/// Path of `p` relative to `root`, in forward-slash form. Used for every
/// path we hand back to the model so it never learns where the workspace
/// sits on disk.
fn rel_display(root: &Path, p: &Path) -> String {
    p.strip_prefix(root)
        .unwrap_or(p)
        .to_string_lossy()
        .replace('\\', "/")
}

/// An absolute path as a person should read it. On Windows `canonicalize`
/// yields the verbatim form (`\\?\C:\Users\…`); that prefix is right for
/// the sandbox's component comparison but wrong for a tooltip or a system
/// prompt, where it just looks broken. `dunce` strips it only when the
/// result is guaranteed to mean the same path — a verbatim UNC share
/// (`\\?\UNC\server\…`) or an over-long path stays as it is — and other
/// platforms pass through unchanged.
pub fn display_path(p: &Path) -> String {
    dunce::simplified(p).to_string_lossy().into_owned()
}

// ---------------------------------------------------------------------------
// Line endings
// ---------------------------------------------------------------------------

/// The line ending a file mostly uses — by count, not by its first line,
/// which in a mixed file can be the odd one out. Ties, and files with no
/// line break at all, count as LF.
fn line_ending_of(text: &str) -> &'static str {
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count() - crlf;
    if crlf > lf {
        "\r\n"
    } else {
        "\n"
    }
}

/// `text` with every CRLF folded to LF, remembering where each fold was so
/// a position in the folded text can be mapped back to the original.
struct FoldedCrlf {
    text: String,
    /// Positions, in `text`, of the `\n`s that were a `\r\n`.
    folds: Vec<usize>,
}

impl FoldedCrlf {
    fn new(original: &str) -> Self {
        let mut folds = Vec::new();
        for (removed, (at, _)) in original.match_indices("\r\n").enumerate() {
            folds.push(at - removed);
        }
        Self {
            text: original.replace("\r\n", "\n"),
            folds,
        }
    }

    /// Where the character at `pos` in the folded text starts in the
    /// original — for a folded `\n`, at its `\r`, so a range never splits a
    /// CRLF pair. `text.len()` maps to the end of the original.
    fn original_at(&self, pos: usize) -> usize {
        pos + self.folds.partition_point(|&f| f < pos)
    }
}

/// Whether `needle` also occurs in `hay` overlapping the match at `first`
/// — the second match `match_indices` skips.
fn occurs_again(hay: &str, first: usize, needle: &str) -> bool {
    let Some(c) = hay[first..].chars().next() else {
        return false;
    };
    hay[first + c.len_utf8()..].contains(needle)
}

/// Bring `content` — which models almost always emit with bare `\n` — into
/// line with a CRLF file, so an overwrite on Windows doesn't flip a whole
/// file to LF. Content that already carries `\r\n` is left alone.
fn match_line_endings(existing_ending: &str, content: &str) -> String {
    if existing_ending == "\r\n" && !content.contains("\r\n") {
        content.replace('\n', "\r\n")
    } else {
        content.to_string()
    }
}

/// Text encoding and line ending of the file at `path`, judged from as much
/// of it as `read_file` and `edit_file` decode — all of it, up to
/// [`MAX_READ_FILE_BYTES`]. Sampling only the first 64 KiB took a
/// Windows-1250 file whose first accented letter came later for UTF-8 —
/// which read_file, decoding all of it, didn't — and the overwrite
/// converted it. Anything that can't be read, or reads as
/// binary, counts as plain UTF-8 with LF: the new content then goes to disk
/// exactly as given, and the write that follows reports any real error.
fn sniff_format(path: &Path) -> (TextEncoding, &'static str) {
    const PLAIN: (TextEncoding, &str) = (TextEncoding::Utf8 { bom: false }, "\n");
    let mut head = Vec::new();
    let read = fs::File::open(path)
        .and_then(|f| f.take(MAX_READ_FILE_BYTES).read_to_end(&mut head));
    if read.is_err() {
        return PLAIN;
    }
    let complete = (head.len() as u64) < MAX_READ_FILE_BYTES;
    match encoding::decode(&head, complete) {
        Some(d) => (d.encoding, line_ending_of(&d.text)),
        None => PLAIN,
    }
}

/// Encode a file's new text in the encoding it already has, or explain why
/// that isn't possible without losing characters.
fn encode_for(rel: &str, text: &str, enc: TextEncoding) -> Result<Vec<u8>, String> {
    encoding::encode(text, enc).map_err(|missing| {
        let shown: Vec<String> = missing.iter().map(|c| format!("`{c}`")).collect();
        format!(
            "`{}` is stored as {}, which has no way to write {}. Files keep their \
             existing encoding, so use characters it supports instead.",
            display_rel(rel),
            enc.name(),
            shown.join(", ")
        )
    })
}

/// What `edit_file` / `write_file` add to their result for a file that
/// isn't UTF-8, so the model knows its non-ASCII text went through a
/// conversion.
fn kept_encoding_note(enc: TextEncoding) -> String {
    if enc.is_utf8() {
        String::new()
    } else {
        format!(" Kept its {} encoding.", enc.name())
    }
}

/// Give `path` the contents `bytes` by writing a new file beside it and
/// renaming that over the target, rather than rewriting it in place.
///
/// In place, a hardlink wrote through: it canonicalizes to its name inside
/// the workspace, but its data is shared with every other name for the
/// same file — a pnpm or uv store outside the folder, say — and all of
/// them changed. The rename gives the workspace name a file of its own and
/// leaves the other links as they were. It also means a write that fails
/// halfway (disk full, a scanner holding the file) leaves the old contents
/// intact instead of a truncated file.
///
/// An existing file's permissions carry over (an executable script stays
/// executable), and a read-only one is refused, as an in-place write was.
/// On Unix the new file is its owner's alone until it has the old one's
/// owner, group and ACL ([`copy_access`]) and is written, so a `0600` `.env`
/// is never readable by others; where this user can't hand those over, as for
/// another user's file they may only write to, the old file is rewritten in
/// place after all ([`write_in_place`]). On Windows it gets the old one's ACL
/// before anything is written to it — see [`copy_dacl`].
pub fn replace_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);

    let existing = match fs::metadata(path) {
        Ok(m) => Some(m),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e),
    };
    // `readonly()` says only that no write bit is set at all. A root-owned
    // `0644` file (left by a container run) isn't "read-only", yet this user
    // can't write it — and the rename below needs only the folder's write
    // permission, so it replaced the file, now owned by the user. Asking the
    // OS to open it for writing (nothing truncated) answers as an in-place
    // write would. Only a refusal counts: a file busy elsewhere goes on.
    let not_writable = |m: &fs::Metadata| {
        m.permissions().readonly()
            || matches!(
                fs::OpenOptions::new().write(true).open(path),
                Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied
            )
    };
    if existing.as_ref().is_some_and(not_writable) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "the file is read-only",
        ));
    }
    let tmp = path.with_file_name(format!(
        ".loach-write-{}-{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let written = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        if existing.is_some() {
            use std::os::unix::fs::OpenOptionsExt as _;
            // `set_permissions` below gives it the exact mode.
            options.mode(0o600);
        }
        let mut f = options.open(&tmp)?;
        #[cfg(unix)]
        if let Some(m) = &existing {
            if copy_access(path, m, &f).is_err() {
                drop(f);
                fs::remove_file(&tmp)?;
                return write_in_place(path, m, bytes);
            }
        }
        #[cfg(windows)]
        if existing.is_some() {
            copy_dacl(path, &tmp)?;
        }
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        if let Some(m) = &existing {
            fs::set_permissions(&tmp, m.permissions())?;
        }
        fs::rename(&tmp, path)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written
}

/// Give the new file `tmp` the owner, group and ACL of `original`, where it
/// is this user's, in their own group, with what the folder hands down: a web
/// server that read the old one through its group couldn't read the new one,
/// and a mode copied without its ACL let the whole group in. An error means
/// this user can't hand them over.
#[cfg(unix)]
fn copy_access(original: &Path, existing: &fs::Metadata, tmp: &fs::File) -> std::io::Result<()> {
    use std::os::unix::fs::{fchown, MetadataExt as _};
    let made = tmp.metadata()?;
    if (made.uid(), made.gid()) != (existing.uid(), existing.gid()) {
        fchown(tmp, Some(existing.uid()), Some(existing.gid()))?;
    }
    copy_acl(&fs::File::open(original)?, tmp)
}

/// Linux keeps an ACL in the extended attributes under `system.`. A user's
/// own attributes and the SELinux label go along where they can; the rest
/// belong to the old contents (file capabilities, integrity hashes).
#[cfg(target_os = "linux")]
fn copy_acl(original: &fs::File, tmp: &fs::File) -> std::io::Result<()> {
    use std::ffi::OsString;
    use xattr::FileExt as _;
    let names = |f: &fs::File| -> std::io::Result<Vec<OsString>> {
        match f.list_xattr() {
            Ok(list) => Ok(list.collect()),
            // A filesystem without them.
            Err(e) if matches!(e.raw_os_error(), Some(libc::EOPNOTSUPP | libc::ENOSYS)) => Ok(Vec::new()),
            Err(e) => Err(e),
        }
    };
    let is_acl = |n: &OsString| n.as_encoded_bytes().starts_with(b"system.");
    let wanted = names(original)?;
    for name in names(tmp)?.iter().filter(|n| is_acl(n) && !wanted.contains(n)) {
        tmp.remove_xattr(name)?;
    }
    for name in &wanted {
        if !is_acl(name) && name != "security.selinux" && !name.as_encoded_bytes().starts_with(b"user.") {
            continue;
        }
        let copied = original
            .get_xattr(name)
            .and_then(|value| value.map_or(Ok(()), |v| tmp.set_xattr(name, &v)));
        if is_acl(name) {
            copied?;
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn copy_acl(original: &fs::File, tmp: &fs::File) -> std::io::Result<()> {
    use std::os::fd::AsRawFd as _;
    let copy = |what: libc::copyfile_flags_t| {
        // SAFETY: both files are open for the length of the call, and a null
        // state asks for none to be kept.
        let r = unsafe { libc::fcopyfile(original.as_raw_fd(), tmp.as_raw_fd(), std::ptr::null_mut(), what) };
        if r < 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) }
    };
    // Finder tags and the like: not worth failing for.
    let _ = copy(libc::COPYFILE_XATTR);
    copy(libc::COPYFILE_ACL)
}

/// Rewrite `path` where it is, which keeps its owner and access rules. The
/// old contents go back if it can't be finished (a full disk); a crash
/// halfway still leaves part of a file, which is why [`replace_file`] does
/// this only when a new file can't have those rules. Not a file with other
/// names, whose contents would change too.
#[cfg(unix)]
fn write_in_place(path: &Path, existing: &fs::Metadata, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::MetadataExt as _;
    if existing.nlink() > 1 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "its owner and access rules can't be carried over to a new copy, and it has other \
             names on disk (hard links) whose contents would change if it were rewritten",
        ));
    }
    let old = fs::read(path)?;
    let put = |bytes: &[u8]| {
        let mut f = fs::OpenOptions::new().write(true).truncate(true).open(path)?;
        f.write_all(bytes)?;
        f.sync_all()
    };
    put(bytes).inspect_err(|_| {
        let _ = put(&old);
    })
}

/// Give `tmp` the DACL `original` has — its explicit entries, and whether it
/// inherits from the folder at all — where a new file takes only what the
/// folder hands down, so a file locked down to one user would come out of
/// [`replace_file`] readable by everyone the folder lets in. The inherited
/// entries `SetNamedSecurityInfoW` recomputes from the folder, which both
/// files share.
///
/// Nothing is set when the two already match — a file with only inherited
/// entries, the common case — so an ordinary edit never depends on the
/// filesystem accepting an ACL. Any other failure fails the write rather
/// than quietly widening who can read the file.
#[cfg(windows)]
fn copy_dacl(original: &Path, tmp: &Path) -> std::io::Result<()> {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::{LocalFree, ERROR_SUCCESS, HLOCAL};
    use windows::Win32::Security::Authorization::{
        GetNamedSecurityInfoW, SetNamedSecurityInfoW, SE_FILE_OBJECT,
    };
    use windows::Win32::Security::{
        GetSecurityDescriptorControl, ACL, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, SE_DACL_PROTECTED,
        UNPROTECTED_DACL_SECURITY_INFORMATION,
    };

    /// A file's security descriptor, with its DACL (null when it has none)
    /// and whether that is protected from inheritance.
    struct Dacl {
        sd: PSECURITY_DESCRIPTOR,
        acl: *mut ACL,
        protected: bool,
    }
    impl Drop for Dacl {
        fn drop(&mut self) {
            // SAFETY: `sd` is null or the LocalAlloc'd descriptor that
            // GetNamedSecurityInfoW returned, which the caller frees.
            unsafe { LocalFree(Some(HLOCAL(self.sd.0))) };
        }
    }
    impl Dacl {
        fn bytes(&self) -> &[u8] {
            if self.acl.is_null() {
                return &[];
            }
            // SAFETY: a non-null DACL points into `sd`, alive as long as
            // `self`, and `AclSize` is its length in bytes, entries included.
            unsafe { std::slice::from_raw_parts(self.acl.cast::<u8>(), (*self.acl).AclSize.into()) }
        }
    }
    let read = |p: &Path| -> std::io::Result<Dacl> {
        let mut d = Dacl {
            sd: PSECURITY_DESCRIPTOR::default(),
            acl: std::ptr::null_mut(),
            protected: false,
        };
        // SAFETY: the name outlives the call, and the out-pointers are live
        // locals; `d`'s drop frees what it allocates.
        let e = unsafe {
            GetNamedSecurityInfoW(
                &HSTRING::from(p),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(&mut d.acl),
                None,
                &mut d.sd,
            )
        };
        if e != ERROR_SUCCESS {
            return Err(std::io::Error::from_raw_os_error(e.0 as i32));
        }
        let (mut control, mut revision) = (0u16, 0u32);
        // SAFETY: `sd` is the valid descriptor just returned.
        unsafe { GetSecurityDescriptorControl(d.sd, &mut control, &mut revision) }
            // The HRESULT wraps a Win32 error code in its low 16 bits.
            .map_err(|e| std::io::Error::from_raw_os_error(e.code().0 & 0xFFFF))?;
        d.protected = control & SE_DACL_PROTECTED.0 != 0;
        Ok(d)
    };

    let want = read(original)?;
    let has = read(tmp)?;
    if want.acl.is_null() || (want.protected == has.protected && want.bytes() == has.bytes()) {
        return Ok(());
    }
    let inheritance = if want.protected {
        PROTECTED_DACL_SECURITY_INFORMATION
    } else {
        UNPROTECTED_DACL_SECURITY_INFORMATION
    };
    // SAFETY: the name outlives the call and `want.acl` points into the
    // descriptor `want` keeps alive.
    let e = unsafe {
        SetNamedSecurityInfoW(
            &HSTRING::from(tmp),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | inheritance,
            None,
            None,
            Some(want.acl.cast_const()),
            None,
        )
    };
    if e != ERROR_SUCCESS {
        return Err(std::io::Error::from_raw_os_error(e.0 as i32));
    }
    Ok(())
}

/// Whether a call's `path` — or either end of a move — lies where git runs
/// what it finds the next time the user runs git, as written or once links
/// are resolved. A standing "Allow … for this chat" never covers those: a
/// hook or config setting there runs commands — a way out of the folder
/// that a grant given for ordinary edits was never meant to open.
///
/// That's a `.git` directory (whose changes also show in no `git status`
/// or diff), the hook folders `core.hooksPath` is pointed at by husky
/// (`.husky`) and by convention (`.githooks`) — or by the repository's own
/// config, whatever the folder is called ([`hooks_paths`]) — a
/// `.pre-commit-config.yaml` (a `repo: local` hook runs any command) or a
/// lefthook config (the same, once `lefthook install` has run), and any
/// folder laid out as a bare repository — see [`in_git_dir_layout`]. A
/// folder that holds the configured hook folder counts too: moving another
/// one into its place brings its own hooks.
pub fn touches_git_dir(root: &Path, args: &Value) -> bool {
    ["path", "from", "to"]
        .iter()
        .filter_map(|key| args.get(*key)?.as_str())
        .any(|rel| {
            runs_with_git(Path::new(rel.trim()))
                || resolve_target(root, rel).ok().is_some_and(|p| {
                    p.strip_prefix(root).is_ok_and(runs_with_git)
                        || in_git_dir_layout(root, &p)
                        || hooks_paths(&p).iter().any(|h| overlaps(&p, h))
                })
        })
}

/// Whether a call's `path` — or either end of a move — is a file that is read
/// in as instructions, as written or once links are resolved: `LOACHFILE.md`
/// at the workspace root (in the system prompt of every turn) or the file a
/// root instructions file links to, a `CLAUDE.md`, `AGENTS.md` or one of
/// [`OTHER_AGENT_FILES`] at any depth (what Claude Code and Codex load as
/// project instructions, nested ones included), or anything under one of
/// `skill_dirs` (a new skill there joins every chat's catalogue), or a
/// folder holding one of the last two, which a move could replace. Like
/// [`touches_git_dir`], a standing "Allow … for this chat" never covers
/// these: given for ordinary edits, it let the model rewrite its own
/// instructions — for every later turn and every chat on the folder — with
/// no card.
pub fn touches_instructions(root: &Path, args: &Value, skill_dirs: &[PathBuf]) -> bool {
    let canon_root = root.canonicalize().ok();
    let skill_dirs: Vec<PathBuf> = skill_dirs.iter().filter_map(|d| canonical_prefix(d)).collect();
    // `AGENTS.md -> docs/guide.md`: Loach reads the guide as instructions, so
    // writing it is writing them, whatever it's called.
    let link_targets: Vec<PathBuf> = canon_root
        .as_deref()
        .map(|r| {
            INSTRUCTIONS_FILES
                .iter()
                .map(|f| r.join(f))
                .filter(|p| fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink()))
                .filter_map(|p| p.canonicalize().ok())
                .collect()
        })
        .unwrap_or_default();
    ["path", "from", "to"]
        .iter()
        .filter_map(|key| args.get(*key)?.as_str())
        .any(|rel| {
            names_instructions(Path::new(rel.trim()))
                || resolve_target(root, rel).ok().is_some_and(|p| {
                    let p = dunce::simplified(&p);
                    canon_root
                        .as_deref()
                        .and_then(|r| p.strip_prefix(dunce::simplified(r)).ok())
                        .is_some_and(names_instructions)
                        || link_targets.iter().chain(&skill_dirs).any(|t| overlaps(p, t))
                })
        })
}

/// Instruction files other agents load that Loach doesn't read itself:
/// Claude Code's personal `CLAUDE.local.md`, and Codex's `AGENTS.override.md`,
/// which it reads ahead of `AGENTS.md`.
const OTHER_AGENT_FILES: [&str; 2] = ["CLAUDE.local.md", "AGENTS.override.md"];

/// `dir` with links resolved as far as it exists and the missing rest
/// appended — how [`resolve_target`] spells a path under it. A skills folder
/// that doesn't exist yet (`~/.agents/skills` on most installs) was dropped
/// from [`touches_instructions`], so a standing grant let a write create the
/// first skill there with no card.
fn canonical_prefix(dir: &Path) -> Option<PathBuf> {
    let mut missing = Vec::new();
    let mut existing = dir;
    loop {
        if let Ok(canon) = existing.canonicalize() {
            return Some(missing.into_iter().rev().fold(canon, |p, part| p.join(part)));
        }
        missing.push(existing.file_name()?);
        existing = existing.parent()?;
    }
}

/// Whether `path` is `dir` or inside it, names compared as a case-insensitive
/// volume compares them ([`same_name`]): where `dir` doesn't exist yet,
/// nothing has resolved how the call spelled it (`.AGENTS/skills`).
fn within(path: &Path, dir: &Path) -> bool {
    let mut path = path.components();
    dir.components().all(|d| {
        path.next().is_some_and(|p| {
            same_name(&p.as_os_str().to_string_lossy(), &d.as_os_str().to_string_lossy())
        })
    })
}

/// Whether one of the two is the other or lies inside it ([`within`]).
fn overlaps(a: &Path, b: &Path) -> bool {
    let (a, b) = (dunce::simplified(a), dunce::simplified(b));
    within(a, b) || within(b, a)
}

/// Whether `rel`, relative to the workspace root, names one of
/// [`INSTRUCTIONS_FILES`] or [`OTHER_AGENT_FILES`] where it's read:
/// `LOACHFILE.md` only at the root (all Loach reads), the others anywhere.
/// Any case.
fn names_instructions(rel: &Path) -> bool {
    let Some(name) = rel.file_name().map(|n| n.to_string_lossy()) else {
        return false;
    };
    let at_root = rel.components().filter(|c| matches!(c, Component::Normal(_))).count() == 1;
    (at_root && same_name(&name, INSTRUCTIONS_FILES[0]))
        || INSTRUCTIONS_FILES[1..].iter().chain(&OTHER_AGENT_FILES).any(|f| same_name(&name, f))
}

/// Names git, or the hook manager it calls, takes commands from — see
/// [`touches_git_dir`].
const GIT_RUN_NAMES: &[&str] = &[".git", ".husky", ".githooks", ".pre-commit-config.yaml"];

/// Whether any component of `p` is one of [`GIT_RUN_NAMES`] or a lefthook
/// config.
fn runs_with_git(p: &Path) -> bool {
    p.components().any(|c| {
        matches!(c, Component::Normal(n) if {
            let n = n.to_string_lossy();
            GIT_RUN_NAMES.iter().any(|name| same_name(&n, name)) || is_lefthook_config(&n)
        })
    })
}

/// `name` folded as a case-insensitive volume compares names: by Unicode
/// case, not ASCII alone. NTFS and APFS take `ı` (dotless i) for `I` and `ſ`
/// (long s) for `S`, so `.pre-commıt-config.yaml` passed an ASCII check and
/// then opened as `.pre-commit-config.yaml`.
fn folded(name: &str) -> String {
    name.chars().flat_map(char::to_uppercase).flat_map(char::to_lowercase).collect()
}

fn same_name(a: &str, b: &str) -> bool {
    folded(a) == folded(b)
}

/// `lefthook.yml`, `.lefthook.yaml`, `lefthook-local.toml` and the rest of
/// the names lefthook reads its commands from.
fn is_lefthook_config(name: &str) -> bool {
    let name = folded(name);
    let name = name.strip_prefix('.').unwrap_or(&name);
    name.rsplit_once('.').is_some_and(|(stem, ext)| {
        matches!(stem, "lefthook" | "lefthook-local") && matches!(ext, "yml" | "yaml" | "toml" | "json")
    })
}

/// The hook folders of every repository `target` lies in, a nested one as
/// well as the one around it ([`hooks_path`]).
fn hooks_paths(target: &Path) -> Vec<PathBuf> {
    target.ancestors().filter(|dir| dir.join(".git").is_dir()).filter_map(hooks_path).collect()
}

/// The folder the repository whose top folder is `top` names as
/// `core.hooksPath`: git runs hooks from there instead of `.git/hooks`. Read
/// from its `.git/config` by a plain scan — `git` isn't needed — with the
/// last setting winning and a relative one taken from `top`, as git does. (A
/// `.git` *file*, a linked worktree's, isn't followed.)
fn hooks_path(top: &Path) -> Option<PathBuf> {
    let config = fs::read_to_string(top.join(".git").join("config")).ok()?;
    let mut in_core = false;
    let mut value = None;
    for line in config.lines() {
        let line = line.trim();
        if let Some(header) = line.strip_prefix('[') {
            in_core = header.split(']').next().is_some_and(|s| s.trim().eq_ignore_ascii_case("core"));
        } else if let Some((key, raw)) = line.split_once('=').filter(|_| in_core) {
            if key.trim().eq_ignore_ascii_case("hookspath") {
                value = Some(config_value(raw));
            }
        }
    }
    let value = value.filter(|v| !v.is_empty())?;
    let dir = match value.strip_prefix("~/") {
        Some(rest) => std::env::home_dir()?.join(rest),
        None => top.join(&value),
    };
    // Lexically, where it doesn't exist yet: the write may be what creates it.
    Some(dir.canonicalize().unwrap_or_else(|_| {
        dir.components().fold(PathBuf::new(), |mut out, c| {
            match c {
                Component::ParentDir => {
                    out.pop();
                }
                Component::CurDir => {}
                c => out.push(c),
            }
            out
        })
    }))
}

/// A git config value as git reads it: quotes removed, `\` escapes taken,
/// and cut at a `#` or `;` outside quotes.
fn config_value(raw: &str) -> String {
    let (mut out, mut quoted, mut chars) = (String::new(), false, raw.chars());
    while let Some(c) = chars.next() {
        match c {
            '"' => quoted = !quoted,
            '\\' => match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some(other) => out.push(other),
                None => {}
            },
            '#' | ';' if !quoted => break,
            c => out.push(c),
        }
    }
    out.trim().to_string()
}

/// Whether `target`, once written, lies in a folder — the root itself or
/// any on the way down to it — laid out as a git directory. A `HEAD` beside
/// `objects/` and `refs/` is all git needs to open one as a bare
/// repository, and opening it runs whatever its `config` names as
/// `core.fsmonitor`; editors that scan a project for nested repositories
/// open them unasked. `target` counts as present, so the call that would
/// complete such a layout asks too, not only those into a finished one.
fn in_git_dir_layout(root: &Path, target: &Path) -> bool {
    let Ok(rel) = target.strip_prefix(root) else {
        return false;
    };
    let mut dir = root.to_path_buf();
    for part in rel.iter() {
        let present = |marker: &str| {
            part.to_string_lossy().eq_ignore_ascii_case(marker) || dir.join(marker).exists()
        };
        if present("HEAD") && present("objects") && present("refs") {
            return true;
        }
        dir.push(part);
    }
    false
}

/// For the approval card: the size of the file a `write_file` call would
/// replace, `Some(None)` when it would create a new one, and `None` when
/// its path doesn't resolve — the call itself is refused then, with the
/// reason.
pub fn write_target_size(root: &Path, args: &Value) -> Option<Option<u64>> {
    let rel = args.get("path")?.as_str()?;
    let path = resolve_write(root, rel).ok()?;
    match fs::metadata(&path) {
        Ok(m) => Some(Some(m.len())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(None),
        Err(_) => None,
    }
}

/// For the approval card: the file a write or an edit changes, relative to
/// the root, when its `path` is or goes through a link. The card named the
/// link alone.
pub fn link_target(root: &Path, args: &Value) -> Option<String> {
    let rel = args.get("path")?.as_str()?;
    vet_relative(rel)
        .ok()?
        .ancestors()
        .filter(|p| !p.as_os_str().is_empty())
        .any(|p| fs::symlink_metadata(root.join(p)).is_ok_and(|m| m.file_type().is_symlink()))
        .then(|| resolve_target(root, rel).ok())?
        .map(|p| rel_display(root, &p))
}

/// The refusal of a `write_file` call that was to create a file, once there is
/// one by that name after all — saved by the user, say, while the card that
/// called it new waited for an answer. `None` when there still isn't.
pub fn created_meanwhile(root: &Path, args: &Value) -> Option<McpCallResult> {
    write_target_size(root, args)??;
    let rel = args.get("path")?.as_str()?;
    Some(err(format!(
        "`{}` didn't exist when this write was proposed and does now, so nothing was \
         written. Read it before deciding whether to change it.",
        display_rel(rel)
    )))
}

// ---------------------------------------------------------------------------
// Project instructions
// ---------------------------------------------------------------------------

/// The workspace's project instructions, ready for the system prompt, from
/// the first of [`INSTRUCTIONS_FILES`] worth sending, or `None` when none is.
/// Without `fallback`, only `LOACHFILE.md` is looked for.
///
/// Each is resolved through the same sandbox as every tool path, so one
/// that is a symlink out of the tree is refused rather than followed, and
/// decoded like any file the tools read, so one saved as Windows-1250 or
/// UTF-16 reads correctly. Anything else that can't be used — a directory
/// by that name, a binary, a blank file, an I/O error — also counts as
/// absent, and the next file in line is tried: the file is a courtesy to
/// the model, not something a turn should fail on.
pub fn read_workspace_instructions(root: &Path, fallback: bool) -> Option<WorkspaceInstructions> {
    let files = if fallback {
        &INSTRUCTIONS_FILES[..]
    } else {
        &INSTRUCTIONS_FILES[..1]
    };
    files.iter().find_map(|&file| {
        read_instructions_file(root, file).map(|text| WorkspaceInstructions { file, text })
    })
}

/// One instructions file's text, or `None` when it can't be used.
///
/// Reads at most the cap plus one byte, so a runaway file costs one bounded
/// read; what survives is clipped to [`MAX_INSTRUCTIONS_BYTES`] with a note
/// that says so and names the real size.
fn read_instructions_file(root: &Path, name: &str) -> Option<String> {
    let path = resolve_read(root, name).ok()?;
    if !path.is_file() {
        return None;
    }
    let file = fs::File::open(&path).ok()?;
    let total = file.metadata().ok()?.len();
    let mut bytes = Vec::new();
    file.take(MAX_INSTRUCTIONS_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    let complete = bytes.len() <= MAX_INSTRUCTIONS_BYTES;
    bytes.truncate(MAX_INSTRUCTIONS_BYTES);
    let text = encoding::decode(&bytes, complete)?.text;
    if complete {
        let trimmed = text.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_string());
    }
    // A multi-byte character split by the cut comes out of the decode as a
    // trailing U+FFFD; drop it rather than send the model garbage.
    let body = text.trim_end_matches('\u{FFFD}').trim();
    Some(format!(
        "{body}\n\n[{name} truncated by Loach at {}; the file is {}. \
         Keep project instructions short.]",
        human_size(MAX_INSTRUCTIONS_BYTES as u64),
        human_size(total)
    ))
}

// ---------------------------------------------------------------------------
// Catalogue
// ---------------------------------------------------------------------------

pub fn list_directory_description() -> &'static str {
    "List files and subdirectories inside the chat's workspace directory. \
     Paths are relative to the workspace root; use `.` for the root itself. \
     Start here to find out what the project contains before reading files. \
     Dependency and build directories (node_modules, target, dist, .git, …) \
     are skipped. To locate a file by name in a large tree, use `find_files` \
     instead of listing level by level."
}

pub fn list_directory_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": {
                "type": "string",
                "description": "Directory to list, relative to the workspace root. Defaults to `.` (the root)."
            },
            "depth": {
                "type": "integer",
                "description": "How many levels to descend. 1 lists only the directory's own entries. Default 2, maximum 8."
            }
        },
        "additionalProperties": false
    })
}

pub fn find_files_description() -> &'static str {
    "Find files and directories by name inside the chat's workspace \
     directory, using a glob pattern. A pattern without a slash matches \
     names anywhere in the tree: `*.rs` finds every Rust file, `*config*` \
     anything with `config` in its name. A pattern with a slash matches the \
     path relative to the workspace root, e.g. `src/**/*.test.ts`. Matching \
     ignores case. Use this when you know (part of) a file's name; use \
     `search_files` when you know what it contains. Dependency and build \
     directories are skipped."
}

pub fn find_files_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "pattern": {
                "type": "string",
                "description": "Glob pattern: `*` matches within a name, `**` matches across directories, `?` one character, `[abc]` a set, `{ts,tsx}` any of these."
            },
            "path": {
                "type": "string",
                "description": "Subdirectory to search, relative to the workspace root. Defaults to the whole workspace."
            }
        },
        "required": ["pattern"],
        "additionalProperties": false
    })
}

pub fn read_file_description() -> &'static str {
    "Read a text file from the chat's workspace directory. Returns the \
     contents with 1-based line numbers prefixed, so you can refer to and \
     edit exact lines afterwards. The path is relative to the workspace \
     root. Long files come back one page at a time, ending with the \
     `start_line` to continue from; pass `start_line` / `max_lines` to read \
     a specific region."
}

pub fn read_file_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": {
                "type": "string",
                "description": "File to read, relative to the workspace root (e.g. `src/main.rs`)."
            },
            "start_line": {
                "type": "integer",
                "description": "1-based line to start at. Default 1."
            },
            "max_lines": {
                "type": "integer",
                "description": "How many lines to return. Default: as many as fit in one response."
            }
        },
        "required": ["path"],
        "additionalProperties": false
    })
}

pub fn search_files_description() -> &'static str {
    "Search file contents inside the chat's workspace directory with a \
     regular expression, returning matching lines with their file paths and \
     line numbers. This is the fastest way to locate a symbol, string, or \
     definition — prefer it over reading files one by one. Dependency and \
     build directories are skipped unless named in `path`, and binary files \
     are ignored."
}

pub fn search_files_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "pattern": {
                "type": "string",
                "description": "Regular expression to search for (Rust regex syntax, which is the same as PCRE for ordinary patterns)."
            },
            "path": {
                "type": "string",
                "description": "Subdirectory or single file to search, relative to the workspace root. Defaults to the whole workspace, less files over 512 KB: name one to search it."
            },
            "extensions": {
                "type": "array",
                "items": { "type": "string" },
                "description": "Restrict to these file extensions, without the dot (e.g. [\"rs\", \"toml\"]). Default: all text files."
            },
            "case_sensitive": {
                "type": "boolean",
                "description": "Default false."
            }
        },
        "required": ["pattern"],
        "additionalProperties": false
    })
}

pub fn write_file_description() -> &'static str {
    "Create a file, or replace an existing file's entire contents, inside \
     the chat's workspace directory. Missing parent directories are created; \
     an existing file keeps its line endings and text encoding. \
     The user is asked to approve every write before it happens. To change \
     part of a file, prefer `edit_file` — it is far cheaper than rewriting \
     the whole thing and cannot accidentally drop content you did not read."
}

pub fn write_file_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": {
                "type": "string",
                "description": "File to write, relative to the workspace root."
            },
            "content": {
                "type": "string",
                "description": "The complete new contents of the file."
            }
        },
        "required": ["path", "content"],
        "additionalProperties": false
    })
}

pub fn edit_file_description() -> &'static str {
    "Replace an exact snippet of text in a file inside the chat's workspace \
     directory. Read the file first so `old_text` matches exactly, including \
     indentation; line endings and the file's text encoding are handled for \
     you. `old_text` must occur \
     exactly once unless `replace_all` is true — an ambiguous edit is refused \
     rather than guessed at. The user is asked to approve every edit before \
     it happens."
}

pub fn edit_file_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": {
                "type": "string",
                "description": "File to edit, relative to the workspace root."
            },
            "old_text": {
                "type": "string",
                "description": "Exact text to replace, copied from the file including whitespace."
            },
            "new_text": {
                "type": "string",
                "description": "Text to put in its place. Use an empty string to delete."
            },
            "replace_all": {
                "type": "boolean",
                "description": "Replace every occurrence instead of requiring exactly one. Default false."
            }
        },
        "required": ["path", "old_text", "new_text"],
        "additionalProperties": false
    })
}

pub fn move_file_description() -> &'static str {
    "Move or rename a file or directory inside the chat's workspace \
     directory. Both paths are relative to the workspace root; missing \
     parent directories of `to` are created, and an existing `to` is never \
     overwritten. Moving a symbolic link moves the link itself. The user is \
     asked to approve every move before it happens."
}

pub fn move_file_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "from": {
                "type": "string",
                "description": "Existing file or directory, relative to the workspace root."
            },
            "to": {
                "type": "string",
                "description": "New path, relative to the workspace root. Must not already exist."
            }
        },
        "required": ["from", "to"],
        "additionalProperties": false
    })
}

pub fn delete_file_description() -> &'static str {
    "Delete one file, or one empty directory, inside the chat's workspace \
     directory. Non-empty directories are refused — delete their contents \
     first — so each approved call removes exactly one thing. Deleting a \
     symbolic link removes the link, not what it points to. The user is \
     asked to approve every deletion before it happens."
}

pub fn delete_file_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "path": {
                "type": "string",
                "description": "File or empty directory to delete, relative to the workspace root."
            }
        },
        "required": ["path"],
        "additionalProperties": false
    })
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

pub fn dispatch_list_directory(root: &Path, args: &Value) -> McpCallResult {
    let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
    let depth = super::lenient_i64(args, "depth").unwrap_or(2).clamp(1, MAX_DEPTH as i64) as u32;

    let dir = match resolve_read(root, rel) {
        Ok(p) => p,
        Err(e) => return err(e),
    };
    if !dir.is_dir() {
        return err(format!("`{}` is not a directory", display_rel(rel)));
    }

    let mut out = String::new();
    let mut count = 0usize;
    let truncated = walk_listing(&dir, depth, 0, &mut out, &mut count);

    if out.is_empty() {
        return ok(format!("`{}` is empty.", rel_or_root(root, &dir)));
    }
    let mut text = format!("{}:\n{out}", rel_or_root(root, &dir));
    if truncated {
        text.push_str(&format!(
            "\n[listing stopped at {MAX_LIST_ENTRIES} entries — list a subdirectory, or use find_files to locate a file by name]\n"
        ));
    }
    ok(text)
}

/// Depth-first listing. Returns true when the entry cap cut it short.
fn walk_listing(
    dir: &Path,
    depth: u32,
    level: u32,
    out: &mut String,
    count: &mut usize,
) -> bool {
    if level >= depth {
        return false;
    }
    let mut entries: Vec<fs::DirEntry> = match fs::read_dir(dir) {
        // Bounded like `find_files`: a folder of a million files was read
        // whole (a ~600-byte entry each on Windows) before the 500-line cap
        // applied. A folder past the bound overruns that cap anyway, so the
        // listing says it stopped.
        Ok(rd) => rd.flatten().take(MAX_FIND_VISITED).collect(),
        // An unreadable subdirectory shouldn't abort the whole listing.
        Err(_) => return false,
    };
    // Directories first, then files, each alphabetical — the order a person
    // would write the tree in, and stable across platforms (read_dir is not).
    // Each key built once, not on every comparison.
    entries.sort_by_cached_key(|e| {
        let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        (!is_dir, e.file_name().to_string_lossy().to_lowercase())
    });

    let indent = "  ".repeat(level as usize);
    for entry in entries {
        if *count >= MAX_LIST_ENTRIES {
            return true;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let Ok(ft) = entry.file_type() else { continue };
        // Listed, never followed: a link can point outside the workspace,
        // and a link loop would recurse forever. `file_type` doesn't follow
        // links either, so without this a linked directory read as a file
        // and was listed with the link's own meaningless size.
        if ft.is_symlink() {
            out.push_str(&format!("{indent}{name}  [link]\n"));
            *count += 1;
            continue;
        }
        if ft.is_dir() {
            if is_skipped_dir(&name) {
                out.push_str(&format!("{indent}{name}/  [skipped]\n"));
                *count += 1;
                continue;
            }
            out.push_str(&format!("{indent}{name}/\n"));
            *count += 1;
            if walk_listing(&entry.path(), depth, level + 1, out, count) {
                return true;
            }
        } else {
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            out.push_str(&format!("{indent}{name}  ({})\n", human_size(size)));
            *count += 1;
        }
    }
    false
}

fn rel_or_root(root: &Path, p: &Path) -> String {
    let r = rel_display(root, p);
    if r.is_empty() {
        ".".to_string()
    } else {
        r
    }
}

fn human_size(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

/// Whether a walk should descend into `entry`. The root of the walk is
/// always allowed through — the model named it on purpose, even if it is
/// `target/` — below that, the usual dependency/build directories are cut.
fn walk_allows(entry: &walkdir::DirEntry) -> bool {
    entry.depth() == 0
        || !entry.file_type().is_dir()
        || !is_skipped_dir(&entry.file_name().to_string_lossy())
}

/// Whether a walk leaves `name` alone ([`SKIPPED_DIRS`]). Case-blind where
/// the filesystem is, so `Node_Modules` on Windows is skipped too.
fn is_skipped_dir(name: &str) -> bool {
    if cfg!(any(windows, target_os = "macos")) {
        SKIPPED_DIRS.iter().any(|d| d.eq_ignore_ascii_case(name))
    } else {
        SKIPPED_DIRS.contains(&name)
    }
}

/// `pattern` with every `{a,b}` written out — `*.{ts,tsx}` as `*.ts` and
/// `*.tsx` — which the `glob` crate takes for the characters themselves. As
/// in a shell, braces without a comma in them are just that.
fn expand_braces(pattern: &str) -> Result<Vec<String>, String> {
    let mut done = Vec::new();
    let mut todo = vec![pattern.to_string()];
    while let Some(p) = todo.pop() {
        if done.len() + todo.len() >= MAX_GLOBS {
            return Err(format!("`pattern` stands for more than {MAX_GLOBS} patterns — search for fewer at a time"));
        }
        match first_alternatives(&p) {
            Some((open, parts, after)) => {
                todo.extend(parts.iter().rev().map(|part| format!("{}{part}{}", &p[..open], &p[after..])));
            }
            None => done.push(p),
        }
    }
    Ok(done)
}

/// The first `{…,…}` in `p`: where it opens, its alternatives, and where the
/// text after it starts.
fn first_alternatives(p: &str) -> Option<(usize, Vec<&str>, usize)> {
    p.match_indices('{').find_map(|(open, _)| {
        let (mut depth, mut from, mut parts) = (0, open + 1, Vec::new());
        for (i, c) in p[open..].char_indices().map(|(i, c)| (open + i, c)) {
            match c {
                '{' => depth += 1,
                ',' if depth == 1 => {
                    parts.push(&p[from..i]);
                    from = i + 1;
                }
                '}' if depth == 1 => {
                    parts.push(&p[from..i]);
                    return (parts.len() > 1).then_some((open, parts, i + 1));
                }
                '}' => depth -= 1,
                _ => {}
            }
        }
        None
    })
}

pub fn dispatch_find_files(root: &Path, args: &Value) -> McpCallResult {
    find_files(root, args, MAX_FIND_VISITED)
}

/// [`dispatch_find_files`] with the entry cap passed in, so a test can reach
/// it without building a 50,000-entry tree.
fn find_files(root: &Path, args: &Value, max_visited: usize) -> McpCallResult {
    let Some(pattern) = args.get("pattern").and_then(|v| v.as_str()) else {
        return err("missing required `pattern` argument (string)");
    };
    let pattern = pattern.trim().replace('\\', "/");
    if pattern.is_empty() {
        return err("`pattern` must not be empty");
    }
    let expanded = match expand_braces(&pattern) {
        Ok(p) => p,
        Err(e) => return err(e),
    };
    // A bare name pattern (`*.rs`) is matched against each entry's own
    // name, so it finds files at any depth; a pattern with a `/` is matched
    // against the entry's path, where `*` stops at a separator and `**` is
    // the way across directories. Paths don't start with the `./` a pattern
    // may. Both sides are lowercased: the crate ignores case in ASCII only.
    let mut globs = Vec::with_capacity(expanded.len());
    for p in &expanded {
        match glob::Pattern::new(&p.trim_start_matches("./").to_lowercase()) {
            Ok(g) => globs.push((g, !p.contains('/'))),
            Err(e) => return err(format!("invalid glob pattern: {e}")),
        }
    }

    let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
    let base = match resolve_read(root, rel) {
        Ok(p) => p,
        Err(e) => return err(e),
    };
    if !base.is_dir() {
        return err(format!("`{}` is not a directory", display_rel(rel)));
    }

    let mut found: Vec<String> = Vec::new();
    let mut visited = 0usize;
    let mut hit_result_cap = false;
    let mut hit_entry_cap = false;
    let mut too_deep = false;
    let walker = walkdir::WalkDir::new(&base)
        .max_depth(MAX_DEPTH as usize)
        .follow_links(false)
        .into_iter()
        .filter_entry(walk_allows);
    for entry in walker.flatten() {
        if entry.depth() == 0 {
            continue;
        }
        too_deep = too_deep || cut_by_depth(&entry);
        visited += 1;
        if found.len() >= MAX_FIND_RESULTS {
            hit_result_cap = true;
            break;
        }
        if visited > max_visited {
            hit_entry_cap = true;
            break;
        }
        let name = entry.file_name().to_string_lossy().to_lowercase();
        // Relative to the workspace root, as the description says — or to
        // `path`, since a model searching inside `src` often writes the
        // pattern relative to that.
        let paths = [root, &base].map(|from| rel_display(from, entry.path()).to_lowercase());
        let hit = globs.iter().any(|(glob, name_only)| {
            let opts = glob::MatchOptions {
                case_sensitive: true,
                require_literal_separator: !name_only,
                require_literal_leading_dot: false,
            };
            if *name_only {
                glob.matches_with(&name, opts)
            } else {
                paths.iter().any(|p| glob.matches_with(p, opts))
            }
        });
        if hit {
            let mut shown = rel_display(root, entry.path());
            if entry.file_type().is_dir() {
                shown.push('/');
            }
            found.push(shown);
        }
    }

    if found.is_empty() {
        if hit_entry_cap {
            return ok(format!(
                "No files match `{pattern}` in the part of the tree searched — a search \
                 stops after {max_visited} entries. Pass `path` to narrow it."
            ));
        }
        if too_deep {
            return ok(format!("No files match `{pattern}`.\n{DEPTH_NOTE}"));
        }
        return ok(format!("No files match `{pattern}`."));
    }
    found.sort();
    let mut text = format!("{} match(es) for `{pattern}`:\n", found.len());
    for f in &found {
        text.push_str(f);
        text.push('\n');
    }
    if hit_result_cap {
        text.push_str(
            "\n[stopped at the result cap — narrow the pattern or pass `path` to search a subdirectory]\n",
        );
    } else if hit_entry_cap {
        text.push_str(&format!(
            "\n[stopped after {max_visited} entries — pass `path` to search a subdirectory]\n"
        ));
    } else if too_deep {
        text.push_str(&format!("\n{DEPTH_NOTE}\n"));
    }
    ok(text)
}

/// The contents of `path`, or `None` when it holds more than `cap` bytes.
/// The size checks before a read are a cheap early answer, not the bound:
/// a log still being written, or a FUSE file that reports no size, can be
/// far past it by the time it's read — so the read stops at `cap + 1`.
fn read_capped(path: &Path, cap: u64) -> std::io::Result<Option<Vec<u8>>> {
    let mut bytes = Vec::new();
    fs::File::open(path)?.take(cap + 1).read_to_end(&mut bytes)?;
    Ok((bytes.len() as u64 <= cap).then_some(bytes))
}

/// The text file `rel`, decoded, and its size in bytes. `too_big` ends the
/// refusal of one over `cap` bytes.
fn read_text(root: &Path, rel: &str, cap: u64, too_big: &str) -> Result<(encoding::Decoded, usize), String> {
    let path = resolve_read(root, rel)?;
    if path.is_dir() {
        return Err(format!(
            "`{}` is a directory — use list_directory for it",
            display_rel(rel)
        ));
    }
    if let Some(e) = not_a_regular_file(&path, rel) {
        return Err(e);
    }

    // Size first, so a huge file is refused with a stat rather than after
    // being pulled into memory.
    let too_big = |size: String| format!("`{}` is {size}; {too_big}", display_rel(rel));
    let len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    if len > cap {
        return Err(too_big(human_size(len)));
    }
    let bytes = read_capped(&path, cap)
        .map_err(|e| format!("couldn't read `{}`: {e}", display_rel(rel)))?
        .ok_or_else(|| too_big(format!("over {}", human_size(cap))))?;
    let decoded = encoding::decode(&bytes, true).ok_or_else(|| {
        format!(
            "`{}` looks like a binary file — this tool reads text only",
            display_rel(rel)
        )
    })?;
    Ok((decoded, bytes.len()))
}

/// The text of the file `rel`, of up to `cap` bytes, for the `table` tool,
/// and a note when it had to be decoded from something other than UTF-8.
pub(super) fn read_table_file(root: &Path, rel: &str, cap: u64) -> Result<(String, Option<String>), String> {
    let (decoded, _) = read_text(root, rel, cap, &format!("table reads files up to {}.", human_size(cap)))?;
    let name = decoded.encoding.name();
    let note = if !decoded.lossless {
        Some(format!("the file doesn't decode cleanly as {name}; characters that couldn't be read show as \u{FFFD}."))
    } else if !decoded.encoding.is_utf8() {
        Some(format!("the file was read as {name}."))
    } else {
        None
    };
    Ok((decoded.text, note))
}

pub fn dispatch_read_file(root: &Path, args: &Value) -> McpCallResult {
    let Some(rel) = args.get("path").and_then(|v| v.as_str()) else {
        return err("missing required `path` argument (string)");
    };
    let too_big = format!(
        "read_file handles files up to {}. Use search_files to find the lines you need.",
        human_size(MAX_READ_FILE_BYTES)
    );
    let (decoded, size) = match read_text(root, rel, MAX_READ_FILE_BYTES, &too_big) {
        Ok(read) => read,
        Err(e) => return err(e),
    };
    let text = &decoded.text;
    let note = encoding_note(rel.trim(), &decoded);

    let start = super::lenient_i64(args, "start_line").unwrap_or(1).max(1) as usize;
    let max_lines = super::lenient_i64(args, "max_lines")
        .filter(|n| *n > 0)
        .map(|n| n as usize);

    let all: Vec<&str> = text.lines().collect();
    let total = all.len();
    if total == 0 {
        // Say so explicitly: an empty result reads like a failed call. The
        // size is the file's, so a byte-order mark alone reads as 3 bytes.
        return ok(format!("`{}` is empty ({size} bytes).", display_rel(rel)));
    }
    if start > total {
        return err(format!(
            "`{}` has {total} lines; `start_line` {start} is past the end",
            display_rel(rel)
        ));
    }
    let want_end = match max_lines {
        Some(n) => (start - 1 + n).min(total),
        None => total,
    };

    // Emit whole lines until the response budget is spent. The first line
    // always goes out, however long, so a request can't stall on it.
    let budget = MAX_READ_OUTPUT_BYTES.saturating_sub(note.len());
    let mut out = String::new();
    let mut end = start - 1;
    for (i, line) in all[start - 1..want_end].iter().enumerate() {
        let row = format!("{:>6}\t{}\n", start + i, clip_line(line));
        if !out.is_empty() && out.len() + row.len() > budget {
            break;
        }
        out.push_str(&row);
        end = start + i;
    }
    if end < total {
        out.push_str(&format!(
            "\n[showing lines {start}-{end} of {total}. Call read_file again with start_line {} for more.]\n",
            end + 1
        ));
    }
    ok(format!("{note}{out}"))
}

/// First line of a `read_file` result for a file that isn't plain UTF-8,
/// so the model knows what its edits will be written as — or that they
/// can't be made at all. Empty for UTF-8.
fn encoding_note(rel: &str, decoded: &encoding::Decoded) -> String {
    let name = decoded.encoding.name();
    if !decoded.lossless {
        return format!(
            "[`{}` doesn't decode cleanly as {name}: bytes that couldn't be read are \
             shown as \u{FFFD}. edit_file will refuse to change it, since writing it \
             back would corrupt them.]\n",
            display_rel(rel)
        );
    }
    if decoded.encoding.is_utf8() {
        return String::new();
    }
    format!(
        "[`{}` is stored as {name}, not UTF-8, and is shown decoded. edit_file and \
         write_file keep that encoding.]\n",
        display_rel(rel)
    )
}

/// Clip one very long line so a minified bundle can't fill the whole
/// response with a single row.
fn clip_line(line: &str) -> std::borrow::Cow<'_, str> {
    if line.chars().count() <= MAX_LINE_CHARS {
        return std::borrow::Cow::Borrowed(line);
    }
    let head: String = line.chars().take(MAX_LINE_CHARS).collect();
    std::borrow::Cow::Owned(format!("{head}… [line truncated at {MAX_LINE_CHARS} characters]"))
}

pub fn dispatch_search_files(root: &Path, args: &Value) -> McpCallResult {
    let Some(pattern) = args.get("pattern").and_then(|v| v.as_str()) else {
        return err("missing required `pattern` argument (string)");
    };
    let case_sensitive = match super::bool_arg(args, "case_sensitive", false) {
        Ok(b) => b,
        Err(e) => return err(e),
    };

    // `regex` has no backtracking, so a model-supplied pattern can't blow up
    // exponentially — but it *can* compile to a huge automaton, so bound the
    // program size rather than the runtime.
    let re = match regex::RegexBuilder::new(pattern)
        .case_insensitive(!case_sensitive)
        .size_limit(1 << 20)
        .build()
    {
        Ok(r) => r,
        Err(e) => return err(format!("invalid regular expression: {e}")),
    };

    let exts: Vec<String> = args
        .get("extensions")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str())
                .map(|s| s.trim_start_matches('.').to_lowercase())
                .collect()
        })
        .unwrap_or_default();

    let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
    let base = match resolve_read(root, rel) {
        Ok(p) => p,
        Err(e) => return err(e),
    };

    let cap = if base.is_file() { MAX_NAMED_SEARCH_BYTES } else { MAX_SEARCH_FILE_BYTES };

    let mut matches = String::new();
    let mut match_count = 0usize;
    let mut files_read = 0usize;
    let mut too_big: Vec<String> = Vec::new();
    let mut visited = 0usize;
    let mut hit_match_cap = false;
    let mut hit_file_cap = false;
    let mut too_deep = false;

    let walker = walkdir::WalkDir::new(&base)
        .max_depth(MAX_DEPTH as usize)
        // Never follow links — the prefix check can't run per-entry here and
        // a loop would hang the walk.
        .follow_links(false)
        .into_iter()
        .filter_entry(walk_allows);

    for entry in walker.flatten() {
        if match_count >= MAX_SEARCH_MATCHES {
            hit_match_cap = true;
            break;
        }
        visited += 1;
        if files_read >= MAX_SEARCH_FILES || visited > MAX_FIND_VISITED {
            hit_file_cap = true;
            break;
        }
        too_deep = too_deep || cut_by_depth(&entry);
        // Skips symlinks as well as directories, and that is load-bearing:
        // with `follow_links(false)` walkdir reports a symlink's own type,
        // so `is_file()` is false for one. Without that, `fs::read` below
        // *would* follow a link out of the workspace — the walker refuses
        // to descend through symlinked directories, but it would happily
        // hand us a symlinked file. See the symlink test below.
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        if !exts.is_empty() {
            let ok_ext = path
                .extension()
                .map(|e| exts.contains(&e.to_string_lossy().to_lowercase()))
                .unwrap_or(false);
            if !ok_ext {
                continue;
            }
        }
        // Stat before read: a huge file must cost nothing more than a
        // directory entry.
        let Ok(size) = entry.metadata().map(|m| m.len()) else {
            continue;
        };
        let read = if size > cap { Ok(None) } else { read_capped(path, cap) };
        let bytes = match read {
            Ok(Some(bytes)) => bytes,
            Ok(None) => {
                too_big.push(rel_display(root, path));
                continue;
            }
            Err(_) => continue,
        };
        files_read += 1;
        // Each file in its own encoding, so a Windows-1250 or UTF-16 file
        // is searched rather than skipped; only binaries are.
        let Some(decoded) = encoding::decode(&bytes, true) else {
            continue;
        };
        let text = decoded.text.as_str();
        let shown = rel_display(root, path);
        for (i, line) in text.lines().enumerate() {
            if match_count >= MAX_SEARCH_MATCHES {
                hit_match_cap = true;
                break;
            }
            if re.is_match(line) {
                // Long minified lines would otherwise dominate the result.
                let trimmed = line.trim();
                let clipped: String = if trimmed.chars().count() > 200 {
                    trimmed.chars().take(200).collect::<String>() + "…"
                } else {
                    trimmed.to_string()
                };
                matches.push_str(&format!("{shown}:{}: {clipped}\n", i + 1));
                match_count += 1;
            }
        }
    }

    // Said, or "no matches" reads as "not there".
    let skipped = match too_big.as_slice() {
        [] => String::new(),
        [file] if cap == MAX_NAMED_SEARCH_BYTES => {
            return err(format!("`{file}` is over {}, the most search_files can read", human_size(cap)));
        }
        files => format!(
            "\n[{} file(s) over {} weren't searched: {}{} — pass one as `path` to search it]",
            files.len(),
            human_size(cap),
            files[..files.len().min(5)].join(", "),
            if files.len() > 5 { ", …" } else { "" }
        ),
    };
    if match_count == 0 {
        if hit_file_cap {
            return ok(format!(
                "No matches for `{pattern}` in the part of the tree searched — a search \
                 stops after {MAX_SEARCH_FILES} files or {MAX_FIND_VISITED} entries. \
                 Pass `path` or `extensions` to narrow it.{skipped}"
            ));
        }
        if too_deep {
            return ok(format!("No matches for `{pattern}`.\n{DEPTH_NOTE}{skipped}"));
        }
        return ok(format!("No matches for `{pattern}`.{skipped}"));
    }
    let mut text = format!("{match_count} match(es) for `{pattern}`:\n{matches}");
    if hit_match_cap {
        text.push_str("\n[stopped at the result cap — narrow the pattern or pass `path` to search a subdirectory]\n");
    } else if hit_file_cap {
        text.push_str(&format!(
            "\n[stopped after {MAX_SEARCH_FILES} files or {MAX_FIND_VISITED} entries — pass `path` or `extensions` to narrow the search]\n"
        ));
    } else if too_deep {
        text.push_str(&format!("\n{DEPTH_NOTE}\n"));
    }
    text.push_str(&skipped);
    ok(text)
}

pub fn dispatch_write_file(root: &Path, args: &Value) -> McpCallResult {
    let Some(rel) = args.get("path").and_then(|v| v.as_str()) else {
        return err("missing required `path` argument (string)");
    };
    let Some(content) = args.get("content").and_then(|v| v.as_str()) else {
        return err("missing required `content` argument (string)");
    };
    if content.len() > MAX_WRITE_BYTES {
        return err(format!(
            "content is {} bytes; the limit is {MAX_WRITE_BYTES}",
            content.len()
        ));
    }
    let path = match resolve_write(root, rel) {
        Ok(p) => p,
        Err(e) => return err(e),
    };
    if let Some(e) = not_a_regular_file(&path, rel) {
        return err(e);
    }
    let existed = path.exists();
    // Keep an existing file's line endings and encoding: a model rewriting a
    // CRLF file with bare `\n` would otherwise flip every line and drown the
    // real change in the diff, and one rewriting a Windows-1250 file would
    // quietly turn it into UTF-8 under every program that reads it.
    let (text, bytes, note) = if existed {
        let (enc, ending) = sniff_format(&path);
        let text = match_line_endings(ending, content);
        match encode_for(rel, &text, enc) {
            Ok(bytes) => (text, bytes, kept_encoding_note(enc)),
            Err(e) => return err(e),
        }
    } else {
        (content.to_string(), content.as_bytes().to_vec(), String::new())
    };
    if let Some(parent) = path.parent() {
        if let Err(e) = fs::create_dir_all(parent) {
            return err(format!(
                "couldn't create the parent directory for `{}`: {e}",
                display_rel(rel)
            ));
        }
    }
    match replace_file(&path, &bytes) {
        Ok(()) => ok(format!(
            "{} `{}` ({} bytes, {} lines).{note}",
            if existed { "Overwrote" } else { "Created" },
            rel_display(root, &path),
            bytes.len(),
            text.lines().count()
        )),
        Err(e) => err(format!("couldn't write `{}`: {e}", display_rel(rel))),
    }
}

pub fn dispatch_edit_file(root: &Path, args: &Value) -> McpCallResult {
    let Some(rel) = args.get("path").and_then(|v| v.as_str()) else {
        return err("missing required `path` argument (string)");
    };
    let Some(old_text) = args.get("old_text").and_then(|v| v.as_str()) else {
        return err("missing required `old_text` argument (string)");
    };
    let Some(new_text) = args.get("new_text").and_then(|v| v.as_str()) else {
        return err("missing required `new_text` argument (string)");
    };
    if old_text.is_empty() {
        return err("`old_text` must not be empty — use write_file to create a file");
    }
    if new_text.len() > MAX_WRITE_BYTES {
        return err(format!(
            "`new_text` is {} bytes; the limit is {MAX_WRITE_BYTES}",
            new_text.len()
        ));
    }
    let replace_all = match super::bool_arg(args, "replace_all", false) {
        Ok(b) => b,
        Err(e) => return err(e),
    };

    let path = match resolve_read(root, rel) {
        Ok(p) => p,
        Err(e) => return err(e),
    };
    if path.is_dir() {
        return err(format!("`{}` is a directory, not a file", display_rel(rel)));
    }
    if let Some(e) = not_a_regular_file(&path, rel) {
        return err(e);
    }
    // Size first, as in `read_file`: the whole file is about to be held in
    // memory, and anything past this is a file the model couldn't have read
    // the text to edit from anyway.
    let too_big = |size: String| {
        err(format!(
            "`{}` is {size}; edit_file handles files up to {}, the same as read_file.",
            display_rel(rel),
            human_size(MAX_READ_FILE_BYTES)
        ))
    };
    let len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    if len > MAX_READ_FILE_BYTES {
        return too_big(human_size(len));
    }
    let bytes = match read_capped(&path, MAX_READ_FILE_BYTES) {
        Ok(Some(b)) => b,
        Ok(None) => return too_big(format!("over {}", human_size(MAX_READ_FILE_BYTES))),
        Err(e) => return err(format!("couldn't read `{}`: {e}", display_rel(rel))),
    };
    let Some(decoded) = encoding::decode(&bytes, true) else {
        return err(format!(
            "`{}` looks like a binary file — edit_file edits text only",
            display_rel(rel)
        ));
    };
    let enc = decoded.encoding;
    if !decoded.lossless {
        return err(format!(
            "`{}` doesn't decode cleanly as {}, so edit_file can't change it without \
             corrupting the bytes it couldn't read.",
            display_rel(rel),
            enc.name()
        ));
    }
    let original = decoded.text;

    // Match on `\n` whatever the file uses: `read_file` shows the model
    // lines without their `\r`, so a multi-line `old_text` copied from it
    // can't match a CRLF line byte for byte. The search runs over a copy
    // with every CRLF folded to LF, and each match is mapped back to its
    // exact bytes in the file, so the edit is spliced into the original —
    // every line outside it keeps its own ending, even in a file that
    // mixes them.
    let folded = FoldedCrlf::new(&original);
    let old_n = old_text.replace("\r\n", "\n");
    let new_n = new_text.replace("\r\n", "\n");

    let spans: Vec<usize> = folded.text.match_indices(old_n.as_str()).map(|(i, _)| i).collect();
    let hits = spans.len();
    if hits == 0 {
        return err(format!(
            "`old_text` does not appear in `{}`. Read the file and copy the \
             snippet exactly, including indentation.",
            display_rel(rel)
        ));
    }
    // `match_indices` doesn't count overlapping matches: `}\n}` occurs
    // twice in `}\n}\n}` but is found once, and the edit would silently
    // pick the first. Uniqueness has to rule those out too.
    if !replace_all && (hits > 1 || occurs_again(&folded.text, spans[0], &old_n)) {
        return err(format!(
            "`old_text` appears {} times in `{}`. Include more surrounding \
             context so it matches exactly once, or pass `replace_all: true`.",
            hits.max(2),
            display_rel(rel)
        ));
    }

    // Bound the result before building it. The replacement is assembled in
    // full before it's written, so a short snippet swapped for a long one
    // across thousands of hits could ask for gigabytes — and a failed
    // allocation aborts the app, which the panic guard around built-ins
    // can't catch. The new text is counted as if every line break became
    // CRLF; the check on the encoded bytes below stays the precise one.
    let chosen = if replace_all { &spans[..] } else { &spans[..1] };
    let new_max = new_n.len() + new_n.matches('\n').count();
    let text_growth = new_max
        .saturating_mul(chosen.len())
        .saturating_sub(old_n.len().saturating_mul(chosen.len()));
    if text_growth > MAX_WRITE_BYTES {
        return err(too_much_growth(rel, text_growth));
    }
    let usual_ending = line_ending_of(&original);
    let mut updated = String::with_capacity(original.len() + text_growth);
    let mut copied = 0;
    for &at in chosen {
        let (start, end) = (folded.original_at(at), folded.original_at(at + old_n.len()));
        // New lines take the ending of the text they replace, or the file's
        // usual one when that text had no line break of its own.
        let replaced = &original[start..end];
        let ending = if replaced.contains("\r\n") {
            "\r\n"
        } else if replaced.contains('\n') {
            "\n"
        } else {
            usual_ending
        };
        updated.push_str(&original[copied..start]);
        if ending == "\r\n" {
            updated.push_str(&new_n.replace('\n', "\r\n"));
        } else {
            updated.push_str(&new_n);
        }
        copied = end;
    }
    updated.push_str(&original[copied..]);
    let encoded = match encode_for(rel, &updated, enc) {
        Ok(b) => b,
        Err(e) => return err(e),
    };
    // Caps growth, not size: any file the model can read it can edit, but
    // one call may add no more than a whole `write_file` could — which is
    // what stops `replace_all` of a short snippet with a long one from
    // multiplying a file.
    let grown = encoded.len().saturating_sub(bytes.len());
    if grown > MAX_WRITE_BYTES {
        return err(too_much_growth(rel, grown));
    }
    match replace_file(&path, &encoded) {
        Ok(()) => ok(format!(
            "Edited `{}` — replaced {hits} occurrence(s). File is now {} lines.{}",
            rel_display(root, &path),
            updated.lines().count(),
            kept_encoding_note(enc)
        )),
        Err(e) => err(format!("couldn't write `{}`: {e}", display_rel(rel))),
    }
}

fn too_much_growth(rel: &str, grown: usize) -> String {
    format!(
        "this edit would grow `{}` by {grown} bytes; one edit may add at most \
         {MAX_WRITE_BYTES}",
        display_rel(rel)
    )
}

pub fn dispatch_move_file(root: &Path, args: &Value) -> McpCallResult {
    let Some(from) = args.get("from").and_then(|v| v.as_str()) else {
        return err("missing required `from` argument (string)");
    };
    let Some(to) = args.get("to").and_then(|v| v.as_str()) else {
        return err("missing required `to` argument (string)");
    };
    let src = match resolve_entry(root, from) {
        Ok(p) => p,
        Err(e) => return err(e),
    };
    if src == root {
        return err("the workspace root itself can't be moved");
    }
    // Not followed: a link moves as itself, whatever its target is.
    let src_is_dir = fs::symlink_metadata(&src).is_ok_and(|m| m.is_dir());
    let dst = match resolve_target(root, to) {
        Ok(p) => p,
        Err(e) => return err(e),
    };
    let case_only = dst == src;
    let dst = if case_only {
        // `to` resolved to `from` itself. On a case-insensitive filesystem
        // (Windows, macOS) that is how a rename changing only case arrives —
        // `readme.md` → `README.md` — and it is allowed: the one entry is
        // renamed and nothing is overwritten. On a case-sensitive one the
        // new name can be an entry of its own that leads to `from` — a link
        // `README.md` → `readme.md` — and the replacing rename below would
        // overwrite it, so the new name must open the very same entry.
        match case_renamed(&src, to) {
            Some(renamed) if same_entry(&src, &renamed) => renamed,
            Some(_) => return err(already_exists(to)),
            None => {
                return err(format!(
                    "`{}` already exists — it is `{}` itself, or a link to it.",
                    display_rel(to),
                    display_rel(from)
                ))
            }
        }
    } else if dst.exists() {
        return err(already_exists(to));
    } else {
        dst
    };
    if src_is_dir && dst.starts_with(&src) {
        return err(format!(
            "can't move `{}` inside itself",
            display_rel(from)
        ));
    }
    if let Some(parent) = dst.parent() {
        if let Err(e) = fs::create_dir_all(parent) {
            return err(format!(
                "couldn't create the parent directory for `{}`: {e}",
                display_rel(to)
            ));
        }
    }
    // The check above gives the friendly answer; the rename itself refuses
    // too, so a file that appears at `to` in the meantime still isn't
    // overwritten. A case-only rename is the one entry renaming itself.
    let moved = if case_only {
        fs::rename(&src, &dst)
    } else {
        rename_no_replace(&src, &dst)
    };
    match moved {
        Ok(()) => ok(format!(
            "Moved `{}` to `{}`.",
            rel_display(root, &src),
            rel_display(root, &dst)
        )),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => err(already_exists(to)),
        Err(e) => err(format!(
            "couldn't move `{}` to `{}`: {e}",
            display_rel(from),
            display_rel(to)
        )),
    }
}

fn already_exists(to: &str) -> String {
    format!(
        "`{}` already exists — move_file never overwrites. Delete it first \
         or pick another name.",
        display_rel(to)
    )
}

/// `fs::rename`, except that an existing `dst` is an `AlreadyExists` error
/// rather than replaced — atomically, where the platform can: `fs::rename`
/// replaces a file on every platform, so checking first and renaming after
/// still let one that appeared in between be overwritten. A filesystem that
/// can't refuse atomically (some network shares) gets the check-then-rename.
fn rename_no_replace(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use windows::core::HSTRING;
        use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVE_FILE_FLAGS};
        let (from, to) = (HSTRING::from(src), HSTRING::from(dst));
        // No MOVEFILE_REPLACE_EXISTING, so an existing `dst` fails.
        // SAFETY: both strings outlive the call.
        unsafe { MoveFileExW(&from, &to, MOVE_FILE_FLAGS(0)) }
            // The HRESULT wraps a Win32 error code in its low 16 bits.
            .map_err(|e| std::io::Error::from_raw_os_error(e.code().0 & 0xFFFF))
    }
    #[cfg(unix)]
    {
        #[cfg(any(all(target_os = "linux", target_env = "gnu"), target_os = "macos"))]
        {
            use std::ffi::CString;
            use std::os::unix::ffi::OsStrExt;
            let from = CString::new(src.as_os_str().as_bytes())?;
            let to = CString::new(dst.as_os_str().as_bytes())?;
            // SAFETY: two NUL-terminated paths that outlive the call.
            #[cfg(target_os = "linux")]
            let refused = unsafe {
                libc::renameat2(
                    libc::AT_FDCWD,
                    from.as_ptr(),
                    libc::AT_FDCWD,
                    to.as_ptr(),
                    libc::RENAME_NOREPLACE,
                )
            };
            // SAFETY: as above.
            #[cfg(target_os = "macos")]
            let refused =
                unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) };
            if refused == 0 {
                return Ok(());
            }
            let e = std::io::Error::last_os_error();
            if !matches!(e.raw_os_error(), Some(libc::EINVAL | libc::ENOSYS | libc::ENOTSUP)) {
                return Err(e);
            }
        }
        if dst.symlink_metadata().is_ok() {
            return Err(std::io::ErrorKind::AlreadyExists.into());
        }
        fs::rename(src, dst)
    }
}

/// The path `src` takes when `to` changes nothing but the case of its own
/// name, or `None` when `to` asks for anything else.
fn case_renamed(src: &Path, to: &str) -> Option<PathBuf> {
    let wanted = vet_relative(to).ok()?.file_name()?.to_os_string();
    let current = src.file_name()?;
    let same_letters =
        wanted.to_string_lossy().to_lowercase() == current.to_string_lossy().to_lowercase();
    (wanted != current && same_letters).then(|| src.with_file_name(wanted))
}

/// Whether `a` and `b` open one directory entry — the same file id, links
/// not followed. Two spellings of a name do on a case-insensitive
/// filesystem; on a case-sensitive one `Notes.md` is an entry of its own.
/// Anything that can't be opened counts as different.
fn same_entry(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    let id = |p: &Path| {
        use std::os::unix::fs::MetadataExt as _;
        fs::symlink_metadata(p).ok().map(|m| (m.dev(), m.ino()))
    };
    #[cfg(windows)]
    let id = |p: &Path| {
        use std::os::windows::fs::OpenOptionsExt as _;
        use std::os::windows::io::AsRawHandle as _;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT,
        };
        // No access asked for, just the id; the flags open a directory, and
        // a link as itself.
        let file = fs::OpenOptions::new()
            .access_mode(0)
            .custom_flags((FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).0)
            .open(p)
            .ok()?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: `file` keeps the handle open for the call, and `info` is
        // a struct of plain integers the call fills in.
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }.ok()?;
        Some((info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow))
    };
    matches!((id(a), id(b)), (Some(x), Some(y)) if x == y)
}

pub fn dispatch_delete_file(root: &Path, args: &Value) -> McpCallResult {
    let Some(rel) = args.get("path").and_then(|v| v.as_str()) else {
        return err("missing required `path` argument (string)");
    };
    let target = match resolve_entry(root, rel) {
        Ok(p) => p,
        Err(e) => return err(e),
    };
    if target == root {
        return err("the workspace root itself can't be deleted");
    }
    // Not followed: for a link, this describes the link.
    let meta = match fs::symlink_metadata(&target) {
        Ok(m) => m,
        Err(e) => return err(format!("`{}` is not readable: {e}", display_rel(rel))),
    };
    let shown = rel_display(root, &target);
    if meta.file_type().is_symlink() {
        // Only the link goes; what it points at — possibly outside the
        // workspace — is untouched. Windows keeps a link to a directory (and
        // a junction) as a directory entry, which only `remove_dir` removes.
        #[cfg(windows)]
        let dir_link = {
            use std::os::windows::fs::FileTypeExt;
            meta.file_type().is_symlink_dir()
        };
        #[cfg(not(windows))]
        let dir_link = false;
        let removed = if dir_link {
            fs::remove_dir(&target)
        } else {
            fs::remove_file(&target)
        };
        return match removed {
            Ok(()) => ok(format!(
                "Deleted the link `{shown}`; what it pointed to was not touched."
            )),
            Err(e) => err(format!("couldn't delete `{shown}`: {e}")),
        };
    }
    if meta.is_dir() {
        let non_empty = fs::read_dir(&target)
            .map(|mut rd| rd.next().is_some())
            .unwrap_or(true);
        if non_empty {
            return err(format!(
                "`{shown}/` is not empty. delete_file removes one file or one \
                 empty directory per call — delete its contents first."
            ));
        }
        return match fs::remove_dir(&target) {
            Ok(()) => ok(format!("Deleted directory `{shown}/`.")),
            Err(e) => err(format!("couldn't delete `{shown}/`: {e}")),
        };
    }
    match fs::remove_file(&target) {
        Ok(()) => ok(format!("Deleted `{shown}` ({}).", human_size(meta.len()))),
        Err(e) => err(format!("couldn't delete `{shown}`: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A workspace with a couple of files. Returns the canonical root, which
    /// is what the real caller passes (`commands::chat_stream` canonicalizes
    /// the stored path every turn).
    fn workspace() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().expect("canonicalize root");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("README.md"), "# Title\nsecond line\n").unwrap();
        fs::write(
            root.join("src/main.rs"),
            "fn main() {\n    println!(\"hi\");\n}\n",
        )
        .unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), "module.exports={}\n").unwrap();
        (dir, root)
    }

    // ---- sandbox -------------------------------------------------------

    #[test]
    fn parent_traversal_is_refused() {
        let (_d, root) = workspace();
        for attempt in ["../secrets.txt", "src/../../outside", "a/b/../../../etc/passwd"] {
            let r = dispatch_read_file(&root, &json!({ "path": attempt }));
            assert!(r.is_error, "{attempt} should be refused");
            assert!(
                r.content_text.contains(".."),
                "{attempt} should say why: {}",
                r.content_text
            );
        }
    }

    #[test]
    fn absolute_paths_are_refused() {
        let (_d, root) = workspace();
        for attempt in ["/etc/passwd", "C:\\Windows\\win.ini"] {
            let r = dispatch_read_file(&root, &json!({ "path": attempt }));
            assert!(r.is_error, "{attempt} should be refused");
        }
    }

    #[test]
    fn writes_cannot_escape_the_root() {
        let (_d, root) = workspace();
        let r = dispatch_write_file(
            &root,
            &json!({ "path": "../escaped.txt", "content": "x" }),
        );
        assert!(r.is_error);
        assert!(
            !root.parent().unwrap().join("escaped.txt").exists(),
            "a file was created outside the workspace"
        );
    }

    #[test]
    fn moves_and_deletes_cannot_escape_the_root() {
        let (_d, root) = workspace();
        let m = dispatch_move_file(
            &root,
            &json!({ "from": "README.md", "to": "../escaped.md" }),
        );
        assert!(m.is_error, "{}", m.content_text);
        assert!(root.join("README.md").exists(), "the file was moved out");

        let d = dispatch_delete_file(&root, &json!({ "path": "../something" }));
        assert!(d.is_error);
        for attempt in [".", ""] {
            let d = dispatch_delete_file(&root, &json!({ "path": attempt }));
            assert!(d.is_error, "deleting the root via `{attempt}` should be refused");
            assert!(root.exists());
        }
    }

    /// The prefix check, not the `..` check, is what stops a link out of the
    /// tree — so exercise it directly. Unix-only: creating a symlink on
    /// Windows needs either developer mode or elevation.
    #[cfg(unix)]
    #[test]
    fn symlink_out_of_the_workspace_is_refused() {
        let (_d, root) = workspace();
        let outside = tempfile::TempDir::new().unwrap();
        fs::write(outside.path().join("secret.txt"), "classified\n").unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("link")).unwrap();

        let r = dispatch_read_file(&root, &json!({ "path": "link/secret.txt" }));
        assert!(r.is_error, "symlink escape should be refused");
        assert!(!r.content_text.contains("classified"));

        // And the same link must not be a write path out either.
        let w = dispatch_write_file(
            &root,
            &json!({ "path": "link/planted.txt", "content": "x" }),
        );
        assert!(w.is_error, "write through an escaping symlink should be refused");
        assert!(!outside.path().join("planted.txt").exists());

        // Nor a delete or move target.
        let d = dispatch_delete_file(&root, &json!({ "path": "link/secret.txt" }));
        assert!(d.is_error);
        assert!(outside.path().join("secret.txt").exists());
        let m = dispatch_move_file(
            &root,
            &json!({ "from": "README.md", "to": "link/moved.md" }),
        );
        assert!(m.is_error);
        assert!(root.join("README.md").exists());
    }

    /// `search_files` reads with `fs::read`, which follows symlinks — so the
    /// walker must never hand it one. Unix-only for the same reason as the
    /// test above: symlink creation on Windows needs elevation.
    #[cfg(unix)]
    #[test]
    fn search_does_not_read_through_a_symlinked_file() {
        let (_d, root) = workspace();
        let outside = tempfile::TempDir::new().unwrap();
        let secret = outside.path().join("secret.txt");
        fs::write(&secret, "SUPERSECRETTOKEN\n").unwrap();
        std::os::unix::fs::symlink(&secret, root.join("innocent.txt")).unwrap();

        let r = dispatch_search_files(&root, &json!({ "pattern": "SUPERSECRETTOKEN" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(
            r.content_text.contains("No matches"),
            "search read through a symlink: {}",
            r.content_text
        );
    }

    #[cfg(windows)]
    #[test]
    fn display_path_drops_the_verbatim_prefix() {
        assert_eq!(
            display_path(Path::new(r"\\?\C:\Users\me\code")),
            r"C:\Users\me\code"
        );
        // And the real thing: a canonical temp dir reads like a normal path.
        let (_d, root) = workspace();
        assert!(!display_path(&root).starts_with(r"\\?\"));
    }

    /// Through the `\\?\` root Windows applies none of its own name checks,
    /// so these would reach the disk literally — a hidden data stream, a
    /// file Explorer can't delete, or (`x/C:foo`) a drive-relative path
    /// that swaps the file the approval card named for another one.
    #[cfg(windows)]
    #[test]
    fn names_windows_would_misread_are_refused() {
        let (_d, root) = workspace();
        let before: Vec<_> = fs::read_dir(&root).unwrap().flatten().map(|e| e.file_name()).collect();
        for attempt in [
            "x/C:foo",
            "notes/C:uninstall.exe",
            "sub/C:",
            "a.txt:hidden",
            "setup.exe:Zone.Identifier",
            "CON",
            "nul.txt",
            "Com1",
            "LPT9.log",
            "trail.",
            "space /f.txt",
            "dir./f.txt",
        ] {
            let w = dispatch_write_file(&root, &json!({ "path": attempt, "content": "x" }));
            assert!(w.is_error, "write to {attempt:?} should be refused");
            let r = dispatch_read_file(&root, &json!({ "path": attempt }));
            assert!(r.is_error, "read of {attempt:?} should be refused");
        }
        // `::$DATA` names the file's own contents: deleting "that" would
        // delete README.md itself.
        let d = dispatch_delete_file(&root, &json!({ "path": "README.md::$DATA" }));
        assert!(d.is_error, "{}", d.content_text);
        assert!(root.join("README.md").exists());
        let after: Vec<_> = fs::read_dir(&root).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(before, after, "a refused name still created something");

        // Near misses are ordinary names.
        for fine in ["console.log", "com10.txt", "conf.d/app.toml", ".env"] {
            let w = dispatch_write_file(&root, &json!({ "path": fine, "content": "x" }));
            assert!(!w.is_error, "{fine}: {}", w.content_text);
        }
    }

    /// A right-to-left override makes the approval card show a different
    /// name from the one written (`\u{202E}txt.exe` reads as `exe.txt`).
    #[test]
    fn text_direction_characters_in_names_are_refused() {
        let (_d, root) = workspace();
        let w = dispatch_write_file(&root, &json!({ "path": "\u{202E}txt.exe", "content": "x" }));
        assert!(w.is_error, "{}", w.content_text);
        let w = dispatch_write_file(&root, &json!({ "path": "a\tb.txt", "content": "x" }));
        assert!(w.is_error, "{}", w.content_text);
    }

    /// Invisible characters too: `main\u{200B}.rs` is a lookalike of
    /// `main.rs`, and HFS+ ignores `\u{200C}` in `.g\u{200C}it`, making it
    /// `.git` — past the guard on `.git` (B3-06).
    #[test]
    fn invisible_characters_in_names_are_refused() {
        let (_d, root) = workspace();
        for path in ["src/main\u{200B}.rs", ".g\u{200C}it/hooks/pre-commit", "a\u{2028}b.txt", "x\u{FEFF}.py"] {
            let w = dispatch_write_file(&root, &json!({ "path": path, "content": "x" }));
            assert!(w.is_error, "{path:?}: {}", w.content_text);
            assert!(w.content_text.contains("invisible"), "{}", w.content_text);
        }
        let ok = dispatch_write_file(&root, &json!({ "path": "zażółć.txt", "content": "x" }));
        assert!(!ok.is_error, "{}", ok.content_text);
    }

    /// A hardlink canonicalizes to its name inside the workspace, but shares
    /// its data with the other names. Writes and edits must give the
    /// workspace name its own file rather than change the shared one — a
    /// package store outside the folder, in real life.
    #[test]
    fn writes_leave_other_hardlinks_to_the_file_alone() {
        let (_d, root) = workspace();
        let outside = tempfile::TempDir::new().unwrap();
        let shared = outside.path().join("store.js");
        fs::write(&shared, "export const v = 1;\n").unwrap();
        fs::hard_link(&shared, root.join("linked.js")).expect("hardlink");

        let e = dispatch_edit_file(
            &root,
            &json!({ "path": "linked.js", "old_text": "v = 1", "new_text": "v = 2" }),
        );
        assert!(!e.is_error, "{}", e.content_text);
        let w = dispatch_write_file(&root, &json!({ "path": "linked.js", "content": "// mine\n" }));
        assert!(!w.is_error, "{}", w.content_text);

        assert_eq!(fs::read_to_string(root.join("linked.js")).unwrap(), "// mine\n");
        assert_eq!(fs::read_to_string(&shared).unwrap(), "export const v = 1;\n");
        let leftovers: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".loach-write-"))
            .collect();
        assert!(leftovers.is_empty(), "temp files left behind");
    }

    #[test]
    fn read_only_files_are_not_written() {
        let (_d, root) = workspace();
        let path = root.join("README.md");
        let mut perms = fs::metadata(&path).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&path, perms.clone()).unwrap();

        let w = dispatch_write_file(&root, &json!({ "path": "README.md", "content": "gone\n" }));
        assert!(w.is_error, "{}", w.content_text);
        assert_eq!(fs::read_to_string(&path).unwrap(), "# Title\nsecond line\n");

        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        fs::set_permissions(&path, perms).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn writes_keep_the_file_mode() {
        use std::os::unix::fs::PermissionsExt;
        let (_d, root) = workspace();
        let script = root.join("run.sh");
        fs::write(&script, "#!/bin/sh\necho old\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let w = dispatch_write_file(&root, &json!({ "path": "run.sh", "content": "#!/bin/sh\necho new\n" }));
        assert!(!w.is_error, "{}", w.content_text);
        assert_eq!(fs::metadata(&script).unwrap().permissions().mode() & 0o777, 0o755);

        // A private file stays private (it is also created that way, so it
        // isn't readable by others while the write is in flight).
        let env = root.join(".env");
        fs::write(&env, "TOKEN=old\n").unwrap();
        fs::set_permissions(&env, fs::Permissions::from_mode(0o600)).unwrap();
        let w = dispatch_write_file(&root, &json!({ "path": ".env", "content": "TOKEN=new\n" }));
        assert!(!w.is_error, "{}", w.content_text);
        assert_eq!(fs::metadata(&env).unwrap().permissions().mode() & 0o777, 0o600);
    }

    /// The same for a Linux ACL: `bob` may read the file and its group may
    /// not. The mode alone reads `0640` (the ACL's mask), which gave the
    /// group a file that kept it out, and bob nothing.
    #[cfg(target_os = "linux")]
    #[test]
    fn writes_keep_a_linux_acl() {
        use std::os::unix::fs::PermissionsExt;
        const ACL: &str = "system.posix_acl_access";
        let (_d, root) = workspace();
        let path = root.join("shared.txt");
        fs::write(&path, "old\n").unwrap();
        // Version 2, then tag, permissions and id: the owner, user 1234, the
        // group, the mask and everyone else.
        let mut acl = 2u32.to_le_bytes().to_vec();
        for (tag, perm, id) in [
            (0x01u16, 6u16, u32::MAX),
            (0x02, 4, 1234),
            (0x04, 0, u32::MAX),
            (0x10, 4, u32::MAX),
            (0x20, 0, u32::MAX),
        ] {
            acl.extend(tag.to_le_bytes());
            acl.extend(perm.to_le_bytes());
            acl.extend(id.to_le_bytes());
        }
        if xattr::set(&path, ACL, &acl).is_err() {
            return; // a filesystem without ACLs
        }
        xattr::set(&path, "user.note", b"kept").unwrap();

        let w = dispatch_write_file(&root, &json!({ "path": "shared.txt", "content": "new\n" }));
        assert!(!w.is_error, "{}", w.content_text);
        assert_eq!(fs::read_to_string(&path).unwrap(), "new\n");
        assert_eq!(xattr::get(&path, ACL).unwrap(), Some(acl));
        assert_eq!(xattr::get(&path, "user.note").unwrap().as_deref(), Some(&b"kept"[..]));
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o640);
    }

    /// The Windows side of the test above: a file's own ACL — inheritance cut
    /// down to one grant, or an extra grant beside what the folder hands
    /// down — comes through an edit and a write as it was, where the new file
    /// used to take only the folder's.
    #[cfg(windows)]
    #[test]
    fn writes_keep_the_file_acl() {
        use std::process::Command;
        let (_d, root) = workspace();
        let owner_only = format!("{}:(F)", std::env::var("USERNAME").expect("USERNAME"));
        // BUILTIN\Users by SID, so the name doesn't depend on the locale.
        let cases: [(&str, &[&str]); 2] = [
            ("private.env", &["/inheritance:r", "/grant:r", &owner_only]),
            ("shared.txt", &["/grant", "*S-1-5-32-545:(R)"]),
        ];
        for (name, grant) in cases {
            let path = root.join(name);
            fs::write(&path, "TOKEN=old\n").unwrap();
            let shown = dunce::simplified(&path).to_owned();
            let Ok(granted) = Command::new("icacls").arg(&shown).args(grant).output() else {
                eprintln!("icacls unavailable; skipping");
                return;
            };
            assert!(granted.status.success(), "icacls {grant:?}: {granted:?}");
            let acl = || {
                let out = Command::new("icacls").arg(&shown).output().unwrap();
                String::from_utf8_lossy(&out.stdout).into_owned()
            };
            let before = acl();

            let r = if name == "private.env" {
                dispatch_edit_file(&root, &json!({ "path": name, "old_text": "old", "new_text": "new" }))
            } else {
                dispatch_write_file(&root, &json!({ "path": name, "content": "TOKEN=new\n" }))
            };
            assert!(!r.is_error, "{}", r.content_text);
            assert_eq!(fs::read_to_string(&path).unwrap(), "TOKEN=new\n");
            assert_eq!(acl(), before, "{name}");
        }
    }

    /// Nor the files read in as instructions: LOACHFILE.md at the root,
    /// CLAUDE.md / AGENTS.md at any depth, and anything in a skills folder.
    #[test]
    fn calls_on_instruction_files_are_recognised() {
        let (_d, root) = workspace();
        let skills = root.join("home/.agents/skills");
        fs::create_dir_all(&skills).unwrap();
        // A skills folder not made yet still counts: a write creates it.
        let dirs = [skills, root.join("other/.agents/skills")];
        let hit = |args: Value| touches_instructions(&root, &args, &dirs);
        assert!(hit(json!({ "path": "other/.agents/skills/x/SKILL.md" })));
        assert!(hit(json!({ "path": "other/.AGENTS/Skills/x/SKILL.md" })));
        assert!(hit(json!({ "from": "notes.md", "to": "other/.agents/skills/x/run.py" })));
        assert!(!hit(json!({ "path": "other/.agents/notes.md" })));
        // A folder moved to where the skills folder's parent belongs, or that
        // parent moved away.
        assert!(hit(json!({ "from": "x", "to": "other/.agents" })));
        assert!(hit(json!({ "from": "home", "to": "old" })));
        assert!(!hit(json!({ "from": "x", "to": "other/docs" })));

        assert!(hit(json!({ "path": "LOACHFILE.md" })));
        assert!(hit(json!({ "path": "./loachfile.MD" })));
        assert!(hit(json!({ "path": "CLAUDE.md" })));
        assert!(hit(json!({ "path": "src/AGENTS.md" })));
        assert!(hit(json!({ "from": "notes.md", "to": "docs/claude.md" })));
        assert!(hit(json!({ "path": "CLAUDE.local.md" })));
        assert!(hit(json!({ "path": "src/agents.override.MD" })));
        assert!(hit(json!({ "path": "home/.agents/skills/helper/SKILL.md" })));
        // Loach reads only the root's LOACHFILE.md.
        assert!(!hit(json!({ "path": "docs/LOACHFILE.md" })));
        assert!(!hit(json!({ "path": "README.md" })));
        assert!(!hit(json!({ "path": "src/main.rs" })));
    }

    /// A root instructions file that is a link: what it points at is what
    /// Loach reads, so a write there asks too, whatever it's called.
    #[cfg(unix)]
    #[test]
    fn the_target_of_a_linked_instructions_file_is_recognised() {
        let (_d, root) = workspace();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("docs/guide.md"), "Be terse.\n").unwrap();
        std::os::unix::fs::symlink("docs/guide.md", root.join("AGENTS.md")).unwrap();
        let hit = |args: Value| touches_instructions(&root, &args, &[]);
        assert!(hit(json!({ "path": "docs/guide.md" })));
        assert!(hit(json!({ "from": "docs/guide.md", "to": "docs/old.md" })));
        assert!(hit(json!({ "from": "docs", "to": "old" })));
        assert!(!hit(json!({ "path": "docs/other.md" })));
    }

    /// B3-14: a junction — the link Windows makes without privilege (pnpm
    /// makes them) — is no way out of the workspace either. Pinned here
    /// because every other link test needs a symlink, which CI can't make.
    #[cfg(windows)]
    #[test]
    fn a_junction_out_of_the_workspace_is_not_followed() {
        let (_d, root) = workspace();
        let outside = tempfile::TempDir::new().unwrap();
        fs::write(outside.path().join("secret.txt"), "SUPERSECRETTOKEN\n").unwrap();
        let link = dunce::simplified(&root).join("link");
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(dunce::simplified(outside.path()))
            .output()
            .expect("cmd");
        assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stdout));

        let r = dispatch_read_file(&root, &json!({ "path": "link/secret.txt" }));
        assert!(r.is_error && !r.content_text.contains("SUPERSECRETTOKEN"), "{}", r.content_text);
        let w = dispatch_write_file(&root, &json!({ "path": "link/planted.txt", "content": "x" }));
        assert!(w.is_error, "{}", w.content_text);
        assert!(!outside.path().join("planted.txt").exists());
        let m = dispatch_move_file(&root, &json!({ "from": "README.md", "to": "link/moved.md" }));
        assert!(m.is_error, "{}", m.content_text);
        assert!(root.join("README.md").exists());
        let s = dispatch_search_files(&root, &json!({ "pattern": "SUPERSECRETTOKEN" }));
        assert!(s.content_text.contains("No matches"), "{}", s.content_text);
        let l = dispatch_list_directory(&root, &json!({ "path": ".", "depth": 3 }));
        assert!(!l.content_text.contains("secret.txt"), "{}", l.content_text);

        let d = dispatch_delete_file(&root, &json!({ "path": "link" }));
        assert!(!d.is_error, "{}", d.content_text);
        assert!(fs::symlink_metadata(&link).is_err(), "the junction is still there");
        assert!(outside.path().join("secret.txt").exists(), "the junction's target was emptied");
    }

    /// B3-08: names are compared by Unicode case, as NTFS and APFS fold them.
    #[test]
    fn git_and_instruction_names_match_unicode_lookalikes() {
        let (_d, root) = workspace();
        assert!(touches_git_dir(&root, &json!({ "path": ".pre-commıt-config.yaml" })));
        assert!(touches_git_dir(&root, &json!({ "path": ".githookſ/pre-push" })));
        assert!(is_lefthook_config("Lefthook-Local.YML"));
        assert!(touches_instructions(&root, &json!({ "path": "AGENTſ.md" }), &[]));
        assert!(touches_instructions(&root, &json!({ "path": "LOACHFıLE.md" }), &[]));
        assert!(!touches_git_dir(&root, &json!({ "path": "src/main.rs" })));
    }

    /// No standing grant covers `.git`: hooks and config there run commands.
    #[test]
    fn calls_into_a_git_directory_are_recognised() {
        let (_d, root) = workspace();
        fs::create_dir_all(root.join(".git/hooks")).unwrap();
        assert!(touches_git_dir(&root, &json!({ "path": ".git/hooks/pre-commit" })));
        assert!(touches_git_dir(&root, &json!({ "from": "README.md", "to": ".GIT/config" })));
        assert!(!touches_git_dir(&root, &json!({ "path": "src/main.rs" })));
        assert!(!touches_git_dir(&root, &json!({ "path": ".gitignore" })));
    }

    /// Hook folders and the pre-commit config run commands on the user's
    /// next commit just as `.git/hooks` does, so no grant covers them either.
    #[test]
    fn hook_folders_and_the_pre_commit_config_are_recognised() {
        for p in [
            ".husky/pre-commit",
            ".githooks/post-checkout",
            ".pre-commit-config.yaml",
            "sub/.Pre-Commit-Config.yaml",
            ".HUSKY/_/h",
            // lefthook (B3-03).
            "lefthook.yml",
            ".lefthook.yaml",
            "lefthook-local.yml",
            ".config/lefthook.toml",
            "Lefthook.JSON",
        ] {
            assert!(runs_with_git(Path::new(p)), "{p}");
        }
        for p in [
            ".husky-notes.md",
            "pre-commit-config.yaml",
            ".github/workflows/ci.yml",
            "docs/githooks.md",
            "docs/lefthook.md",
            "lefthook-ci.yml",
        ] {
            assert!(!runs_with_git(Path::new(p)), "{p}");
        }
        let (_d, root) = workspace();
        assert!(touches_git_dir(&root, &json!({ "from": "a.yaml", "to": ".pre-commit-config.yaml" })));
    }

    /// Whatever folder the repository's `core.hooksPath` names runs its
    /// hooks, so no grant covers it, called `.husky` or not (B3-03).
    #[test]
    fn the_configured_hooks_folder_is_recognised() {
        let (_d, root) = workspace();
        fs::create_dir_all(root.join(".git")).unwrap();
        let config = |text: &str| fs::write(root.join(".git/config"), text).unwrap();
        let hook = json!({ "path": "tools/hooks/pre-commit" });
        assert!(!touches_git_dir(&root, &hook), "no hooksPath set");

        config("[core]\n\tbare = false\n\thooksPath = tools/hooks ; husky's folder\n");
        assert!(touches_git_dir(&root, &hook));
        assert!(touches_git_dir(&root, &json!({ "from": "a.sh", "to": "tools/hooks/post-merge" })));
        assert!(!touches_git_dir(&root, &json!({ "path": "tools/build.sh" })));
        // Not made yet, so spelled as the call spells it.
        assert!(touches_git_dir(&root, &json!({ "path": "Tools/Hooks/pre-commit" })));
        // Its parent moved away, and another folder moved into its place.
        assert!(touches_git_dir(&root, &json!({ "from": "tools", "to": "old" })));
        assert!(touches_git_dir(&root, &json!({ "from": "x", "to": "tools" })));
        assert!(!touches_git_dir(&root, &json!({ "from": "x", "to": "docs" })));

        // Quoted, and the last setting wins.
        config("[core]\n\thooksPath = elsewhere\n[remote \"origin\"]\n\turl = x\n[CORE]\n\thookspath = \"scripts/git hooks\"\n");
        assert!(touches_git_dir(&root, &json!({ "path": "scripts/git hooks/pre-push" })));
        assert!(!touches_git_dir(&root, &json!({ "path": "elsewhere/pre-push" })));

        // A hooksPath outside [core] is no setting at all.
        config("[alias]\n\thooksPath = tools/hooks\n");
        assert!(!touches_git_dir(&root, &hook));

        // A repository inside the workspace has its own.
        fs::create_dir_all(root.join("proj/.git")).unwrap();
        fs::write(root.join("proj/.git/config"), "[core]\n\thooksPath = tools/hooks\n").unwrap();
        assert!(touches_git_dir(&root, &json!({ "path": "proj/tools/hooks/pre-commit" })));
        assert!(!touches_git_dir(&root, &json!({ "path": "proj/src/main.rs" })));
        assert!(!touches_git_dir(&root, &hook));
    }

    /// A folder with `HEAD`, `objects/` and `refs/` is a bare repository to
    /// git, whose `config` can name a `core.fsmonitor` command. A write into
    /// one, or the write that completes one, always asks.
    #[test]
    fn writes_into_a_bare_repository_layout_are_recognised() {
        let (_d, root) = workspace();
        fs::create_dir_all(root.join("x/objects")).unwrap();
        fs::write(root.join("x/HEAD"), "ref: refs/heads/main\n").unwrap();
        // Not a repository yet: `refs/` is missing.
        assert!(!touches_git_dir(&root, &json!({ "path": "x/config" })));
        // …but the write that adds it would make one.
        assert!(touches_git_dir(&root, &json!({ "path": "x/refs/heads/main" })));
        fs::create_dir_all(root.join("x/refs")).unwrap();
        assert!(touches_git_dir(&root, &json!({ "path": "x/config" })));
        assert!(touches_git_dir(&root, &json!({ "path": "x/hooks/deep/file" })));
        assert!(touches_git_dir(&root, &json!({ "from": "README.md", "to": "x/description" })));
        assert!(!touches_git_dir(&root, &json!({ "path": "src/main.rs" })));
        assert!(!touches_git_dir(&root, &json!({ "path": "xy/config" })));

        // A workspace that is itself a git directory: everything in it asks.
        let (_d2, bare) = workspace();
        fs::create_dir_all(bare.join("objects")).unwrap();
        fs::create_dir_all(bare.join("refs")).unwrap();
        fs::write(bare.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        assert!(touches_git_dir(&bare, &json!({ "path": "config" })));
    }

    /// The approval card shows the path as the model wrote it, so a Windows
    /// short name that opens a differently named file must be refused. The
    /// comparison is tested on its own: whether a volume generates short
    /// names is a per-machine setting.
    #[test]
    fn short_name_aliases_are_told_apart_from_real_names() {
        assert!(looks_like_short_name("IMPORT~1.MD"));
        assert!(looks_like_short_name("PROGRA~12"));
        assert!(!looks_like_short_name("notes~.md"));
        assert!(!looks_like_short_name("file.txt"));
        // A short name standing for a longer one.
        assert!(is_short_name_alias("IMPORT~1.MD", "important-notes.md"));
        assert!(is_short_name_alias("GIT~1", ".git"));
        // The file really has that name, in any case.
        assert!(!is_short_name_alias("import~1.md", "IMPORT~1.MD"));
        assert!(!is_short_name_alias("backup~1.txt", "backup~1.txt"));
        // Names not shaped like a short name — a case change, a link to a
        // differently named target — are the sandbox's business, not this.
        assert!(!is_short_name_alias("notes.md", "Notes.md"));
        assert!(!is_short_name_alias("docs", "documentation"));

        // A real file literally named like a short name still works.
        let (_d, root) = workspace();
        fs::write(root.join("backup~1.txt"), "x").unwrap();
        let w = dispatch_write_file(&root, &json!({ "path": "backup~1.txt", "content": "y" }));
        assert!(!w.is_error, "{}", w.content_text);
    }

    /// Where the volume does generate short names, every path through one is
    /// refused and the long-named file is left alone.
    #[cfg(windows)]
    #[test]
    fn a_short_name_alias_is_refused_on_disk() {
        use windows::core::HSTRING;
        use windows::Win32::Storage::FileSystem::GetShortPathNameW;
        let (_d, root) = workspace();
        let long = root.join("important-notes-for-taxes.md");
        fs::write(&long, "original\n").unwrap();
        let mut buf = [0u16; 1024];
        // SAFETY: the path outlives the call, and the buffer length is passed.
        let n = unsafe { GetShortPathNameW(&HSTRING::from(long.as_path()), Some(&mut buf)) } as usize;
        let short = PathBuf::from(String::from_utf16_lossy(&buf[..n.min(buf.len())]));
        let short_name = short.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if !looks_like_short_name(&short_name) {
            eprintln!("8.3 names are off on this volume; skipping");
            return;
        }
        let w = dispatch_write_file(&root, &json!({ "path": short_name, "content": "changed\n" }));
        assert!(w.is_error && w.content_text.contains("short (8.3) name"), "{}", w.content_text);
        let e = dispatch_edit_file(
            &root,
            &json!({ "path": short_name, "old_text": "original", "new_text": "changed" }),
        );
        assert!(e.is_error, "{}", e.content_text);
        let d = dispatch_delete_file(&root, &json!({ "path": short_name }));
        assert!(d.is_error, "{}", d.content_text);
        let m = dispatch_move_file(&root, &json!({ "from": short_name, "to": "moved.md" }));
        assert!(m.is_error, "{}", m.content_text);
        assert_eq!(fs::read_to_string(&long).unwrap(), "original\n");
    }

    #[test]
    fn write_target_size_tells_a_new_file_from_an_overwrite() {
        let (_d, root) = workspace();
        assert_eq!(write_target_size(&root, &json!({ "path": "new.txt" })), Some(None));
        assert_eq!(
            write_target_size(&root, &json!({ "path": "README.md" })),
            Some(Some("# Title\nsecond line\n".len() as u64))
        );
        assert_eq!(write_target_size(&root, &json!({ "path": "../outside.txt" })), None);
        assert_eq!(write_target_size(&root, &json!({})), None);
    }

    #[test]
    fn a_new_file_that_appeared_meanwhile_is_refused() {
        let (_d, root) = workspace();
        let args = json!({ "path": "notes.md", "content": "the model's" });
        assert!(created_meanwhile(&root, &args).is_none());
        fs::write(root.join("notes.md"), "mine").unwrap();
        let refused = created_meanwhile(&root, &args).unwrap();
        assert!(refused.is_error);
        assert!(refused.content_text.contains("notes.md"), "{}", refused.content_text);
    }

    /// A UTF-8 file with a damaged byte can be read and replaced whole, never
    /// edited: the edit would write the damage back as something else.
    #[test]
    fn a_damaged_utf8_file_is_read_and_replaced_but_not_edited() {
        let (_d, root) = workspace();
        let path = root.join("menu.txt");
        let damaged = ["café, żurek\n".as_bytes(), b"\xE9\n"].concat();
        fs::write(&path, &damaged).unwrap();
        let read = dispatch_read_file(&root, &json!({ "path": "menu.txt" }));
        assert!(read.content_text.contains("café, żurek"), "{}", read.content_text);
        let edit = json!({ "path": "menu.txt", "old_text": "żurek", "new_text": "żurek — 12 zł" });
        assert!(dispatch_edit_file(&root, &edit).is_error);
        assert_eq!(fs::read(&path).unwrap(), damaged);
        let whole = json!({ "path": "menu.txt", "content": "café, żurek\né\n" });
        assert!(!dispatch_write_file(&root, &whole).is_error);
        assert_eq!(fs::read_to_string(&path).unwrap(), "café, żurek\né\n");
    }

    // ---- reading -------------------------------------------------------

    #[test]
    fn read_file_numbers_lines() {
        let (_d, root) = workspace();
        let r = dispatch_read_file(&root, &json!({ "path": "README.md" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("     1\t# Title"));
        assert!(r.content_text.contains("     2\tsecond line"));
    }

    #[test]
    fn read_file_pages_with_start_and_max() {
        let (_d, root) = workspace();
        let r = dispatch_read_file(
            &root,
            &json!({ "path": "src/main.rs", "start_line": 2, "max_lines": 1 }),
        );
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("     2\t    println!"));
        assert!(!r.content_text.contains("fn main"));
        assert!(r.content_text.contains("start_line 3"));
    }

    /// An empty file used to come back as an empty string, and with a
    /// `start_line` past 1 it hit an inverted slice range and panicked.
    #[test]
    fn read_file_handles_an_empty_file() {
        let (_d, root) = workspace();
        fs::write(root.join("empty.txt"), "").unwrap();
        let r = dispatch_read_file(&root, &json!({ "path": "empty.txt" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("is empty"), "{}", r.content_text);

        let r2 = dispatch_read_file(&root, &json!({ "path": "empty.txt", "start_line": 5 }));
        assert!(!r2.is_error, "{}", r2.content_text);
        assert!(r2.content_text.contains("is empty"));

        let past = dispatch_read_file(&root, &json!({ "path": "README.md", "start_line": 9 }));
        assert!(past.is_error);
        assert!(past.content_text.contains("past the end"));
    }

    /// A big file is paged by the tool's own budget — with the trailer that
    /// names the next `start_line` — rather than clipped by the provider's
    /// generic cap, which would swallow that hint.
    #[test]
    fn read_file_pages_a_long_file_within_the_result_cap() {
        let (_d, root) = workspace();
        let body: String = (1..=4000)
            .map(|i| format!("line number {i} with a little padding text\n"))
            .collect();
        fs::write(root.join("big.txt"), &body).unwrap();

        let r = dispatch_read_file(&root, &json!({ "path": "big.txt" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(
            r.content_text.len() <= crate::providers::MAX_TOOL_RESULT_BYTES,
            "response ({} bytes) would be clipped by the provider cap",
            r.content_text.len()
        );
        assert!(r.content_text.contains("showing lines 1-"));
        assert!(r.content_text.contains("Call read_file again with start_line"));

        // Paging from the far end reaches the last line.
        let tail = dispatch_read_file(&root, &json!({ "path": "big.txt", "start_line": 3990 }));
        assert!(tail.content_text.contains("  4000\tline number 4000"));
        assert!(!tail.content_text.contains("Call read_file again"));
    }

    #[test]
    fn read_file_clips_a_very_long_line() {
        let (_d, root) = workspace();
        let long = "x".repeat(MAX_LINE_CHARS + 500);
        fs::write(root.join("min.js"), format!("short\n{long}\nafter\n")).unwrap();
        let r = dispatch_read_file(&root, &json!({ "path": "min.js" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("line truncated"));
        assert!(r.content_text.contains("     3\tafter"), "later lines still shown");
    }

    #[test]
    fn read_file_refuses_a_huge_file_without_reading_it() {
        let (_d, root) = workspace();
        // Sparse: costs no disk, but reads as MAX + 1 bytes.
        let f = fs::File::create(root.join("huge.log")).unwrap();
        f.set_len(MAX_READ_FILE_BYTES + 1).unwrap();
        let r = dispatch_read_file(&root, &json!({ "path": "huge.log" }));
        assert!(r.is_error);
        assert!(r.content_text.contains("search_files"), "{}", r.content_text);
    }

    #[test]
    fn listing_skips_dependency_directories() {
        let (_d, root) = workspace();
        let r = dispatch_list_directory(&root, &json!({ "path": ".", "depth": 3 }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("README.md"));
        assert!(r.content_text.contains("main.rs"));
        assert!(r.content_text.contains("node_modules/  [skipped]"));
        assert!(
            !r.content_text.contains("index.js"),
            "node_modules was descended into: {}",
            r.content_text
        );
    }

    /// A file below the depth limit isn't found, but the answer says the
    /// walk stopped there instead of reading as "not in the workspace"; a
    /// deeper `path` reaches it, and a shallow tree gets no note.
    #[test]
    fn find_and_search_say_when_the_depth_limit_cut_them_short() {
        let (_d, root) = workspace();
        let deep_dir = "a/b/c/d/e/f/g/h/i";
        fs::create_dir_all(root.join(deep_dir)).unwrap();
        fs::write(root.join(deep_dir).join("deep.txt"), "needle\n").unwrap();

        let find = dispatch_find_files(&root, &json!({ "pattern": "deep.txt" }));
        assert!(find.content_text.contains("No files match"), "{}", find.content_text);
        assert!(find.content_text.contains("weren't searched"), "{}", find.content_text);
        let search = dispatch_search_files(&root, &json!({ "pattern": "needle" }));
        assert!(search.content_text.contains("No matches"), "{}", search.content_text);
        assert!(search.content_text.contains("weren't searched"), "{}", search.content_text);

        let closer = dispatch_find_files(&root, &json!({ "pattern": "deep.txt", "path": "a/b" }));
        assert!(closer.content_text.contains("deep.txt"), "{}", closer.content_text);
        assert!(!closer.content_text.contains("weren't searched"), "{}", closer.content_text);

        let (_d2, shallow) = workspace();
        let plain = dispatch_find_files(&shallow, &json!({ "pattern": "*.nothing" }));
        assert!(!plain.content_text.contains("weren't searched"), "{}", plain.content_text);
    }

    #[test]
    fn find_files_matches_names_anywhere_and_paths_when_slashed() {
        let (_d, root) = workspace();
        fs::create_dir_all(root.join("src/util")).unwrap();
        fs::write(root.join("src/util/Helpers.RS"), "").unwrap();

        // Name-only pattern: any depth, case-insensitive.
        let r = dispatch_find_files(&root, &json!({ "pattern": "*.rs" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("src/main.rs"));
        assert!(r.content_text.contains("src/util/Helpers.RS"));
        assert!(!r.content_text.contains("README"));

        // Slashed pattern: `*` stops at separators, `**` crosses them.
        let top = dispatch_find_files(&root, &json!({ "pattern": "src/*.rs" }));
        assert!(top.content_text.contains("src/main.rs"));
        assert!(!top.content_text.contains("Helpers"), "{}", top.content_text);
        let deep = dispatch_find_files(&root, &json!({ "pattern": "src/**/*.rs" }));
        assert!(deep.content_text.contains("Helpers"), "{}", deep.content_text);

        // Directories are found too, marked with a trailing slash.
        let dirs = dispatch_find_files(&root, &json!({ "pattern": "util" }));
        assert!(dirs.content_text.contains("src/util/"), "{}", dirs.content_text);

        // Skipped directories stay skipped; nothing matching is an answer,
        // not an error; a bad pattern is an error.
        let js = dispatch_find_files(&root, &json!({ "pattern": "*.js" }));
        assert!(js.content_text.contains("No files match"));
        let bad = dispatch_find_files(&root, &json!({ "pattern": "[unclosed" }));
        assert!(bad.is_error);
        assert!(bad.content_text.contains("invalid glob"));
    }

    /// Each of these found nothing: the `glob` crate has no `{a,b}`, paths
    /// here don't start with `./`, and it ignores case in ASCII only.
    #[test]
    fn find_files_takes_braces_a_leading_dot_and_any_alphabet() {
        let (_d, root) = workspace();
        fs::create_dir(root.join("src/util")).unwrap();
        for f in ["src/a.ts", "src/b.tsx", "src/util/c.ts", "Żółw.txt", "x{1}.txt"] {
            fs::write(root.join(f), "x").unwrap();
        }
        let found = |pattern: &str| {
            let r = dispatch_find_files(&root, &json!({ "pattern": pattern }));
            assert!(!r.is_error, "{pattern}: {}", r.content_text);
            r.content_text.lines().filter(|l| l.contains('.') && !l.contains(' ')).collect::<Vec<_>>().join(" ")
        };
        assert_eq!(found("*.{ts,tsx}"), "src/a.ts src/b.tsx src/util/c.ts");
        assert_eq!(found("src/{*.ts,{util,none}/*.{ts,js}}"), "src/a.ts src/util/c.ts");
        assert_eq!(found("./src/*.ts"), "src/a.ts");
        assert_eq!(found("./*.txt"), "x{1}.txt Żółw.txt");
        assert_eq!(found("*żÓŁ*"), "Żółw.txt");
        assert_eq!(found("*{1}.txt"), "x{1}.txt");
        let many = dispatch_find_files(&root, &json!({ "pattern": "{a,b}".repeat(12) }));
        assert!(many.is_error && many.content_text.contains("more than"), "{}", many.content_text);
    }

    /// A walk the entry cap cut short says so — with no match, where "no
    /// files match" would read as "not in the workspace", and with some,
    /// where it wasn't the result cap that stopped it.
    #[test]
    fn find_files_says_when_the_entry_cap_cut_it_short() {
        let (_d, root) = workspace();
        for i in 0..10 {
            fs::write(root.join(format!("f{i}.txt")), "").unwrap();
        }

        let none = find_files(&root, &json!({ "pattern": "*.nothing" }), 5);
        assert!(none.content_text.contains("stops after 5 entries"), "{}", none.content_text);

        // At most three of the first five entries aren't `.txt`.
        let some = find_files(&root, &json!({ "pattern": "*.txt" }), 5);
        assert!(some.content_text.contains("match(es) for `*.txt`"), "{}", some.content_text);
        assert!(some.content_text.contains("stopped after 5 entries"), "{}", some.content_text);
        assert!(!some.content_text.contains("result cap"), "{}", some.content_text);

        // Under the cap, a miss is a plain miss.
        let plain = dispatch_find_files(&root, &json!({ "pattern": "*.nothing" }));
        assert_eq!(plain.content_text, "No files match `*.nothing`.");
    }

    #[test]
    fn find_files_scoped_to_a_subdirectory() {
        let (_d, root) = workspace();
        let r = dispatch_find_files(&root, &json!({ "pattern": "*.md", "path": "src" }));
        assert!(r.content_text.contains("No files match"), "{}", r.content_text);
        let r = dispatch_find_files(&root, &json!({ "pattern": "*.rs", "path": "src" }));
        assert!(r.content_text.contains("src/main.rs"));
        // A slashed pattern matches relative to the root, as described…
        let r = dispatch_find_files(&root, &json!({ "pattern": "src/*.rs", "path": "src" }));
        assert!(r.content_text.contains("src/main.rs"), "{}", r.content_text);
        // …or relative to `path`.
        fs::create_dir_all(root.join("src/util")).unwrap();
        fs::write(root.join("src/util/x.rs"), "").unwrap();
        let r = dispatch_find_files(&root, &json!({ "pattern": "util/*.rs", "path": "src" }));
        assert!(r.content_text.contains("src/util/x.rs"), "{}", r.content_text);
    }

    #[test]
    fn search_finds_matches_with_line_numbers() {
        let (_d, root) = workspace();
        let r = dispatch_search_files(&root, &json!({ "pattern": "println" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("src/main.rs:2:"));
    }

    #[test]
    fn search_respects_the_extension_filter() {
        let (_d, root) = workspace();
        let r = dispatch_search_files(
            &root,
            &json!({ "pattern": "Title", "extensions": ["rs"] }),
        );
        assert!(!r.is_error);
        assert!(r.content_text.contains("No matches"));
    }

    /// Naming a skipped directory as `path` is an explicit request: the
    /// walk must not filter its own root away and answer "No matches".
    #[test]
    fn search_and_find_work_inside_an_explicitly_named_skipped_dir() {
        let (_d, root) = workspace();
        let r = dispatch_search_files(
            &root,
            &json!({ "pattern": "exports", "path": "node_modules" }),
        );
        assert!(!r.is_error, "{}", r.content_text);
        assert!(
            r.content_text.contains("node_modules/pkg/index.js:1:"),
            "{}",
            r.content_text
        );
        let f = dispatch_find_files(&root, &json!({ "pattern": "*.js", "path": "node_modules" }));
        assert!(f.content_text.contains("node_modules/pkg/index.js"), "{}", f.content_text);
    }

    #[test]
    fn search_skips_oversized_files() {
        let (_d, root) = workspace();
        // A real match at the very start, then the file is stretched past
        // the size cap (sparse, so it costs no disk): the skip must be by
        // size, not by content.
        fs::write(root.join("big.log"), "needle\n").unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(root.join("big.log"))
            .unwrap()
            .set_len(MAX_SEARCH_FILE_BYTES + 1)
            .unwrap();
        let r = dispatch_search_files(&root, &json!({ "pattern": "needle" }));
        assert!(r.content_text.contains("No matches"), "{}", r.content_text);
        assert!(r.content_text.contains("1 file(s) over 512"), "{}", r.content_text);
        assert!(r.content_text.contains("big.log"), "{}", r.content_text);
        // Not one the search was never meant to look in.
        let r = dispatch_search_files(&root, &json!({ "pattern": "needle", "extensions": ["rs"] }));
        assert!(!r.content_text.contains("big.log"), "{}", r.content_text);
    }

    /// `read_file` sends the model here for a big log, which was skipped too.
    #[test]
    fn search_reads_a_big_file_named_in_path() {
        let (_d, root) = workspace();
        let log = "filler line\n".repeat(500_000) + "the needle\n";
        assert!(log.len() as u64 > MAX_READ_FILE_BYTES);
        fs::write(root.join("big.log"), log).unwrap();
        let args = json!({ "pattern": "needle", "path": "big.log" });
        let r = dispatch_search_files(&root, &args);
        assert!(r.content_text.contains("big.log:500001: the needle"), "{}", r.content_text);

        fs::File::create(root.join("big.log")).unwrap().set_len(MAX_NAMED_SEARCH_BYTES + 1).unwrap();
        let r = dispatch_search_files(&root, &args);
        assert!(r.is_error && r.content_text.contains("the most search_files can read"), "{}", r.content_text);
    }

    #[test]
    fn search_rejects_a_bad_pattern_without_panicking() {
        let (_d, root) = workspace();
        let r = dispatch_search_files(&root, &json!({ "pattern": "(unclosed" }));
        assert!(r.is_error);
        assert!(r.content_text.contains("invalid regular expression"));
    }

    // ---- writing -------------------------------------------------------

    #[test]
    fn write_creates_missing_parents_inside_the_root() {
        let (_d, root) = workspace();
        let r = dispatch_write_file(
            &root,
            &json!({ "path": "a/b/c/new.txt", "content": "hello\n" }),
        );
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(
            fs::read_to_string(root.join("a/b/c/new.txt")).unwrap(),
            "hello\n"
        );
        assert!(r.content_text.contains("Created"));
    }

    #[test]
    fn write_over_an_existing_file_says_so() {
        let (_d, root) = workspace();
        let r = dispatch_write_file(&root, &json!({ "path": "README.md", "content": "new\n" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("Overwrote"));
        assert_eq!(fs::read_to_string(root.join("README.md")).unwrap(), "new\n");
    }

    #[test]
    fn write_over_a_crlf_file_keeps_crlf() {
        let (_d, root) = workspace();
        fs::write(root.join("win.txt"), "one\r\ntwo\r\n").unwrap();
        let r = dispatch_write_file(&root, &json!({ "path": "win.txt", "content": "x\ny\n" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(fs::read_to_string(root.join("win.txt")).unwrap(), "x\r\ny\r\n");
        // A new file takes the content as given.
        dispatch_write_file(&root, &json!({ "path": "fresh.txt", "content": "x\ny\n" }));
        assert_eq!(fs::read_to_string(root.join("fresh.txt")).unwrap(), "x\ny\n");
    }

    #[test]
    fn write_refuses_to_target_a_directory() {
        let (_d, root) = workspace();
        let r = dispatch_write_file(&root, &json!({ "path": "src", "content": "x" }));
        assert!(r.is_error);
        assert!(r.content_text.contains("directory"));
    }

    #[test]
    fn edit_replaces_a_unique_snippet() {
        let (_d, root) = workspace();
        let r = dispatch_edit_file(
            &root,
            &json!({ "path": "src/main.rs", "old_text": "\"hi\"", "new_text": "\"bye\"" }),
        );
        assert!(!r.is_error, "{}", r.content_text);
        assert!(fs::read_to_string(root.join("src/main.rs"))
            .unwrap()
            .contains("\"bye\""));
    }

    /// `read_file` shows lines without `\r`, so the model's multi-line
    /// `old_text` arrives with bare `\n`. It must still match a CRLF file,
    /// and the file must still be CRLF afterwards.
    #[test]
    fn edit_matches_and_preserves_crlf_line_endings() {
        let (_d, root) = workspace();
        fs::write(root.join("win.txt"), "alpha\r\nbeta\r\ngamma\r\n").unwrap();
        let r = dispatch_edit_file(
            &root,
            &json!({ "path": "win.txt", "old_text": "alpha\nbeta", "new_text": "ALPHA\nBETA\nNEW" }),
        );
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(
            fs::read_to_string(root.join("win.txt")).unwrap(),
            "ALPHA\r\nBETA\r\nNEW\r\ngamma\r\n"
        );
        // And an LF file is not converted.
        let lf = dispatch_edit_file(
            &root,
            &json!({ "path": "README.md", "old_text": "# Title\nsecond", "new_text": "# T\ns" }),
        );
        assert!(!lf.is_error, "{}", lf.content_text);
        assert_eq!(fs::read_to_string(root.join("README.md")).unwrap(), "# T\ns line\n");
    }

    /// A file that mixes endings keeps them: the edit is spliced into the
    /// original bytes, so only the replaced text changes — whichever ending
    /// the file's first line happens to use.
    #[test]
    fn edit_leaves_the_line_endings_outside_it_alone() {
        let (_d, root) = workspace();
        // Mostly LF with one CRLF line: a multi-line snippet across that
        // line still matches, and takes the ending of the text it replaces.
        fs::write(root.join("mixed.txt"), "a\nb\r\nc\nd\n").unwrap();
        let r = dispatch_edit_file(
            &root,
            &json!({ "path": "mixed.txt", "old_text": "b\nc", "new_text": "B\nC" }),
        );
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(fs::read_to_string(root.join("mixed.txt")).unwrap(), "a\nB\r\nC\nd\n");

        // First line CRLF, the rest LF: a one-word edit changes one word,
        // not every line ending in the file.
        fs::write(root.join("first.txt"), "x\r\ny\nz\n").unwrap();
        let r = dispatch_edit_file(
            &root,
            &json!({ "path": "first.txt", "old_text": "z", "new_text": "Z" }),
        );
        assert!(!r.is_error, "{}", r.content_text);
        assert_eq!(fs::read_to_string(root.join("first.txt")).unwrap(), "x\r\ny\nZ\n");
    }

    #[test]
    fn line_ending_of_goes_by_majority() {
        assert_eq!(line_ending_of("a\r\nb\nc\nd\n"), "\n");
        assert_eq!(line_ending_of("a\nb\r\nc\r\n"), "\r\n");
        assert_eq!(line_ending_of("no break"), "\n");
    }

    /// `}\n}` occurs twice in `}\n}\n}`, overlapping — one `match_indices`
    /// hit, but not a unique one.
    #[test]
    fn an_overlapping_second_match_makes_an_edit_ambiguous() {
        let (_d, root) = workspace();
        fs::write(root.join("braces.txt"), "}\n}\n}\n").unwrap();
        let r = dispatch_edit_file(
            &root,
            &json!({ "path": "braces.txt", "old_text": "}\n}", "new_text": "} // end" }),
        );
        assert!(r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("times"), "{}", r.content_text);
        assert_eq!(fs::read_to_string(root.join("braces.txt")).unwrap(), "}\n}\n}\n");
    }

    #[test]
    fn ambiguous_edit_is_refused_rather_than_guessed() {
        let (_d, root) = workspace();
        fs::write(root.join("dup.txt"), "x\nx\n").unwrap();
        let r = dispatch_edit_file(
            &root,
            &json!({ "path": "dup.txt", "old_text": "x", "new_text": "y" }),
        );
        assert!(r.is_error);
        assert!(r.content_text.contains("appears 2 times"));
        // Nothing was written.
        assert_eq!(fs::read_to_string(root.join("dup.txt")).unwrap(), "x\nx\n");

        let all = dispatch_edit_file(
            &root,
            &json!({ "path": "dup.txt", "old_text": "x", "new_text": "y", "replace_all": true }),
        );
        assert!(!all.is_error, "{}", all.content_text);
        assert_eq!(fs::read_to_string(root.join("dup.txt")).unwrap(), "y\ny\n");
    }

    #[test]
    fn edit_with_no_match_reports_it() {
        let (_d, root) = workspace();
        let r = dispatch_edit_file(
            &root,
            &json!({ "path": "README.md", "old_text": "nowhere", "new_text": "x" }),
        );
        assert!(r.is_error);
        assert!(r.content_text.contains("does not appear"));
    }

    // ---- moving and deleting -------------------------------------------

    #[test]
    fn move_renames_files_and_directories_inside_the_root() {
        let (_d, root) = workspace();
        let r = dispatch_move_file(
            &root,
            &json!({ "from": "README.md", "to": "docs/intro.md" }),
        );
        assert!(!r.is_error, "{}", r.content_text);
        assert!(!root.join("README.md").exists());
        assert_eq!(
            fs::read_to_string(root.join("docs/intro.md")).unwrap(),
            "# Title\nsecond line\n"
        );
        assert!(r.content_text.contains("Moved `README.md` to `docs/intro.md`"));

        let d = dispatch_move_file(&root, &json!({ "from": "src", "to": "lib" }));
        assert!(!d.is_error, "{}", d.content_text);
        assert!(root.join("lib/main.rs").exists());
    }

    #[test]
    fn move_never_overwrites_and_refuses_nesting_into_itself() {
        let (_d, root) = workspace();
        let r = dispatch_move_file(
            &root,
            &json!({ "from": "README.md", "to": "src/main.rs" }),
        );
        assert!(r.is_error);
        assert!(r.content_text.contains("already exists"));
        assert!(root.join("README.md").exists());
        assert!(fs::read_to_string(root.join("src/main.rs")).unwrap().contains("fn main"));

        let nest = dispatch_move_file(&root, &json!({ "from": "src", "to": "src/inner" }));
        assert!(nest.is_error);
        assert!(nest.content_text.contains("inside itself"));

        let missing = dispatch_move_file(&root, &json!({ "from": "nope.txt", "to": "x.txt" }));
        assert!(missing.is_error);
    }

    /// The rename itself refuses an existing target — not only the check
    /// before it, which a file appearing in between would slip past.
    #[test]
    fn the_rename_itself_never_replaces_a_file() {
        let (_d, root) = workspace();
        let err = rename_no_replace(&root.join("README.md"), &root.join("src/main.rs"))
            .expect_err("an existing target must be refused");
        assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);
        assert!(root.join("README.md").exists());
        assert!(fs::read_to_string(root.join("src/main.rs")).unwrap().contains("fn main"));

        rename_no_replace(&root.join("README.md"), &root.join("NOTES.md")).expect("free target");
        assert!(root.join("NOTES.md").exists() && !root.join("README.md").exists());
    }

    #[test]
    fn delete_removes_a_file_or_an_empty_directory_only() {
        let (_d, root) = workspace();
        let r = dispatch_delete_file(&root, &json!({ "path": "README.md" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(!root.join("README.md").exists());
        assert!(r.content_text.contains("Deleted `README.md`"));

        let full = dispatch_delete_file(&root, &json!({ "path": "src" }));
        assert!(full.is_error);
        assert!(full.content_text.contains("not empty"));
        assert!(root.join("src/main.rs").exists(), "a non-empty directory was removed");

        fs::create_dir(root.join("empty")).unwrap();
        let e = dispatch_delete_file(&root, &json!({ "path": "empty" }));
        assert!(!e.is_error, "{}", e.content_text);
        assert!(!root.join("empty").exists());

        let missing = dispatch_delete_file(&root, &json!({ "path": "gone.txt" }));
        assert!(missing.is_error);
    }

    // ---- approval policy -----------------------------------------------

    #[test]
    fn only_mutating_tools_require_approval() {
        assert!(requires_approval(WRITE_FILE));
        assert!(requires_approval(EDIT_FILE));
        assert!(requires_approval(MOVE_FILE));
        assert!(requires_approval(DELETE_FILE));
        assert!(!requires_approval(READ_FILE));
        assert!(!requires_approval(LIST_DIRECTORY));
        assert!(!requires_approval(FIND_FILES));
        assert!(!requires_approval(SEARCH_FILES));
    }

    // ---- project instructions ----

    /// Just the text, for the tests that only care what the model reads.
    fn instructions_text(root: &Path) -> Option<String> {
        read_workspace_instructions(root, true).map(|i| i.text)
    }

    #[test]
    fn instructions_are_absent_without_a_usable_loachfile() {
        let (_d, root) = workspace();
        assert_eq!(read_workspace_instructions(&root, true), None);

        // Blank is as good as missing: there is nothing to tell the model.
        fs::write(root.join("LOACHFILE.md"), "  \n\n").unwrap();
        assert_eq!(read_workspace_instructions(&root, true), None);

        // So is a directory that happens to carry the name.
        fs::remove_file(root.join("LOACHFILE.md")).unwrap();
        fs::create_dir(root.join("LOACHFILE.md")).unwrap();
        assert_eq!(read_workspace_instructions(&root, true), None);
    }

    #[test]
    fn instructions_fall_back_to_claude_md_then_agents_md() {
        let (_d, root) = workspace();
        let found = |root: &Path| read_workspace_instructions(root, true).map(|i| (i.file, i.text));

        fs::write(root.join("AGENTS.md"), "From AGENTS.md\n").unwrap();
        assert_eq!(found(&root), Some(("AGENTS.md", "From AGENTS.md".into())));

        fs::write(root.join("CLAUDE.md"), "From CLAUDE.md\n").unwrap();
        assert_eq!(found(&root), Some(("CLAUDE.md", "From CLAUDE.md".into())));

        // Loach's own file wins, and only one file is ever sent.
        fs::write(root.join("LOACHFILE.md"), "From LOACHFILE.md\n").unwrap();
        assert_eq!(
            found(&root),
            Some(("LOACHFILE.md", "From LOACHFILE.md".into()))
        );
    }

    /// A file that can't be used is passed over, not taken as "none".
    #[test]
    fn an_unusable_instructions_file_falls_through_to_the_next() {
        let (_d, root) = workspace();
        fs::write(root.join("LOACHFILE.md"), "  \n").unwrap();
        fs::create_dir(root.join("CLAUDE.md")).unwrap();
        fs::write(root.join("AGENTS.md"), "From AGENTS.md\n").unwrap();
        let found = read_workspace_instructions(&root, true).expect("present");
        assert_eq!(found.file, "AGENTS.md");
        assert_eq!(found.text, "From AGENTS.md");
    }

    /// With the fallback switched off, only Loach's own file counts.
    #[test]
    fn without_the_fallback_only_loachfile_is_read() {
        let (_d, root) = workspace();
        fs::write(root.join("CLAUDE.md"), "From CLAUDE.md\n").unwrap();
        fs::write(root.join("AGENTS.md"), "From AGENTS.md\n").unwrap();
        assert_eq!(read_workspace_instructions(&root, false), None);

        fs::write(root.join("LOACHFILE.md"), "From LOACHFILE.md\n").unwrap();
        let found = read_workspace_instructions(&root, false).expect("present");
        assert_eq!(found.file, "LOACHFILE.md");
        assert_eq!(found.text, "From LOACHFILE.md");
    }

    #[test]
    fn instructions_come_back_verbatim_when_within_the_cap() {
        let (_d, root) = workspace();
        fs::write(
            root.join("LOACHFILE.md"),
            "# Project\r\n\r\nRun the tests before you edit.\r\n",
        )
        .unwrap();
        assert_eq!(
            instructions_text(&root).as_deref(),
            Some("# Project\r\n\r\nRun the tests before you edit.")
        );
    }

    #[test]
    fn oversized_instructions_are_clipped_on_a_char_boundary_with_a_note() {
        let (_d, root) = workspace();
        // Three-byte characters: the byte cap can't fall between them
        // evenly, so the clip has to cope with a split sequence.
        let big = "€".repeat(MAX_INSTRUCTIONS_BYTES);
        fs::write(root.join("LOACHFILE.md"), &big).unwrap();

        let out = instructions_text(&root).expect("present");
        let (body, note) = out
            .split_once("\n\n[")
            .expect("truncation note follows the body");
        assert!(
            body.len() <= MAX_INSTRUCTIONS_BYTES,
            "body over the cap: {} bytes",
            body.len()
        );
        assert!(body.chars().all(|c| c == '€'), "clip split a character");
        assert!(
            note.starts_with("LOACHFILE.md truncated by Loach at"),
            "{note:?}"
        );
    }

    /// The truncation note names the file the text actually came from.
    #[test]
    fn a_clipped_fallback_names_its_own_file() {
        let (_d, root) = workspace();
        fs::write(
            root.join("CLAUDE.md"),
            "x".repeat(MAX_INSTRUCTIONS_BYTES + 1),
        )
        .unwrap();
        let out = instructions_text(&root).expect("present");
        assert!(
            out.contains("\n\n[CLAUDE.md truncated by Loach at"),
            "{}",
            &out[out.len() - 120..]
        );
    }

    /// Unix-only for the same reason as the tool symlink tests above.
    #[cfg(unix)]
    #[test]
    fn instructions_are_not_read_through_a_symlink_out_of_the_workspace() {
        let (_d, root) = workspace();
        let outside = tempfile::TempDir::new().unwrap();
        let secret = outside.path().join("notes.md");
        fs::write(&secret, "classified\n").unwrap();
        for file in INSTRUCTIONS_FILES {
            std::os::unix::fs::symlink(&secret, root.join(file)).unwrap();
        }
        assert_eq!(read_workspace_instructions(&root, true), None);
    }

    /// A LOACHFILE.md saved by a Polish Notepad reads as Polish, not as
    /// replacement characters.
    #[test]
    fn instructions_in_a_legacy_encoding_are_decoded() {
        let (_d, root) = workspace();
        fs::write(
            root.join("LOACHFILE.md"),
            cp1250("Pisz komentarze po polsku: zażółć.\n"),
        )
        .unwrap();
        assert_eq!(
            instructions_text(&root).as_deref(),
            Some("Pisz komentarze po polsku: zażółć.")
        );
    }

    // ---- links -----------------------------------------------------------
    //
    // These run on Windows too, unlike the Unix-only tests above: creating a
    // link there works with Developer Mode (or elevation, as on CI runners),
    // and where it doesn't the test says so and skips rather than fails.

    /// Make a symlink, or return false where the OS won't allow it.
    fn try_symlink(target: &Path, link: &Path, dir: bool) -> bool {
        #[cfg(unix)]
        let made = {
            let _ = dir;
            std::os::unix::fs::symlink(target, link)
        };
        #[cfg(windows)]
        let made = if dir {
            std::os::windows::fs::symlink_dir(target, link)
        } else {
            std::os::windows::fs::symlink_file(target, link)
        };
        match made {
            Ok(()) => true,
            Err(e) => {
                eprintln!("skipping: can't create a symlink here ({e})");
                false
            }
        }
    }

    /// A link whose target doesn't exist can't be canonicalized, which used
    /// to read as "nothing here yet" — and the write then followed the link
    /// and created its target outside the workspace.
    #[test]
    fn writes_through_a_dangling_link_are_refused() {
        let (_d, root) = workspace();
        let outside = tempfile::TempDir::new().unwrap();
        let planted = outside.path().join("planted.txt");
        let planted_dir = outside.path().join("newdir");
        if !try_symlink(&planted, &root.join("innocent.txt"), false)
            || !try_symlink(&planted_dir, &root.join("dirlink"), true)
        {
            return;
        }

        let w = dispatch_write_file(&root, &json!({ "path": "innocent.txt", "content": "x" }));
        assert!(w.is_error, "{}", w.content_text);
        assert!(w.content_text.contains("doesn't resolve"), "{}", w.content_text);
        let nested =
            dispatch_write_file(&root, &json!({ "path": "dirlink/a.txt", "content": "x" }));
        assert!(nested.is_error, "{}", nested.content_text);
        let m = dispatch_move_file(&root, &json!({ "from": "README.md", "to": "innocent.txt" }));
        assert!(m.is_error, "{}", m.content_text);

        assert!(!planted.exists(), "a file was created outside the workspace");
        assert!(!planted_dir.exists(), "a directory was created outside the workspace");
        assert!(root.join("README.md").exists());
    }

    /// The card for a write through a link named the link, not the file that
    /// changes.
    #[test]
    fn a_write_through_a_link_names_the_file_it_changes() {
        let (_d, root) = workspace();
        let target = |path: &str| link_target(&root, &json!({ "path": path }));
        assert_eq!(target("README.md"), None);
        assert_eq!(target("readme.MD"), None, "another case is no link");
        assert_eq!(target("new/file.txt"), None);
        if !try_symlink(&root.join("README.md"), &root.join("alias.md"), false)
            || !try_symlink(&root.join("src"), &root.join("srclink"), true)
        {
            return;
        }
        assert_eq!(target("alias.md").as_deref(), Some("README.md"));
        assert_eq!(target("./srclink/main.rs").as_deref(), Some("src/main.rs"));
        assert_eq!(target("srclink/new.rs").as_deref(), Some("src/new.rs"));
    }

    /// Local models write booleans as strings, and the edit was refused with
    /// the advice to pass what they had passed.
    #[test]
    fn booleans_written_as_strings_count() {
        let (_d, root) = workspace();
        fs::write(root.join("dup.txt"), "x X x").unwrap();
        let edit = |all: Value| {
            dispatch_edit_file(&root, &json!({ "path": "dup.txt", "old_text": "x", "new_text": "y", "replace_all": all }))
        };
        assert!(edit(json!("maybe")).content_text.contains("must be true or false"));
        assert!(edit(json!("false")).is_error);
        assert!(!edit(json!("true")).is_error);
        assert_eq!(fs::read_to_string(root.join("dup.txt")).unwrap(), "y X y");
        let r = dispatch_search_files(&root, &json!({ "pattern": "y x", "path": "dup.txt", "case_sensitive": "true" }));
        assert!(r.content_text.contains("No matches"), "{}", r.content_text);
    }

    /// `delete_file` on a link used to canonicalize it first and delete the
    /// file it pointed to — the card said one path, the disk lost another.
    #[test]
    fn delete_removes_a_link_and_leaves_its_target() {
        let (_d, root) = workspace();
        let outside = tempfile::TempDir::new().unwrap();
        fs::write(outside.path().join("keep.txt"), "outside\n").unwrap();
        if !try_symlink(&root.join("README.md"), &root.join("alias.md"), false)
            || !try_symlink(&root.join("src"), &root.join("srclink"), true)
            || !try_symlink(&outside.path().join("keep.txt"), &root.join("out.txt"), false)
        {
            return;
        }

        for link in ["alias.md", "srclink", "out.txt"] {
            let r = dispatch_delete_file(&root, &json!({ "path": link }));
            assert!(!r.is_error, "{link}: {}", r.content_text);
            assert!(r.content_text.contains("link"), "{}", r.content_text);
            assert!(fs::symlink_metadata(root.join(link)).is_err(), "{link} still there");
        }
        assert!(root.join("README.md").exists(), "the link's target was deleted");
        assert!(root.join("src/main.rs").exists(), "the linked directory was emptied");
        assert!(outside.path().join("keep.txt").exists());
    }

    #[test]
    fn move_moves_a_link_and_leaves_its_target() {
        let (_d, root) = workspace();
        if !try_symlink(&root.join("README.md"), &root.join("alias.md"), false) {
            return;
        }
        let r = dispatch_move_file(&root, &json!({ "from": "alias.md", "to": "docs/alias.md" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(fs::symlink_metadata(root.join("docs/alias.md"))
            .unwrap()
            .file_type()
            .is_symlink());
        assert!(root.join("README.md").exists(), "the link's target moved instead");
    }

    #[test]
    fn listing_marks_links_without_following_them() {
        let (_d, root) = workspace();
        if !try_symlink(&root.join("src"), &root.join("srclink"), true) {
            return;
        }
        let r = dispatch_list_directory(&root, &json!({ "depth": 3 }));
        assert!(r.content_text.contains("srclink  [link]"), "{}", r.content_text);
        assert_eq!(r.content_text.matches("main.rs").count(), 1, "{}", r.content_text);
    }

    // ---- renames and sizes -------------------------------------------------

    /// On Windows and macOS `README.txt` resolves to an existing `readme.txt`,
    /// which used to trip "already exists" and made case-only renames
    /// impossible. On a case-sensitive filesystem it's an ordinary rename.
    #[test]
    fn a_rename_that_only_changes_case_works() {
        let (_d, root) = workspace();
        fs::write(root.join("readme.txt"), "x\n").unwrap();
        let r = dispatch_move_file(&root, &json!({ "from": "readme.txt", "to": "README.txt" }));
        assert!(!r.is_error, "{}", r.content_text);
        let names: Vec<String> = fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(names.contains(&"README.txt".to_string()), "{names:?}");
        assert!(!names.contains(&"readme.txt".to_string()), "{names:?}");

        let same =
            dispatch_move_file(&root, &json!({ "from": "README.txt", "to": "README.txt" }));
        assert!(same.is_error);
        assert!(same.content_text.contains("already exists"), "{}", same.content_text);
    }

    /// On a case-sensitive filesystem `Notes.md` can be a link to
    /// `notes.md`, so `to` resolves to `from` like a case-only rename — and
    /// the replacing rename that one takes used to overwrite the link.
    #[test]
    fn a_case_only_rename_never_replaces_a_separate_entry() {
        let (_d, root) = workspace();
        fs::write(root.join("notes.md"), "x\n").unwrap();
        // A case-insensitive filesystem has no room for the link: nothing to test.
        if !try_symlink(&root.join("notes.md"), &root.join("Notes.md"), false) {
            return;
        }
        let r = dispatch_move_file(&root, &json!({ "from": "notes.md", "to": "Notes.md" }));
        assert!(r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("already exists"), "{}", r.content_text);
        assert!(fs::symlink_metadata(root.join("Notes.md")).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_to_string(root.join("notes.md")).unwrap(), "x\n");
    }

    #[test]
    fn same_entry_tells_one_entry_from_two() {
        let (_d, root) = workspace();
        let readme = root.join("README.md");
        assert!(same_entry(&readme, &readme));
        assert!(!same_entry(&readme, &root.join("src/main.rs")));
        assert!(!same_entry(&readme, &root.join("absent.md")));
        if try_symlink(&readme, &root.join("alias.md"), false) {
            assert!(!same_entry(&readme, &root.join("alias.md")), "a link is an entry of its own");
        }
    }

    /// A file's size can be out of date by the time it's read, so the read
    /// itself stops one byte past the cap.
    #[test]
    fn read_capped_refuses_more_than_the_cap() {
        let (_d, root) = workspace();
        let path = root.join("grow.log");
        fs::write(&path, "12345").unwrap();
        assert_eq!(read_capped(&path, 5).unwrap().as_deref(), Some(b"12345".as_slice()));
        assert_eq!(read_capped(&path, 4).unwrap(), None);
    }

    /// The 1 MiB write cap used to apply to the *edited file*, so nothing
    /// between 1 and 4 MiB — readable by `read_file` — could be edited at all.
    #[test]
    fn edit_works_on_a_file_larger_than_one_write() {
        let (_d, root) = workspace();
        let body = format!("MARKER\n{}", "let x = 1;\n".repeat(150_000));
        assert!(body.len() > MAX_WRITE_BYTES);
        fs::write(root.join("big.js"), &body).unwrap();
        let r = dispatch_edit_file(
            &root,
            &json!({ "path": "big.js", "old_text": "MARKER", "new_text": "MARKED" }),
        );
        assert!(!r.is_error, "{}", r.content_text);
        assert!(fs::read_to_string(root.join("big.js"))
            .unwrap()
            .starts_with("MARKED\n"));
    }

    #[test]
    fn replace_all_cannot_multiply_a_file() {
        let (_d, root) = workspace();
        fs::write(root.join("many.txt"), "x\n".repeat(2_000)).unwrap();
        let r = dispatch_edit_file(
            &root,
            &json!({
                "path": "many.txt",
                "old_text": "x",
                "new_text": "y".repeat(1_000),
                "replace_all": true
            }),
        );
        assert!(r.is_error);
        assert!(r.content_text.contains("grow"), "{}", r.content_text);
        assert_eq!(
            fs::read_to_string(root.join("many.txt")).unwrap(),
            "x\n".repeat(2_000)
        );
    }

    #[test]
    fn edit_refuses_a_huge_file_without_reading_it() {
        let (_d, root) = workspace();
        // Sparse, as in the read_file test: costs no disk.
        let f = fs::File::create(root.join("huge.log")).unwrap();
        f.set_len(MAX_READ_FILE_BYTES + 1).unwrap();
        let r = dispatch_edit_file(
            &root,
            &json!({ "path": "huge.log", "old_text": "a", "new_text": "b" }),
        );
        assert!(r.is_error);
        assert!(r.content_text.contains("handles files up to"), "{}", r.content_text);
    }

    // ---- text encodings ----------------------------------------------------

    fn cp1250(s: &str) -> Vec<u8> {
        encoding_rs::WINDOWS_1250.encode(s).0.into_owned()
    }

    /// The encoding note quotes the path, and its length used to come off
    /// the output budget unchecked: a path padded with spaces (trimmed away
    /// before it's resolved) underflowed it — a panic in debug, and the
    /// whole file returned uncapped in release.
    #[test]
    fn a_padded_path_cannot_blow_the_read_budget() {
        let (_d, root) = workspace();
        let body: String = (0..3000).map(|i| format!("wiersz {i} zażółć\n")).collect();
        fs::write(root.join("pl.txt"), cp1250(&body)).unwrap();
        let padded = format!("pl.txt{}", " ".repeat(40_000));
        let r = dispatch_read_file(&root, &json!({ "path": padded }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.len() <= MAX_READ_OUTPUT_BYTES + 1024, "{}", r.content_text.len());
        assert!(r.content_text.contains("start_line"), "a long file still pages");
    }

    /// Opening a FIFO blocks until something writes to it; the tools must
    /// refuse one rather than hang.
    #[cfg(unix)]
    #[test]
    fn a_fifo_is_refused_rather_than_opened() {
        use std::os::unix::ffi::OsStrExt;
        let (_d, root) = workspace();
        let fifo = root.join("pipe");
        let c = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
        // SAFETY: a NUL-terminated path that outlives the call.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0, "mkfifo");
        let r = dispatch_read_file(&root, &json!({ "path": "pipe" }));
        assert!(r.is_error && r.content_text.contains("not a regular file"), "{}", r.content_text);
        let e = dispatch_edit_file(&root, &json!({ "path": "pipe", "old_text": "a", "new_text": "b" }));
        assert!(e.is_error, "{}", e.content_text);
        let w = dispatch_write_file(&root, &json!({ "path": "pipe", "content": "x" }));
        assert!(w.is_error, "{}", w.content_text);
    }

    /// A Windows-1250 file used to read as replacement characters, fail every
    /// edit ("stream did not contain valid UTF-8"), be skipped by search, and
    /// be silently converted to UTF-8 by an overwrite.
    #[test]
    fn a_windows_1250_file_is_read_edited_and_written_in_its_own_encoding() {
        let (_d, root) = workspace();
        fs::write(
            root.join("pl.txt"),
            cp1250("Zażółć gęślą jaźń\r\ndruga linia\r\n"),
        )
        .unwrap();

        let r = dispatch_read_file(&root, &json!({ "path": "pl.txt" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("windows-1250"), "{}", r.content_text);
        assert!(
            r.content_text.contains("     1\tZażółć gęślą jaźń"),
            "{}",
            r.content_text
        );

        let s = dispatch_search_files(&root, &json!({ "pattern": "gęślą" }));
        assert!(s.content_text.contains("pl.txt:1:"), "{}", s.content_text);

        let e = dispatch_edit_file(
            &root,
            &json!({
                "path": "pl.txt",
                "old_text": "gęślą jaźń\ndruga",
                "new_text": "łódź\npierwsza"
            }),
        );
        assert!(!e.is_error, "{}", e.content_text);
        assert!(
            e.content_text.contains("Kept its windows-1250 encoding"),
            "{}",
            e.content_text
        );
        assert_eq!(
            fs::read(root.join("pl.txt")).unwrap(),
            cp1250("Zażółć łódź\r\npierwsza linia\r\n"),
            "the file must stay Windows-1250 and CRLF"
        );

        let w = dispatch_write_file(&root, &json!({ "path": "pl.txt", "content": "Źdźbło\n" }));
        assert!(!w.is_error, "{}", w.content_text);
        assert_eq!(fs::read(root.join("pl.txt")).unwrap(), cp1250("Źdźbło\r\n"));
    }

    /// An overwrite judged the encoding from the first 64 KiB, so a
    /// Windows-1250 file whose first accented letter came later was taken
    /// for UTF-8 and converted — while read_file, decoding all of it, called
    /// it Windows-1250.
    #[test]
    fn write_judges_the_encoding_from_as_much_as_read_file_decodes() {
        let (_d, root) = workspace();
        let mut original = "plain ascii line\r\n".repeat(200 * 1024 / 18).into_bytes();
        original.extend(cp1250("Zażółć gęślą jaźń\r\n"));
        assert!(original.len() > 64 * 1024 * 3);
        fs::write(root.join("big.txt"), &original).unwrap();

        let r = dispatch_read_file(&root, &json!({ "path": "big.txt", "max_lines": 1 }));
        assert!(r.content_text.contains("windows-1250"), "{}", r.content_text);
        let w = dispatch_write_file(&root, &json!({ "path": "big.txt", "content": "łódź\n" }));
        assert!(!w.is_error, "{}", w.content_text);
        assert!(w.content_text.contains("Kept its windows-1250 encoding"), "{}", w.content_text);
        assert_eq!(fs::read(root.join("big.txt")).unwrap(), cp1250("łódź\r\n"));
    }

    /// A character the file's encoding can't store is refused — never
    /// written as `?` — and the file is left exactly as it was.
    #[test]
    fn text_a_legacy_encoding_cannot_store_is_refused() {
        let (_d, root) = workspace();
        let original = cp1250("Zażółć gęślą jaźń\nstrzałka: ->\n");
        fs::write(root.join("pl.txt"), &original).unwrap();
        let e = dispatch_edit_file(
            &root,
            &json!({ "path": "pl.txt", "old_text": "->", "new_text": "→" }),
        );
        assert!(e.is_error);
        assert!(e.content_text.contains("`→`"), "{}", e.content_text);
        let w = dispatch_write_file(&root, &json!({ "path": "pl.txt", "content": "emoji 😀\n" }));
        assert!(w.is_error);
        assert_eq!(fs::read(root.join("pl.txt")).unwrap(), original);
    }

    /// PowerShell 5.1 writes UTF-16LE with a BOM; its NUL bytes used to make
    /// such a file look binary.
    #[test]
    fn a_utf16_file_is_text_and_stays_utf16() {
        let (_d, root) = workspace();
        let utf16 = |s: &str| -> Vec<u8> {
            [0xFF, 0xFE]
                .into_iter()
                .chain(s.encode_utf16().flat_map(u16::to_le_bytes))
                .collect()
        };
        fs::write(root.join("log.txt"), utf16("Name: Łukasz\r\nStatus: ok\r\n")).unwrap();
        let r = dispatch_read_file(&root, &json!({ "path": "log.txt" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("UTF-16LE"), "{}", r.content_text);
        assert!(r.content_text.contains("     1\tName: Łukasz"), "{}", r.content_text);

        let e = dispatch_edit_file(
            &root,
            &json!({ "path": "log.txt", "old_text": "ok", "new_text": "gotowe ✓" }),
        );
        assert!(!e.is_error, "{}", e.content_text);
        assert_eq!(
            fs::read(root.join("log.txt")).unwrap(),
            utf16("Name: Łukasz\r\nStatus: gotowe ✓\r\n")
        );
    }

    #[test]
    fn a_utf8_bom_survives_edits_and_overwrites_and_stays_out_of_the_text() {
        let (_d, root) = workspace();
        fs::write(root.join("bom.txt"), b"\xEF\xBB\xBFfirst\n").unwrap();
        let r = dispatch_read_file(&root, &json!({ "path": "bom.txt" }));
        assert!(r.content_text.starts_with("     1\tfirst"), "{:?}", r.content_text);
        let e = dispatch_edit_file(
            &root,
            &json!({ "path": "bom.txt", "old_text": "first", "new_text": "1st" }),
        );
        assert!(!e.is_error, "{}", e.content_text);
        assert_eq!(fs::read(root.join("bom.txt")).unwrap(), b"\xEF\xBB\xBF1st\n");
        let w = dispatch_write_file(&root, &json!({ "path": "bom.txt", "content": "new\n" }));
        assert!(!w.is_error, "{}", w.content_text);
        assert_eq!(fs::read(root.join("bom.txt")).unwrap(), b"\xEF\xBB\xBFnew\n");
    }

    /// A file that doesn't decode cleanly can still be read, but an edit
    /// would write its undecodable bytes back as something else — refused.
    #[test]
    fn a_file_that_does_not_decode_cleanly_is_readable_but_not_editable() {
        let (_d, root) = workspace();
        let original = b"\xEF\xBB\xBFcaf\xE9 au lait\n".to_vec();
        fs::write(root.join("mixed.txt"), &original).unwrap();
        let r = dispatch_read_file(&root, &json!({ "path": "mixed.txt" }));
        assert!(!r.is_error, "{}", r.content_text);
        assert!(r.content_text.contains("doesn't decode cleanly"), "{}", r.content_text);
        let e = dispatch_edit_file(
            &root,
            &json!({ "path": "mixed.txt", "old_text": "lait", "new_text": "milk" }),
        );
        assert!(e.is_error);
        assert_eq!(fs::read(root.join("mixed.txt")).unwrap(), original);
    }
}
