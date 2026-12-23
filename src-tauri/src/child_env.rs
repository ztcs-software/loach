//! The environment given to the programs Loach starts.
//!
//! The Linux AppImage's launcher points `PYTHONHOME`, `LD_LIBRARY_PATH`,
//! `PATH` and a dozen others into the mounted image, for Loach itself. The
//! programs Loach starts inherited them: `python3` died at once ("No module
//! named 'encodings'"), and the rest — the engine, Ollama, MCP servers, the
//! browser — looked for their libraries in the image first. Loach's own
//! environment has to stay as it is, since WebKit's helper processes need it,
//! so it's put right on each child instead. Everywhere else this does nothing.

use std::ffi::{OsStr, OsString};
use std::process::Command;

/// Set by the AppImage runtime and launcher to something other than a path in
/// the image. Whatever the user had there is already overwritten. (`ARGV0`
/// renames every program zsh runs.)
#[cfg(target_os = "linux")]
const SET_BY_LAUNCHER: [&str; 6] =
    ["APPIMAGE", "ARGV0", "OWD", "GDK_BACKEND", "GTK_THEME", "PYTHONDONTWRITEBYTECODE"];

/// Where the AppImage is mounted; `None` when Loach isn't running from one.
#[cfg(target_os = "linux")]
fn appdir() -> Option<OsString> {
    std::env::var_os("APPDIR").filter(|dir| std::path::Path::new(dir).is_absolute())
}

/// `value` without its entries inside `appdir`, `None` when nothing is left.
/// A value with no such entry comes back as it was.
#[cfg(target_os = "linux")]
fn outside(appdir: &OsStr, value: &OsStr) -> Option<OsString> {
    let inside = |p: &std::path::PathBuf| p.starts_with(appdir);
    if !std::env::split_paths(value).any(|p| inside(&p)) {
        return Some(value.to_os_string());
    }
    // The launcher ends its lists with the user's own, so with a `:` and
    // nothing after it when there was none: an empty entry, which means the
    // current directory.
    let kept: Vec<_> = std::env::split_paths(value).filter(|p| !p.as_os_str().is_empty() && !inside(p)).collect();
    std::env::join_paths(kept).ok().filter(|v| !v.is_empty())
}

/// Give `cmd` the environment Loach would have had outside the AppImage. Call
/// it before setting the command's own variables and folder, which it would
/// undo.
pub fn clean(cmd: &mut Command) {
    #[cfg(target_os = "linux")]
    if let Some(appdir) = appdir() {
        // The launcher moved Loach into the image too. A program that outlives
        // Loach (the browser, Ollama) would keep it mounted from there.
        cmd.current_dir("/");
        for name in SET_BY_LAUNCHER {
            cmd.env_remove(name);
        }
        for (name, value) in std::env::vars_os() {
            match outside(&appdir, &value) {
                None => cmd.env_remove(name),
                Some(kept) if kept != value => cmd.env(name, kept),
                Some(_) => continue,
            };
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = cmd;
}

/// `std::env::var_os`, as a child gets it from [`clean`].
pub fn var_os(name: &str) -> Option<OsString> {
    let value = std::env::var_os(name)?;
    #[cfg(target_os = "linux")]
    if let Some(appdir) = appdir() {
        return outside(&appdir, &value);
    }
    Some(value)
}

/// Open a folder or a link in the system's own app for it.
pub fn open_detached(target: impl AsRef<OsStr>) -> std::io::Result<()> {
    #[cfg(target_os = "linux")]
    if appdir().is_some() {
        return open_cleaned(target.as_ref());
    }
    open::that_detached(target)
}

/// What `open::that_detached` does on Linux, with a clean environment, which
/// that has no way to pass: try each launcher until one works, or is still
/// running after a moment (`xdg-open` may wait for the app).
#[cfg(target_os = "linux")]
fn open_cleaned(target: &OsStr) -> std::io::Result<()> {
    use std::os::unix::process::CommandExt as _;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let mut last = std::io::Error::from(std::io::ErrorKind::NotFound);
    for mut cmd in open::commands(target) {
        clean(&mut cmd);
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0);
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(e) => {
                last = e;
                continue;
            }
        };
        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            match child.try_wait()? {
                Some(status) if status.success() => return Ok(()),
                Some(status) => {
                    last = std::io::Error::other(format!("{:?} failed: {status}", cmd.get_program()));
                    break;
                }
                None if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
                None => {
                    // Waited for, so it doesn't stay behind as a zombie.
                    std::thread::spawn(move || child.wait());
                    return Ok(());
                }
            }
        }
    }
    Err(last)
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    /// The values are what AppImageKit's `AppRun` and Tauri's GTK hook set.
    #[test]
    fn entries_in_the_appimage_are_left_out() {
        let left = |value: &str| {
            outside(OsStr::new("/tmp/.mount_Loach1"), OsStr::new(value)).map(|v| v.into_string().unwrap())
        };
        // Nothing but the image's own: the variable goes.
        assert_eq!(left("/tmp/.mount_Loach1/usr/"), None);
        assert_eq!(left("/tmp/.mount_Loach1/usr/lib/:/tmp/.mount_Loach1/lib/:"), None);
        assert_eq!(left("/tmp/.mount_Loach1"), None);
        // The user's own stay, in order.
        assert_eq!(left("/tmp/.mount_Loach1/usr/bin/:/usr/local/bin:/usr/bin").as_deref(), Some("/usr/local/bin:/usr/bin"));
        // Values with nothing from the image aren't touched, odd ones included.
        for value in ["/usr/bin::/bin", "", "/tmp/.mount_Loach12/usr", "unix:path=/run/user/1000/bus", "a;b"] {
            assert_eq!(left(value).as_deref(), Some(value));
        }
    }
}
