#!/usr/bin/env node
// Writes THIRD-PARTY-NOTICES.md: the licenses of the third-party code in
// Loach's builds, which every installer carries (`bundle.resources` in
// tauri.conf.json) and Settings → About opens. Maintainer tool: run it when a
// dependency changes, review the diff, and commit the file.
//
//   npm run licenses
//
// `--check` only compares the dependencies in the two lockfiles with the ones
// the file was written for; tests/thirdPartyLicenses.test.ts runs it.
//
// What goes in:
//   - the npm packages Vite puts in the bundle (its own `build.license`
//     report), and the ones inside mammoth's prebuilt browser file;
//   - the crates linked into the binary on each release target, from
//     `cargo tree`: no build scripts, procedural macros or tests;
//   - the Rust standard library, from the notices the pinned toolchain ships;
//   - what no dependency list names: `EXTRA` below.
//
// A package published without its license text needs a line in `NO_FILE`; the
// script stops on one it doesn't know.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(root, "THIRD-PARTY-NOTICES.md");
const TARGETS = ["x86_64-pc-windows-msvc", "x86_64-unknown-linux-gnu", "aarch64-apple-darwin"];

const read = (...p) => readFileSync(path.join(root, ...p), "utf8").replace(/\r\n/g, "\n");
const lock = JSON.parse(read("package-lock.json")).packages;
const toolchain = /^rust-version = "(.+)"$/m.exec(read("src-tauri/Cargo.toml"))[1];

/** Changes when a dependency or the Rust toolchain does, not when Loach's own
 *  version does. */
function fingerprint() {
  const crates = [...read("src-tauri/Cargo.lock").matchAll(/name = "(.+)"\nversion = "(.+)"\nsource = /g)];
  const npm = Object.entries(lock).filter(([dir, p]) => dir && !p.dev);
  const all = [`rust ${toolchain}`, ...crates.map(([, name, version]) => `${name} ${version}`), ...npm.map(([dir, p]) => `${dir} ${p.version}`)];
  return createHash("sha256").update(all.sort().join("\n")).digest("hex").slice(0, 16);
}

if (process.argv.includes("--check")) {
  if (!read("THIRD-PARTY-NOTICES.md").includes(`Dependencies: ${fingerprint()}\n`)) {
    console.error("THIRD-PARTY-NOTICES.md was written for other dependencies. Run `npm run licenses` and commit it.");
    process.exit(1);
  }
  process.exit(0);
}

const MIT = (copyright) => `MIT License

${copyright}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const BSD3 = (copyright, endorsement) => `${copyright}

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

 * Redistributions of source code must retain the above copyright notice,
   this list of conditions and the following disclaimer.

 * Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

 * ${endorsement}

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.`;

const liberation = read("src-tauri/assets/fonts/LICENSE-Liberation.txt");

/** Packages published without a license file: the text from their repository,
 *  under the MIT License where they offer a choice. */
const NO_FILE = [
  [/^(objc2(-.+)?|block2|dispatch2)$/, MIT("Copyright 2026 Mads Marquart")],
  [/^alloc-stdlib$/, () => licenseFiles(crateDir("alloc-no-stdlib"))[0]],
  [
    /^dlopen2$/,
    MIT(`Copyright (c) 2017 Szymon Wieloch
