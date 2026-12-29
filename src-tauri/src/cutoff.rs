//! Internet cutoff (Settings → Security): while it's on, Loach reaches
//! nothing beyond this computer and the local network. One switch for every
//! profile (`profiles::SHARED_SETTINGS`), kept here as a flag that every way
//! out asks before it starts, and hears from when it's switched on meanwhile:
//!
//! * a server the user set (a provider, an MCP server): [`reach`], and
//!   [`screen_url`] before its name is looked up, since asking DNS for it is
//!   going online too, then [`screen_ip`] on each address it has;
//! * what is only on the internet (Anthropic, web search, link fetches,
//!   updates): [`online`];
//! * programs Loach can't keep offline (scripts, local MCP servers):
//!   [`program`];
//! * chats and downloads: the `refuse` functions, once they're in the
//!   `StreamRegistry`, which stops them (`commands::cutoff_changed`).
//!
//! Behind those, the shared HTTP clients look names up through [`Resolver`].
//!
//! The web view has its own way out. The renderer holds dictation back
//! (`internet_cutoff` in its settings), and on Windows a window opened with
//! the cutoff on finds no host but this computer ([`browser_args`]).

use std::future::Future;
use std::net::{IpAddr, SocketAddr};

use reqwest::Url;
use tokio::sync::watch;

pub const SETTING_KEY: &str = "internet_cutoff";

/// How every refusal starts. The renderer shows such an error as it is
/// (`providerErrors.ts`).
const LEAD: &str = "Internet cutoff is on";
const TURN_OFF: &str = "You can turn it off in Settings → Security.";

#[cfg(not(test))]
fn flag<T>(read: impl FnOnce(&watch::Sender<bool>) -> T) -> T {
    static ON: once_cell::sync::Lazy<watch::Sender<bool>> = once_cell::sync::Lazy::new(|| watch::Sender::new(false));
    read(&ON)
}

/// One per test: they run side by side, on a thread each.
#[cfg(test)]
fn flag<T>(read: impl FnOnce(&watch::Sender<bool>) -> T) -> T {
    thread_local!(static ON: watch::Sender<bool> = watch::Sender::new(false));
    ON.with(read)
}

pub fn on() -> bool {
    flag(|on| *on.borrow())
}

pub fn set(on: bool) {
    flag(|flag| flag.send_replace(on));
}

/// A refusal: `what` Loach isn't doing.
pub fn refusal(what: &str) -> String {
    format!("{LEAD}, so Loach isn't {what}. {TURN_OFF}")
}

/// For what only the internet has.
pub fn refuse() -> Result<(), String> {
    if on() {
        return Err(refusal("going online"));
    }
    Ok(())
}

/// For a program that could go online by itself.
pub fn refuse_program() -> Result<(), String> {
    if on() {
        return Err(refusal(PROGRAMS));
    }
    Ok(())
}

const PROGRAMS: &str = "running scripts or local MCP servers, which could go online by themselves";

/// `work`, which goes online: refused with the cutoff on, and dropped, its
/// connection with it, the moment it's switched on.
pub async fn online<T>(work: impl Future<Output = T>) -> Result<T, String> {
    until_on(work, "going online").await
}

/// [`online`], for a program that could go online by itself.
pub async fn program<T>(work: impl Future<Output = T>) -> Result<T, String> {
    until_on(work, PROGRAMS).await
}

/// [`online`], for work with the server at `url`, which may be on the local
/// network. One that certainly is, by its address, isn't interrupted.
pub async fn reach<T>(url: &str, work: impl Future<Output = T>) -> Result<T, String> {
    let url = Url::parse(url).map_err(|e| format!("could not parse the server's URL: {e}"))?;
    let local = match host_ip(&url) {
        Some(ip) => is_local_ip(ip),
        None => url.host_str().is_some_and(|h| h.eq_ignore_ascii_case("localhost")),
    };
    if local || on() {
        screen_url(&url)?;
        return Ok(work.await);
    }
    until_on(work, "going online").await
}

