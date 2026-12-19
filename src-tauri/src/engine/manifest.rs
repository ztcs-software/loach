//! The pinned built-in engine: Lemonade's embeddable `lemond` for each of
//! Loach's three targets, and every llama.cpp backend archive that `lemond`
//! may download there, each with its size and SHA-256. Compiled in from
//! `engine-manifest.json`, which `scripts/engine-manifest.mjs` fills from a
//! Lemonade release tag; the engine changes only when Loach does (A7).

use std::collections::BTreeMap;
use std::sync::OnceLock;

use anyhow::{bail, Context, Result};
use serde::Deserialize;

const JSON: &str = include_str!("../../engine-manifest.json");

#[derive(Debug, Deserialize)]
pub struct Manifest {
    pub lemonade: Lemonade,
    /// The llama.cpp build each backend is pinned to, as the engine's own
    /// `resources/backend_versions.json` names it (`llamacpp.<backend>`).
    pub llamacpp: BTreeMap<String, String>,
    pub targets: BTreeMap<String, Target>,
}

#[derive(Debug, Deserialize)]
pub struct Lemonade {
    pub repo: String,
    pub tag: String,
    pub version: String,
}

#[derive(Debug, Deserialize)]
pub struct Target {
    pub engine: Asset,
    pub backends: Vec<BackendAsset>,
}

/// One release file: its name, size in bytes and SHA-256 (lowercase hex).
#[derive(Debug, Deserialize, Clone, PartialEq)]
pub struct Asset {
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

/// A llama.cpp archive `lemond` may download for `backend`, from
/// `github.com/<repo>/releases/download/<tag>/<name>`.
#[derive(Debug, Deserialize, Clone, PartialEq)]
pub struct BackendAsset {
    pub backend: String,
    pub repo: String,
    pub tag: String,
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

/// The manifest compiled into this build.
pub fn manifest() -> &'static Manifest {
    static MANIFEST: OnceLock<Manifest> = OnceLock::new();
    MANIFEST.get_or_init(|| parse(JSON).expect("engine-manifest.json is checked by engine::manifest's tests"))
}

/// This build's target key in the manifest, or `None` where Loach has no
/// built-in engine (Intel Macs, Windows on ARM, Linux on ARM: section 6.4).
pub fn current_target() -> Option<&'static str> {
    if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Some("windows-x64")
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some("linux-x64")
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some("macos-arm64")
    } else {
        None
    }
}

pub fn parse(json: &str) -> Result<Manifest> {
    let manifest: Manifest = serde_json::from_str(json).context("engine manifest isn't valid")?;
    manifest.validate()?;
    Ok(manifest)
}

impl Manifest {
    fn validate(&self) -> Result<()> {
        let l = &self.lemonade;
        if l.version.is_empty() || l.tag != format!("v{}", l.version) || !is_repo(&l.repo) {
            bail!("engine manifest names no usable Lemonade release");
        }
        if self.targets.is_empty() {
            bail!("engine manifest has no targets");
        }
        for (key, target) in &self.targets {
            check_file(&target.engine.name, target.engine.size, &target.engine.sha256)
                .with_context(|| format!("engine manifest, {key} engine"))?;
            if !target.engine.name.contains(&l.version) {
                bail!("engine manifest, {key}: {} isn't Lemonade {}", target.engine.name, l.version);
            }
            if target.backends.is_empty() {
                bail!("engine manifest, {key}: no backends");
            }
            for b in &target.backends {
                check_file(&b.name, b.size, &b.sha256).with_context(|| format!("engine manifest, {key} {}", b.name))?;
                if !is_repo(&b.repo) {
                    bail!("engine manifest, {key}: {} has no usable repository", b.name);
                }
                // The digests only apply to the build the engine itself pins.
                if self.llamacpp.get(&b.backend) != Some(&b.tag) {
                    bail!("engine manifest, {key}: {} is from {}, but {} is pinned to {:?}", b.name, b.tag, b.backend, self.llamacpp.get(&b.backend));
                }
            }
        }
        Ok(())
    }

    pub fn target(&self, key: &str) -> Option<&Target> {
        self.targets.get(key)
    }

    /// Where the engine archive downloads from.
    pub fn engine_url(&self, asset: &Asset) -> String {
        format!(
            "https://github.com/{}/releases/download/{}/{}",
            self.lemonade.repo, self.lemonade.tag, asset.name
        )
    }
}

impl Target {
    /// The pinned archive `lemond` resolves to for a backend install, by the
    /// file name `/v1/install/dry-run` gives.
    pub fn backend_asset(&self, file_name: &str) -> Option<&BackendAsset> {
        self.backends.iter().find(|b| b.name == file_name)
    }
}