Copyright (C) 2019 Ahmed Masud <ahmed.masud@saf.ai>
Copyright (C) 2022 OpenByte <development.openbyte@gmail.com>`),
  ],
  [/^exmex$/, MIT("Copyright (c) 2021 Behrang Shafei")],
  [/^libappindicator-sys$/, MIT("Copyright (c) 2017-2021 qDot\nCopyright (c) 2021 Tauri Apps Contributors")],
  [/^mac-notification-sys$/, MIT("Copyright (c) 2017 Felix Döring")],
  [/^pathfinder_(geometry|simd)$/, MIT("Copyright (c) 2010 The Rust Project Developers")],
  [/^webview2-com(-sys)?$/, MIT("Copyright (c) 2021 Bill Avery")],
  [/^@tauri-apps\/plugin-/, MIT("Copyright (c) 2017 - Present Tauri Apps Contributors")],
  [/^react-remove-scroll-bar$/, MIT("Copyright (c) 2025 Anton Korzunov <thekashey@gmail.com>")],
  [/^(rehype-katex|remark-math)$/, MIT("Copyright (c) Junyoung Choi <fluke8259@gmail.com>")],
  // Inside mammoth's browser file, not installed on their own.
  [/^buffer$/, MIT("Copyright (c) Feross Aboukhadijeh, and other contributors.")],
  [/^isarray$/, MIT("Copyright (c) 2013 Julian Gruber <julian@juliangruber.com>")],
  [/^process$/, MIT("Copyright (c) 2013 Roman Shtylman <shtylman@gmail.com>")],
  [
    /^ieee754$/,
    BSD3(
      "Copyright (c) 2008, Fair Oaks Labs, Inc.\nAll rights reserved.",
      `Neither the name of Fair Oaks Labs, Inc. nor the names of its contributors
   may be used to endorse or promote products derived from this software
   without specific prior written permission.`,
    ),
  ],
  // mammoth's author, and its license.
  [/^dingbat-to-unicode$/, () => licenseFiles("node_modules/mammoth")[0]],
];

/** In the builds, but in no dependency list. */
const EXTRA = [
  {
    name: "core-js (inside pdfjs-dist)",
    license: "MIT",
    url: "https://github.com/zloirock/core-js",
    texts: [
      MIT("Copyright (c) 2013–2025 Denis Pushkarev (zloirock.ru)\nCopyright (c) 2025–2026 CoreJS Company (core-js.io)"),
    ],
  },
  {
    name: "Lobe Icons (the model makers' logos)",
    license: "MIT",
    url: "https://github.com/lobehub/lobe-icons",
    texts: [MIT("Copyright (c) 2023 LobeHub")],
  },
  {
    name: "path-browserify and Node.js's path module (inside vfile)",
    license: "MIT",
    url: "https://github.com/browserify/path-browserify",
    texts: [MIT("Copyright (c) 2013 James Halliday"), MIT("Copyright Joyent, Inc. and other Node contributors.")],
  },
  {
    name: "shadcn/ui (the base of src/components/ui)",
    license: "MIT",
    url: "https://github.com/shadcn-ui/ui",
    texts: [MIT("Copyright (c) 2023 shadcn")],
  },
  // The styles Tailwind writes into the CSS.
  ...["tailwindcss", "@tailwindcss/typography", "tailwindcss-animate"].map((name) => npmPackage(name)),
  // The helpers the bundler adds to the output.
  {
    name: "Vite",
    license: "MIT",
    url: "https://github.com/vitejs/vite",
    texts: [MIT("Copyright (c) 2019-present, VoidZero Inc. and Vite contributors")],
  },
  {
    name: "Rolldown",
    license: "MIT",
    url: "https://github.com/rolldown/rolldown",
    texts: [MIT("Copyright (c) 2024-present VoidZero Inc. & Contributors")],
  },
  {
    name: "@oxc-project/runtime",
    license: "MIT",
    url: "https://github.com/oxc-project/oxc",
    texts: [MIT("Copyright (c) 2014-present Sebastian McKenzie and other contributors")],
  },
  // Linked into the Windows binary by webview2-com-sys.
  {
    name: "Microsoft WebView2 loader",
    license: "BSD-3-Clause",
    url: "https://www.nuget.org/packages/Microsoft.Web.WebView2",
    texts: [
      BSD3(
        "Copyright (C) Microsoft Corporation. All rights reserved.",
        `The name of Microsoft Corporation, or the names of its contributors may not
   be used to endorse or promote products derived from this software without
   specific prior written permission.`,
      ),
    ],
  },
  // The Inter font.
  npmPackage("inter-ui"),
  { name: "Liberation Sans fonts", license: "OFL-1.1", url: "https://github.com/liberationfonts", texts: [liberation] },
  {
    // As the fonts' own name tables say it; the package's MIT text is for its code.
    name: "KaTeX fonts",
    license: "OFL-1.1",
    url: "https://github.com/KaTeX/katex-fonts",
    texts: [
      `Copyright (c) 2009-2010, Design Science, Inc. (<www.mathjax.org>)