async fn until_on<T>(work: impl Future<Output = T>, what: &str) -> Result<T, String> {
    // From before the first look at it, so a switch in between isn't missed.
    let mut switch = flag(watch::Sender::subscribe);
    tokio::select! {
        biased;
        _ = async { switch.wait_for(|on| *on).await.is_ok() } => Err(refusal(what)),
        out = work => Ok(out),
    }
}

/// How the shared HTTP clients look a name up: as they would by themselves,
/// but with the cutoff on only a local one, to local addresses. So the
/// address connected to is always one that was screened, even if the name
/// got another since, or its caller never asked.
pub struct Resolver;

impl reqwest::dns::Resolve for Resolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let host = name.as_str();
            if on() && !is_local_name(host) {
                return Err(refusal_for(host).into());
            }
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, 0)).await?.collect();
            for addr in &addrs {
                screen_ip(host, addr.ip())?;
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// The main window's WebView2 arguments (`tauri.conf.json`) with the cutoff
/// on: no host is known but `localhost` (the dev server). Without it the
/// Microsoft domains are too, for dictation. What WebView2 is known to send
/// there by itself is off either way (`sandbox.rs`).
pub fn browser_args(args: &str) -> String {
    ["microsoft.com", "bing.com", "msedgeservices.com"]
        .iter()
        .fold(args.to_string(), |args, domain| args.replace(&format!(", EXCLUDE *.{domain}"), ""))
}

fn refusal_for(host: &str) -> String {
    refusal(&format!("connecting to {host}, which is outside your local network"))
}

/// Whether an error is one of these refusals.
pub fn is_refusal(error: &str) -> bool {
    error.contains(LEAD)
}

/// Whether `url`'s host may be looked up. Its addresses still have to pass
/// [`screen_ip`].
pub fn screen_url(url: &Url) -> Result<(), String> {
    let Some(host) = url.host_str().filter(|_| on()) else {
        return Ok(());
    };
    let ok = host_ip(url).map_or_else(|| is_local_name(host), is_local_ip);
    if ok {
        Ok(())
    } else {
        Err(refusal_for(host))
    }
}

/// Whether `ip`, an address of `host`, may be connected to.
pub fn screen_ip(host: &str, ip: IpAddr) -> Result<(), String> {
    if on() && !is_local_ip(ip) {
        return Err(refusal_for(host));
    }
    Ok(())
}

/// `url`'s host, if it's an address.
fn host_ip(url: &Url) -> Option<IpAddr> {
    url.host_str()?.trim_matches(['[', ']']).parse().ok()
}

/// This computer or the local network. Shared address space (100.64/10) isn't:
/// it's a provider's own network, or a VPN such as Tailscale, which runs over
/// the internet. Nor is Tailscale's own IPv6 range (fd7a:115c:a1e0::/48).
fn is_local_ip(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(ip) => ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_unspecified(),
        IpAddr::V6(ip) => {
            let tailscale = ip.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0];
            ip.is_loopback() || (ip.is_unique_local() && !tailscale) || ip.is_unicast_link_local() || ip.is_unspecified()
        }
    }
}

