#!/usr/bin/env node
// Fills src-tauri/engine-manifest.json, the pinned built-in engine that Loach
// compiles in, from a Lemonade release tag. Maintainer tool: run it when the
// engine is re-pinned (once per Loach release at most), review the diff, and
// commit the JSON. Loach itself never contacts the GitHub API.
//
//   node scripts/engine-manifest.mjs v2026.51.5
//
// It reads, through GitHub's public API (set GITHUB_TOKEN to lift the
// 60-requests-an-hour limit; about six requests are made):
//   - the Lemonade release: the embeddable archive for each of Loach's three
//     targets, with its size and the SHA-256 GitHub publishes for it;
//   - src/cpp/resources/backend_versions.json at that tag: which llama.cpp
//     build each backend is pinned to;
//   - those llama.cpp releases: every asset lemond can download for a target
//     (the names follow LlamaCppServer::get_install_params), with sizes and
//     digests. Loach writes the digests into the extracted
//     backend_versions.json so lemond verifies each backend download (D7).
//
// Final releases only: a candidate pre-release has different digests.

import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const LEMONADE_REPO = "lemonade-sdk/lemonade";
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "engine-manifest.json");

const tag = process.argv[2];
if (!tag || !/^v\d{4}\.\d+\.\d+$/.test(tag)) {
  console.error("usage: node scripts/engine-manifest.mjs v<YYYY.N.N>   (a final Lemonade release tag)");
  process.exit(2);
}
const version = tag.slice(1);

const headers = { Accept: "application/vnd.github+json", "User-Agent": "loach-engine-manifest" };
if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

async function getJson(url) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

const releases = new Map();
async function release(repo, releaseTag) {
  const key = `${repo}@${releaseTag}`;
  if (!releases.has(key)) {
    const r = await getJson(`https://api.github.com/repos/${repo}/releases/tags/${releaseTag}`);
    if (r.draft) throw new Error(`${key} is a draft release`);
    // Lemonade's candidates are pre-releases with their own digests. llama.cpp
    // builds are whatever lemond's pin names, pre-release flag or not.
    if (repo === LEMONADE_REPO && r.prerelease) throw new Error(`${key} is a pre-release; pin a final release`);
    releases.set(key, r);
  }
  return releases.get(key);
}

/** One asset as the manifest stores it. */
function entry(asset, repo, releaseTag) {
  const m = /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? "");
  if (!m) throw new Error(`${repo}@${releaseTag}/${asset.name} has no sha256 digest on GitHub`);
  return { repo, tag: releaseTag, name: asset.name, size: asset.size, sha256: m[1] };
}