Copyright (c) 2014-2018 Khan Academy (<www.khanacademy.org>),
	with Reserved Font Names KaTeX_AMS, KaTeX_Caligraphic, KaTeX_Fraktur,
	KaTeX_Main, KaTeX_Math, KaTeX_SansSerif, KaTeX_Script, KaTeX_Size1,
	KaTeX_Size2, KaTeX_Size3, KaTeX_Size4 and KaTeX_Typewriter.

${liberation.slice(liberation.indexOf("This Font Software is licensed"))}`,
    ],
  },
];

/** The license, copyright and notice files in a package, its vendored parts'
 *  included. */
function licenseFiles(dir) {
  // Not in the builds: libdbus is the system's, and Loach leaves out pdf.js's
  // fonts. Its WebAssembly decoders stay out too, but not the code calling them.
  const skip = /^(node_modules|vendor|standard_fonts)$/;
  return readdirSync(path.resolve(root, dir), { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((e) => {
      if (e.isDirectory()) return skip.test(e.name) ? [] : licenseFiles(path.join(dir, e.name));
      const named = /licen[cs]e|copying|copyright|notice/i.test(e.name);
      const isText = !/^\.|\.(rs|js|mjs|map|ts|json|toml|spdx|html|py|sh|css|svg)$/i.test(e.name);
      return named && isText ? [readFileSync(path.resolve(root, dir, e.name), "utf8")] : [];
    });
}

function textsFor(name, dir) {
  const files = dir ? licenseFiles(dir) : [];
  if (files.length) return files;
  const known = NO_FILE.find(([pattern]) => pattern.test(name))?.[1];
  if (!known) throw new Error(`${name} has no license file: add its text to NO_FILE in scripts/third-party-licenses.mjs`);
  return [typeof known === "function" ? known() : known];
}

function npmPackage(name, version, license) {
  const installed = Object.entries(lock).filter(([dir]) => dir.endsWith(`node_modules/${name}`));
  const [dir, entry] = installed.find(([, p]) => p.version === version) ?? installed[0] ?? [];
  version ??= entry.version;
  return {
    name,
    version,
    license: license ?? entry.license,
    url: `https://www.npmjs.com/package/${name}/v/${version}`,
    texts: textsFor(name, dir),
  };
}

async function npmPackages() {
  const { build } = await import("vite");
  const { output } = await build({
    root,
    logLevel: "error",
    build: { write: false, license: { fileName: "licenses.json" } },
  });
  const bundled = JSON.parse(output.find((f) => f.fileName === "licenses.json").source);
  const inMammoth = [...read("node_modules/mammoth/mammoth.browser.js").matchAll(/^\/\/ Module: (.+)@(.+)\n\/\/ License: (.+)$/gm)];
  if (!inMammoth.length) throw new Error("mammoth.browser.js no longer lists the modules inside it");
  return [
    ...bundled.map((p) => npmPackage(p.name, p.version)),
    ...inMammoth.map(([, name, version, license]) => npmPackage(name, version, license)),
  ];
}

const cargo = (...args) =>
  execFileSync("cargo", args, { cwd: path.join(root, "src-tauri"), encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "inherit"] });

let metadata;
const crates = () => (metadata ??= JSON.parse(cargo("metadata", "--locked", "--format-version", "1")).packages);
const crateDir = (name) => path.dirname(crates().find((c) => c.name === name).manifest_path);

function rustPackages() {
  const linked = new Set(
    TARGETS.flatMap((target) =>
      cargo("tree", "--locked", "--target", target, "--edges", "normal,no-proc-macro", "--prefix", "none", "--format", "{p}")
        .split("\n")
        .map((line) => line.split(" ").slice(0, 2).join(" ")),
    ),
  );
  return crates()
    .filter((c) => c.source && linked.has(`${c.name} v${c.version}`))
    .map((c) => ({
      name: c.name,
      version: c.version,
      license: c.license,
      url: `https://crates.io/crates/${c.name}/${c.version}`,
      texts: textsFor(c.name, path.dirname(c.manifest_path)),
    }));
}

/** The standard library and the crates it's built from, for every platform it
 *  supports, as the toolchain Loach is built with lists them. */