/// A name only the local network answers for: a bare one (`nas`), or under
/// a suffix that is never on the public internet.
fn is_local_name(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    !host.contains('.')
        || [".localhost", ".local", ".lan", ".home", ".home.arpa", ".internal"].iter().any(|s| host.ends_with(s))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screened(url: &str) -> Result<(), String> {
        screen_url(&Url::parse(url).unwrap())
    }

    #[test]
    fn nothing_is_refused_while_its_off() {
        assert!(refuse().is_ok());
        assert!(refuse_program().is_ok());
        assert!(screened("https://api.openai.com/v1").is_ok());
        assert!(screen_ip("api.openai.com", "8.8.8.8".parse().unwrap()).is_ok());
    }

    #[test]
    fn only_this_computer_and_the_local_network_are_reached_while_its_on() {
        set(true);
        for url in [
            "http://localhost:11434",
            "http://LocalHost.:1234/v1",
            "http://127.0.0.1:11434",
            "http://0.0.0.0:11434",
            "http://[::1]:11434",
            "http://10.0.1.5:8080",
            "http://172.31.0.2",
            "http://192.168.1.10:11434",
            "http://[fd12:3456::1]:80",
            "http://[::ffff:192.168.1.10]:80",
            "http://nas:11434",
            "http://nas.local:11434",
            "http://gpu.home.arpa",
            "http://host.docker.internal:11434",
        ] {
            assert_eq!(screened(url), Ok(()), "{url}");
        }
        for url in [
            "https://api.openai.com/v1",
            "https://api.openai.com./v1",
            "http://8.8.8.8",
            "http://134744072", // 8.8.8.8 as one number
            "http://172.32.0.1",
            "http://100.64.0.1:11434",
            "http://[fd7a:115c:a1e0::1]:11434",
            "http://[2606:4700:4700::1111]",
            "http://[::ffff:8.8.8.8]",
            "http://localhost.example.com",
            "http://mylan.example",
        ] {
            let e = screened(url).expect_err(url);
            assert!(is_refusal(&e), "{e}");
        }
        // A bare name is looked up; an address outside refuses it then.
        assert!(is_refusal(&screen_ip("nas", "8.8.8.8".parse().unwrap()).unwrap_err()));
        assert!(screen_ip("nas", "192.168.1.10".parse().unwrap()).is_ok());
        assert!(is_refusal(&refuse().unwrap_err()));
        assert!(is_refusal(&refuse_program().unwrap_err()));
    }

    /// What was already running when it's switched on: a request that went
    /// out before ran to its end.
    #[tokio::test]
    async fn switching_it_on_ends_what_is_under_way() {
        /// Says when it's dropped.
        struct Dropped<'a>(&'a std::cell::Cell<bool>);
        impl Drop for Dropped<'_> {
            fn drop(&mut self) {
                self.0.set(true);
            }
        }
        for url in [None, Some("https://api.openai.com/v1"), Some("http://nas.local:11434")] {
            set(false);
            let dropped = std::cell::Cell::new(false);
            let held = Dropped(&dropped);
            let work = async move {
                let _held = held;
                std::future::pending::<()>().await
            };
            let run = async {
                match url {
                    None => online(work).await,
                    Some(url) => reach(url, work).await,
                }
            };
            let (out, ()) = tokio::join!(run, async {
                tokio::task::yield_now().await;
                assert!(!dropped.get(), "{url:?}");
                set(true);
            });
            assert!(is_refusal(&out.unwrap_err()), "{url:?}");
            assert!(dropped.get(), "{url:?}");
        }
        // On already: not even begun, but for a server on the local network.
        let begun = std::cell::Cell::new(0);
        let work = || async { begun.set(begun.get() + 1) };
        assert!(online(work()).await.is_err());
        assert!(program(work()).await.is_err());
        assert!(reach("https://api.openai.com/v1", work()).await.is_err());
        assert_eq!(begun.get(), 0);
        assert!(reach("http://nas.local:11434", work()).await.is_ok());
        assert_eq!(begun.get(), 1);
        // One on this computer isn't cut short.
        set(false);
        let local = reach("http://127.0.0.1:11434", async {
            set(true);
            tokio::task::yield_now().await;
        });
        assert!(local.await.is_ok());
    }

    #[tokio::test]
    async fn the_shared_clients_find_no_other_host_while_its_on() {
        use reqwest::dns::Resolve as _;
        let look_up = |host: &str| Resolver.resolve(host.parse().unwrap());
        assert!(look_up("localhost").await.is_ok());
        set(true);
        assert!(look_up("localhost").await.is_ok());
        let e = look_up("api.openai.com").await.err().expect("refused");
        assert!(is_refusal(&e.to_string()), "{e}");
    }

    /// Against the real arguments, so a domain added there is taken out too.
    #[test]
    fn a_window_opened_with_it_on_knows_no_host_but_localhost() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let args = conf["app"]["windows"][0]["additionalBrowserArgs"].as_str().unwrap();
        assert!(args.contains("EXCLUDE *."));
        let cut = browser_args(args);
        assert!(cut.ends_with(r#"--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE localhost""#), "{cut}");
    }
}