/// `owner/name`, nothing more.
fn is_repo(s: &str) -> bool {
    let mut parts = s.split('/');
    let ok = |p: Option<&str>| p.is_some_and(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)));
    ok(parts.next()) && ok(parts.next()) && parts.next().is_none()
}

/// A plain file name (it is joined onto a folder and a URL), a size, and a
/// SHA-256 in the lowercase hex the checks compare against.
fn check_file(name: &str, size: u64, sha256: &str) -> Result<()> {
    if name.is_empty() || name.contains(['/', '\\', ':']) || name.starts_with('.') {
        bail!("{name:?} isn't a plain file name");
    }
    if size == 0 {
        bail!("{name} has no size");
    }
    if sha256.len() != 64 || !sha256.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        bail!("{name} has no SHA-256 (64 lowercase hex digits)");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_compiled_manifest_parses_and_covers_every_target() {
        let m = manifest();
        assert_eq!(m.lemonade.repo, "lemonade-sdk/lemonade");
        for key in ["windows-x64", "linux-x64", "macos-arm64"] {
            let t = m.target(key).unwrap_or_else(|| panic!("no {key}"));
            let cpu_or_metal = if key == "macos-arm64" { "metal" } else { "cpu" };
            assert!(t.backends.iter().any(|b| b.backend == cpu_or_metal), "{key} has no {cpu_or_metal} backend");
        }
        // Every supported build finds itself.
        if let Some(key) = current_target() {
            assert!(m.target(key).is_some());
        }
        let win = m.target("windows-x64").unwrap();
        assert!(m.engine_url(&win.engine).starts_with("https://github.com/lemonade-sdk/lemonade/releases/download/v"));
        let cpu = win.backends.iter().find(|b| b.backend == "cpu").unwrap();
        assert_eq!(win.backend_asset(&cpu.name), Some(cpu));
        assert_eq!(win.backend_asset("llama-b1-bin-win-cpu-x64.zip"), None);
    }

    fn sample() -> serde_json::Value {
        serde_json::json!({
            "lemonade": { "repo": "lemonade-sdk/lemonade", "tag": "v2026.1.2", "version": "2026.1.2" },
            "llamacpp": { "cpu": "b100" },
            "targets": {
                "windows-x64": {
                    "engine": { "name": "lemonade-embeddable-2026.1.2-windows-x64.zip", "size": 10, "sha256": "a".repeat(64) },
                    "backends": [{ "backend": "cpu", "repo": "ggml-org/llama.cpp", "tag": "b100", "name": "llama-b100-bin-win-cpu-x64.zip", "size": 5, "sha256": "0".repeat(64) }]
                }
            }
        })
    }

    fn parse_value(v: &serde_json::Value) -> Result<Manifest> {
        parse(&v.to_string())
    }

    #[test]
    fn a_well_formed_manifest_parses() {
        let m = parse_value(&sample()).unwrap();
        assert_eq!(m.target("windows-x64").unwrap().engine.size, 10);
    }

    #[test]
    fn a_manifest_with_a_bad_digest_size_or_name_is_refused() {
        type Edit = fn(&mut serde_json::Value);
        let cases: Vec<(&str, Edit)> = vec![
            ("short digest", |v| v["targets"]["windows-x64"]["engine"]["sha256"] = "a".repeat(63).into()),
            ("uppercase digest", |v| v["targets"]["windows-x64"]["engine"]["sha256"] = "A".repeat(64).into()),
            ("zero size", |v| v["targets"]["windows-x64"]["backends"][0]["size"] = 0.into()),
            ("path in a name", |v| v["targets"]["windows-x64"]["backends"][0]["name"] = "../llama.zip".into()),
            ("backslash in a name", |v| v["targets"]["windows-x64"]["engine"]["name"] = "a\\lemonade-embeddable-2026.1.2.zip".into()),
            ("tag not the version", |v| v["lemonade"]["tag"] = "v2026.1.3".into()),
            ("engine from another version", |v| v["targets"]["windows-x64"]["engine"]["name"] = "lemonade-embeddable-2026.1.1-windows-x64.zip".into()),
            ("backend from another build", |v| v["targets"]["windows-x64"]["backends"][0]["tag"] = "b101".into()),
            ("bad repository", |v| v["targets"]["windows-x64"]["backends"][0]["repo"] = "ggml-org/llama.cpp/x".into()),
            ("no targets", |v| v["targets"] = serde_json::json!({})),
            ("missing size", |v| { v["targets"]["windows-x64"]["engine"].as_object_mut().unwrap().remove("size"); }),
        ];
        for (what, edit) in cases {
            let mut v = sample();
            edit(&mut v);
            assert!(parse_value(&v).is_err(), "{what} was accepted");
        }
    }
}