function rustStd() {
  const sysroot = execFileSync("rustc", [`+${toolchain}`, "--print", "sysroot"], { encoding: "utf8" }).trim();
  const docs = path.join(sysroot, "share/doc/rust");
  const unescape = (s) =>
    s.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(code)).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const [, ...entries] = readFileSync(path.join(docs, "COPYRIGHT-library.html"), "utf8").split("<h3>📦 ");
  if (!entries.length) throw new Error("the toolchain's COPYRIGHT-library.html has a new layout");
  const std = [
    {
      name: "Rust standard library",
      version: toolchain,
      license: "MIT OR Apache-2.0, with Unicode-3.0 data",
      url: "https://github.com/rust-lang/rust",
      texts: [
        MIT(`Copyright (c) The Rust Project Developers (see https://thanks.rust-lang.org)
Copyright (c) 2014 Alex Crichton
Copyright (c) 2019 The Crossbeam Project Developers`),
        readFileSync(path.join(docs, "licenses/Unicode-3.0.txt"), "utf8"),
      ],
    },
    ...entries.map((html) => {
      const [, name, version] = /^(.+?)-(\d[^<]*)</.exec(html);
      return {
        name,
        version,
        license: unescape(/<b>License:<\/b> ([^<]*)</.exec(html)[1]),
        url: `https://crates.io/crates/${name}/${version}`,
        texts: [...html.matchAll(/<pre>([^]*?)<\/pre>/g)].map(([, text]) => unescape(text)),
      };
    }),
  ];
  // The ones without a text are for platforms Loach isn't built for (SGX, VEX).
  return std.filter((p) => p.texts.length);
}

const label = (p) => (p.version ? `${p.name} ${p.version}` : p.name);
const byLabel = (a, b) => (label(a).toLowerCase() < label(b).toLowerCase() ? -1 : 1);
/** Sorted, each package once. */
const unique = (list) => [...new Map(list.map((p) => [label(p), p])).values()].sort(byLabel);

const sections = [
  ["Loach's window", unique([...(await npmPackages())])],
  ["Loach's core (some are only in the Windows, Linux or macOS build)", unique(rustPackages())],
  ["The Rust standard library, and the packages it can include", unique(rustStd())],
  ["Fonts and other parts", unique(EXTRA)],
];
const all = unique(sections.flatMap(([, list]) => list));

// One copy of each text, whatever its line breaks, with everything it covers.
const texts = new Map();
for (const p of all) {
  for (const text of p.texts) {
    const key = text.replace(/\s+/g, " ").trim();
    if (!texts.has(key)) texts.set(key, { text: text.replace(/\r\n/g, "\n").replace(/^\s*\n|\s+$/g, ""), covers: new Set() });
    texts.get(key).covers.add(label(p));
  }
}

const wrap = (words, indent) =>
  words.reduce((lines, word) => {
    const last = lines.length - 1;
    if (last >= 0 && lines[last].length + word.length + 1 <= 78) lines[last] += ` ${word}`;
    else lines.push(indent + word);
    return lines;
  }, []);
const mpl = sections[1][1].filter((p) => /MPL/.test(p.license));

const out = `# Third-party software in Loach

Loach is built with the open-source software listed here. Each package is under
its own license; the texts follow the list.

The built-in engine (Lemonade and llama.cpp) isn't part of Loach's installers:
Loach downloads it from its GitHub releases, with its own license files.

Under the Mozilla Public License 2.0, unmodified, with the source code at:
${mpl.map((p) => `- ${label(p)}: https://static.crates.io/crates/${p.name}/${p.name}-${p.version}.crate`).join("\n")}

<!--
Written by scripts/third-party-licenses.mjs: don't edit it by hand.
Dependencies: ${fingerprint()}
-->

${sections
  .map(([title, list]) => `## ${title}\n\n${list.map((p) => `- [${label(p)}](${p.url}) - ${p.license}`).join("\n")}`)
  .join("\n\n")}

## License texts

${[...texts.values()]
  .map(({ text, covers }) => {
    const names = [...covers];
    const list = wrap(names.map((n, i) => (i < names.length - 1 ? `${n},` : n).replaceAll(" ", "\u00a0")), "");
    return `For:\n${list.join("\n").replaceAll("\u00a0", " ")}\n\n\`\`\`\`text\n${text}\n\`\`\`\``;
  })
  .join("\n\n")}
`;
writeFileSync(OUT, out);
console.log(`${path.relative(root, OUT)}: ${all.length} packages, ${texts.size} texts, ${Math.round(out.length / 1024)} KB`);
