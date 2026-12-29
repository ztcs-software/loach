//! Internet cutoff (Settings → Security): while it's on, Loach reaches
//! nothing beyond this computer and the local network. One switch for every
//! profile (`profiles::SHARED_SETTINGS`), kept here as a flag that every way
//! out asks:
//!
//! * a server the user set (a provider, an MCP server): [`screen_url`] before
//!   its name is looked up, since asking DNS for it is going online too, then
//!   [`screen_ip`] on each address it has;
//! * what is only on the internet (Anthropic, web search, link fetches,
//!   downloads): [`refuse`];
//! * programs Loach can't keep offline (scripts, local MCP servers):
//!   [`refuse_program`].
//!
//! The renderer keeps updates and dictation back itself (`internet_cutoff` in
//! its settings): the updater plugin and the web view's speech recognition
//! don't go through here.

use std::net::IpAddr;

use reqwest::Url;

pub const SETTING_KEY: &str = "internet_cutoff";

/// How every refusal starts. The renderer shows such an error as it is
/// (`providerErrors.ts`).
const LEAD: &str = "Internet cutoff is on";
const TURN_OFF: &str = "You can turn it off in Settings → Security.";

#[cfg(not(test))]
mod flag {
    use std::sync::atomic::{AtomicBool, Ordering};

    static ON: AtomicBool = AtomicBool::new(false);

    pub fn on() -> bool {
        ON.load(Ordering::SeqCst)
    }

    pub fn set(on: bool) {
        ON.store(on, Ordering::SeqCst);
    }
}

/// One per test: they run side by side, on a thread each.
#[cfg(test)]
mod flag {
    use std::cell::Cell;

    thread_local!(static ON: Cell<bool> = const { Cell::new(false) });

    pub fn on() -> bool {
        ON.get()
    }

    pub fn set(on: bool) {
        ON.set(on);
    }
}

pub use flag::{on, set};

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
        return Err(refusal("running scripts or local MCP servers, which could go online by themselves"));
    }
    Ok(())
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
    let ok = match host.trim_matches(['[', ']']).parse::<IpAddr>() {
        Ok(ip) => is_local_ip(ip),
        Err(_) => is_local_name(host),
    };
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

/// This computer or the local network. Shared address space (100.64/10) isn't:
/// it's a provider's own network, or a VPN such as Tailscale, which runs over
/// the internet.
fn is_local_ip(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(ip) => ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_unspecified(),
        IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local() || ip.is_unspecified(),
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
}