/** Every asset of `repo@releaseTag` whose name matches `pattern`; at least one. */
async function matching(repo, releaseTag, pattern) {
  const r = await release(repo, releaseTag);
  const hits = r.assets.filter((a) => pattern.test(a.name));
  if (hits.length === 0) throw new Error(`no asset of ${repo}@${releaseTag} matches ${pattern}`);
  for (const a of hits) {
    // lemond fetches `<base>.partNN-of-NN<ext>` instead when a `<base>.partcount`
    // manifest is published; the digests below would then name the wrong files.
    const base = a.name.replace(/\.(zip|tar\.gz|tar\.xz|7z)$/, "");
    if (r.assets.some((b) => b.name === `${base}.partcount`)) {
      throw new Error(`${a.name} is published as a split archive; teach this script its parts`);
    }
  }
  return hits.map((a) => entry(a, repo, releaseTag)).sort((a, b) => a.name.localeCompare(b.name));
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const lemonade = await release(LEMONADE_REPO, tag);
const engineAsset = (suffix) => {
  const name = `lemonade-embeddable-${version}-${suffix}`;
  const asset = lemonade.assets.find((a) => a.name === name);
  if (!asset) throw new Error(`${LEMONADE_REPO}@${tag} has no ${name}`);
  const { name: n, size, sha256 } = entry(asset, LEMONADE_REPO, tag);
  return { name: n, size, sha256 };
};

const versionsUrl = `https://raw.githubusercontent.com/${LEMONADE_REPO}/${tag}/src/cpp/resources/backend_versions.json`;
const versionsRes = await fetch(versionsUrl, { headers: { "User-Agent": headers["User-Agent"] } });
if (!versionsRes.ok) throw new Error(`${versionsUrl}: HTTP ${versionsRes.status}`);
const backendVersions = await versionsRes.json();
const pins = backendVersions.llamacpp ?? {};
const therock = String(backendVersions.therock?.version ?? "").split(".").slice(0, 2).join(".");
for (const b of ["cuda", "vulkan", "cpu", "metal", "rocm-stable"]) {
  if (typeof pins[b] !== "string" || !/^b\d+$/.test(pins[b])) {
    throw new Error(`backend_versions.json pins llamacpp.${b} to ${JSON.stringify(pins[b])}, not a bNNNN build`);
  }
}
if (!/^\d+\.\d+$/.test(therock)) throw new Error(`backend_versions.json has no usable therock.version`);

const SDK = "lemonade-sdk/llama.cpp";
const GGML = "ggml-org/llama.cpp";
/** [backend, repo, name pattern] per target, after get_install_params. */
const specs = {
  "windows-x64": [
    ["cuda", SDK, (v) => new RegExp(`^llama-${esc(v)}-windows-cuda-sm_[0-9a-z]+-x64\\.7z$`)],
    ["rocm-stable", SDK, (v) => new RegExp(`^llama-${esc(v)}-bin-win-rocm-${esc(therock)}-x64\\.zip$`)],
    ["vulkan", GGML, (v) => new RegExp(`^llama-${esc(v)}-bin-win-vulkan-x64\\.zip$`)],
    ["cpu", GGML, (v) => new RegExp(`^llama-${esc(v)}-bin-win-cpu-x64\\.zip$`)],
  ],
  "linux-x64": [
    ["cuda", SDK, (v) => new RegExp(`^llama-${esc(v)}-ubuntu-cuda-sm_[0-9a-z]+-x64\\.tar\\.xz$`)],
    ["rocm-stable", SDK, (v) => new RegExp(`^llama-${esc(v)}-bin-ubuntu-rocm-${esc(therock)}-x64\\.tar\\.gz$`)],
    ["vulkan", GGML, (v) => new RegExp(`^llama-${esc(v)}-bin-ubuntu-vulkan-x64\\.tar\\.gz$`)],
    ["cpu", GGML, (v) => new RegExp(`^llama-${esc(v)}-bin-ubuntu-x64\\.tar\\.gz$`)],
  ],
  "macos-arm64": [["metal", GGML, (v) => new RegExp(`^llama-${esc(v)}-bin-macos-arm64\\.tar\\.gz$`)]],
};
const engineSuffix = {
  "windows-x64": "windows-x64.zip",
  "linux-x64": "ubuntu-x64.tar.gz",
  "macos-arm64": "macos-arm64.tar.gz",
};

const targets = {};
for (const [target, list] of Object.entries(specs)) {
  const backends = [];
  for (const [backend, repo, pattern] of list) {
    for (const asset of await matching(repo, pins[backend], pattern(pins[backend]))) {
      backends.push({ backend, ...asset });
    }
  }
  targets[target] = { engine: engineAsset(engineSuffix[target]), backends };
}

const llamacpp = Object.fromEntries(["cuda", "rocm-stable", "vulkan", "cpu", "metal"].map((b) => [b, pins[b]]));
const manifest = {
  comment:
    "Generated by scripts/engine-manifest.mjs from the Lemonade release named below. Do not hand-edit: re-run the script to re-pin.",
  lemonade: { repo: LEMONADE_REPO, tag, version },
  llamacpp,
  targets,
};
await writeFile(OUT, JSON.stringify(manifest, null, 2) + "\n");
const count = Object.values(targets).reduce((n, t) => n + t.backends.length, 0);
console.log(`wrote ${path.relative(process.cwd(), OUT)}: Lemonade ${version}, ${count} backend assets across ${Object.keys(targets).length} targets`);
