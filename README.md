<div align="center">

# Loach

**A native, local-first AI workspace for desktops**

Run local LLMs with Loach Engine or [Ollama](https://ollama.com), or connect Anthropic and any OpenAI-compatible API side-by-side, with a focused UX and native apps for Windows, Linux and macOS.

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

[![Latest release](https://img.shields.io/github/v/release/ztcs-software/loach?label=release)](https://github.com/ztcs-software/loach/releases)
[![Release build](https://github.com/ztcs-software/loach/actions/workflows/release.yml/badge.svg)](https://github.com/ztcs-software/loach/actions/workflows/release.yml)

![Tauri 2](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=white)
![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)
![Rust 1.94.1+](https://img.shields.io/badge/Rust-1.94.1+-000000?logo=rust&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind-3-38BDF8?logo=tailwindcss&logoColor=white)
![Ollama](https://img.shields.io/badge/Ollama-compatible-000000?logo=ollama&logoColor=white)

</div>

---

## 🔭 Overview

Loach is a desktop app for working with language models. It runs local models with Loach Engine ([llama.cpp](https://github.com/ggml-org/llama.cpp) + [Lemonade](https://github.com/lemonade-sdk/lemonade), downloaded when you ask) or through Ollama, and connects to Anthropic and any OpenAI-compatible endpoint, including OpenAI, Google Gemini, OpenRouter, llama.cpp, LM Studio, vLLM and LiteLLM.

With a local model such as Qwen, Gemma, DeepSeek, GPT-OSS or Mistral, your chats stay on your computer. Loach has no telemetry and no account to create, works offline, and is free, with no subscription or usage limits.

On first launch Loach offers to set up Loach Engine and download a model - nothing else to install - so you can start chatting right away. When you need more, there are project Spaces, a Library for your documents, memory and tools. With Agents and Skills you can save a setup for a kind of work - its instructions, model and tools - and install skills in the open [Agent Skills](https://agentskills.io) format, which the model loads when a task calls for one.

![Loach UI: new chats explain a concept, call the calculate tool, write TypeScript, summarize an attached PDF, and run a Researcher agent that follows a plan and hands fact-checking to a sub-agent](docs/images/loach-demo.webp)

---

## ✨ Features

- **Local and cloud models, side by side** - Loach Engine, Ollama, Anthropic and any number of OpenAI-compatible connections, each model picker listing them all. Download, pause and delete local models from inside the app (any GGUF model on Hugging Face included), give any model its own system prompt and defaults, and set parameters per chat.
- **Agents** - save a setup for a kind of work - instructions, a model, the tools it may use - and pick it for a chat by typing `@`. Agents such as Code Reviewer and Translator come built in, and the model can hand a self-contained task to one of your agents as a sub-agent.
- **Spaces** - group chats around a project, with shared instructions, reference sources and memory.
- **Library** - keep texts, files and web links in one place and attach them to any chat or Space. Big sources are searched by keyword, or by meaning with an optional embedding model, and each reply shows which sources it used.
- **Memory** - Loach notes lasting facts about you as you chat, with an Undo on every change and an editor that links each fact back to its chat. Each Space keeps its own memory; global memories, which go into every chat, are opt-in.
- **Tools** - models can call built-in tools - calculate, unit convert, text diff, hash, JSON, PDF generation and more - over several rounds in one reply, keeping a plan checklist in view on longer tasks.
- **Routines** - send a prompt on a schedule, such as a morning briefing, a web page to watch or a weekly TODO sweep, and find each run in its own chat. They run on your computer while Loach is open, in the tray included, catch up on a run they missed, and never approve a tool call for you.
- **Writer** - write text or code in an editor that saves as you type, and ask a model to improve a passage, change a section, proofread the whole document or continue where you stopped. Its changes are marked in place for you to accept or discard.
- **Arena** - send one message to two models side by side, or to one model set up two ways, compare their replies and speed, blind if you like, and carry on with the better one as a chat.
- **Work in folders** - add a folder to a chat and the model can read, search and edit its files, sandboxed to that folder and asking before every change. Running scripts is opt-in, since a script runs as you, with access to all your files.
- **MCP and Agent Skills** - connect Model Context Protocol servers over Streamable HTTP or as local stdio processes, and approve each tool call before it runs. Opt-in [Agent Skills](https://agentskills.io) give the model instructions and scripts to load when a task fits.
- **Code canvas** - open any code block in a wider, resizable view that updates live as the model streams, then edit it and send your version back with your next message. HTML renders as a live page in an offline sandbox.
- **Snippets** - save reusable prompts, with variables that fill in when you run them, and start a pre-filled chat in one click.
- **Private chats** - an ephemeral chat that writes nothing to disk and wipes its transcript the moment you close it.
- **Search** - search across chats, messages, Spaces, snippets, the Library, documents, routines and agents, plus a browser-style finder inside each chat.
- **Backup and app lock** - back up your content to a JSON file, restore it, or permanently delete your data. An optional PIN or password gates the app's window, not the data on disk - see [Storage and privacy](#-storage-and-privacy).

**Also included:** slash commands, a context-usage bar with compaction, tones, voice dictation and read-aloud, LaTeX math, chat folders, labels and archive, forking, pinned responses, reading links in your messages, sharing a message as an image, themes and in-app updates. The [feature documentation](docs/FEATURES.md) covers all of it in detail.

---

## 💾 Install Loach

![Windows](https://img.shields.io/badge/Windows-0078D6?logo=windows&logoColor=white)
![Linux](https://img.shields.io/badge/Linux-FCC624?logo=linux&logoColor=black)
![macOS](https://img.shields.io/badge/macOS-000000?logo=apple&logoColor=white)

Loach can be installed from a pre-built package (Windows, Linux, macOS) or built from source.

### Install from a pre-built package

Each stable release comes with pre-built packages: `.exe` for Windows, `.deb`, `.rpm` and `.AppImage` for Linux, and `.dmg` for macOS.

**👉 Download a pre-built package from the [latest stable release](https://github.com/ztcs-software/loach/releases/latest)**

> [!NOTE]
> For local models you don't need anything else: onboarding offers to install Loach Engine and download one of its recommended models. Prefer [Ollama](https://ollama.com)? Pick it there instead - see [Getting started](#-getting-started).

### Install on Windows

Requires **Windows 10 or 11, 64-bit (x86_64)**. Run the downloaded `Loach_*-setup.exe` and follow the installer.

Loach's window runs on the Microsoft Edge WebView2 runtime, which is part of Windows 11; on Windows 10 the installer downloads it when it's missing.

The installer isn't code-signed, so Windows SmartScreen may show a *"Windows protected your PC"* warning when you run it. Click **More info**, then **Run anyway**.

### Install on Linux

From the folder you downloaded the package to:

- **Debian / Ubuntu (`.deb`)**: `sudo apt install ./Loach_*_amd64.deb`
- **Fedora / RHEL / openSUSE (`.rpm`)**: `sudo dnf install ./Loach-*.x86_64.rpm` (or `sudo zypper install ./Loach-*.x86_64.rpm`)
- **Any distro (`.AppImage`)**: `chmod +x Loach_*_amd64.AppImage && ./Loach_*_amd64.AppImage`

Builds target **glibc 2.35**, which makes **Ubuntu 22.04** and **Debian 12** the oldest supported distributions. Loach Engine needs **glibc 2.38**, OpenSSL 3 and libdrm (**Ubuntu 24.04**, **Debian 13**, **Fedora 39** or newer; Fedora 45 and newer need the `openssl3-libs` package); on older systems Loach runs and offers Ollama and the API providers instead.

### Install on macOS

Requires **macOS 11 or later with Safari 16.4+** - on Big Sur or Monterey, update Safari first.

The macOS build is **Apple Silicon (M-series CPUs) only** and is currently not notarized in the Apple Developer Program. On first launch macOS will block the app with a *"Loach is damaged and can't be opened"* or *"Apple cannot verify..."* warning. Bypass it once and the app runs normally:

- For *"Apple cannot verify..."*: on macOS 14 and earlier, **right-click** `Loach.app` in **Applications** → **Open** → click **Open** in the prompt; on macOS 15 and later, try to open it once, then click **Open Anyway** in **System Settings → Privacy & Security**. Or, for either warning:
- Open **Terminal** and run:
  ```bash
  xattr -cr /Applications/Loach.app
  ```
  then launch the app normally.

Auto-updates are delivered through Loach's own signed updater (independent of Apple), so you only need to do this once on install. If a future update is blocked the same way, the same workaround applies.

### Build from source

#### Prerequisites

- **Node.js 22.13+** (or 24 / 26+) and **npm** - the locked pdfjs-dist 6 needs 22.13, and Vitest 5 runs only on Node 22, 24 and 26+.
- **Rust 1.94.1+** via [`rustup`](https://rustup.rs) - the dependency tree's minimum; CI builds on 1.94.1
- Platform build tooling - install once via the official Tauri prerequisites guide: <https://tauri.app/start/prerequisites/>
  - **Windows**: Microsoft Visual Studio Build Tools, WebView2 runtime (preinstalled on Windows 11)
  - **Linux**: `libwebkit2gtk-4.1-dev`, `libappindicator3-dev` (or `libayatana-appindicator3-dev`), `librsvg2-dev`, `build-essential`, `libssl-dev`, `pkg-config`; bundling `.AppImage` / `.rpm` installers also needs `patchelf`, `rpm`, `file` and `wget`. No Secret Service headers are needed - the keyring backend is pure Rust.
  - **macOS**: Xcode Command Line Tools (`xcode-select --install`)

#### Clone and install

```bash
git clone https://github.com/ztcs-software/loach.git
cd loach
npm install
```

#### Run in development

```bash
npm run tauri dev
```

The Vite dev server runs on `http://localhost:1420` and the Tauri shell embeds it.

#### Build production installers

```bash
npm run tauri -- build --no-sign
```

`--no-sign` skips the signed updater artifacts, which need the release signing key (`TAURI_SIGNING_PRIVATE_KEY`); without it the build fails after bundling. Outputs land in `src-tauri/target/release/bundle/`:

- **Windows**: `.exe` (NSIS)
- **Linux**: `.deb`, `.rpm` and `.AppImage`
- **macOS**: `.dmg` and `.app` (Apple Silicon)

#### After changing a dependency

```bash
npm run licenses
```

This rewrites [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md), the license texts of the npm packages and Rust crates in Loach's builds, which every installer carries. Commit it with the lockfiles: `npm test` fails when a dependency or the pinned Rust version changes without it. It needs Rust 1.94.1 from `rustup` (`rustup toolchain install 1.94.1`), and it stops on a package published without its license text, which you then add to `NO_FILE` in `scripts/third-party-licenses.mjs`.

---

## 🚀 Getting started

Loach needs a provider. Onboarding asks which one; **Settings → Providers** adds, edits and removes them later.

### Loach Engine

Loach Engine is llama.cpp + Lemonade, which Loach downloads and runs for you. Pick **Loach Engine** in onboarding, or press **Install** on its card in **Settings → Providers**. Before anything downloads, Loach shows what it will fetch and where it goes:

- the engine, [Lemonade](https://github.com/lemonade-sdk/lemonade) (about 11 MB), from GitHub;
- the [llama.cpp](https://github.com/ggml-org/llama.cpp) build for your computer, from GitHub: CUDA for an NVIDIA GPU (about 500-640 MB), Vulkan for other GPUs (about 40 MB), Metal on a Mac, or the CPU build (about 26 MB);
- a model you choose, from Hugging Face (a few in Lemonade's catalog, marked so, from ModelScope).

Every download is checked against a checksum, and everything goes into Loach's local app-data folder. The engine runs only on your computer and stays offline except while a download you started runs.

### Using with Ollama

```bash
ollama serve
ollama pull gemma4:e4b      # or any other tag
```

Loach probes `http://localhost:11434` on launch. Pulled models appear in the chat header dropdown automatically; the **Models** page, opened from the sidebar, also lets you pull new tags from inside the app.

You don't have to run `ollama serve` yourself either - when nothing is answering, the model picker offers a **Start Ollama** button, and **Settings → Providers** can start it automatically every time Loach opens (when Ollama is installed on this computer).

### Using with OpenAI-compatible endpoints

In **Settings → Providers**, **Add a connection** and pick a preset, or **Custom** for any compatible endpoint. Add as many as you like; each keeps its own API key in your OS credential manager.

| Preset | Base URL |
|---|---|
| OpenAI | `https://api.openai.com/v1` |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai/` |
| OpenRouter | `https://openrouter.ai/api/v1` |
| LM Studio | `http://localhost:1234/v1` |
| llama.cpp `llama-server` | `http://localhost:9931/v1` (8080 on older builds) |
| vLLM | `http://localhost:8000/v1` |
| LiteLLM | `http://localhost:4000` |

### Using with Anthropic

**Add a connection → Anthropic**, then paste an API key, or switch on **Use this computer's Anthropic sign-in** to use the sign-in from Anthropic's `ant auth login` (or `ANTHROPIC_API_KEY`). Claude's reasoning summaries show in the Thinking panel, and a request Claude's safety checks decline is retried on the model Anthropic recommends for it (you can turn that off on the connection's card).

---

## 🛠️ Tech stack

| Layer | Choice |
|---|---|
| Desktop shell | Tauri 2.x (Rust) |
| Frontend | React 19 + Vite 8 + TypeScript |
| Styling | Tailwind CSS + shadcn/ui (Radix primitives) + `tailwindcss-animate` + `@tailwindcss/typography` |
| Icons | `lucide-react` |
| State | Zustand (in-memory; backed by SQLite for persistence where appropriate) |
| Storage | SQLite via `rusqlite` (bundled feature - no system dependency) |
| Loach Engine | [llama.cpp](https://github.com/ggml-org/llama.cpp) + [Lemonade](https://github.com/lemonade-sdk/lemonade) (`lemond`, embeddable build), downloaded on demand, pinned and checksum-verified |
| Anthropic | Anthropic's official Rust SDK (`anthropic` crate) over the same `reqwest` client |
| Library search | SQLite FTS5 keyword index + optional embeddings (Loach Engine, Ollama or OpenAI-compatible), merged by reciprocal-rank fusion |
| Secrets | `keyring` crate → Windows Credential Manager / Linux Secret Service / macOS Keychain |
| Argon2id | `argon2` (for app-lock hashing) |
| HTTP | `reqwest` with streaming + `rustls-tls` |
| Markdown | `react-markdown` + `remark-gfm` + `rehype-highlight` (highlight.js) |
| Math | `remark-math` + `rehype-katex` + KaTeX, lazy-loaded from the bundle on first use |
| Document parsing | `pdfjs-dist` (PDF) + `mammoth` (DOCX) |
| PDF generation | `printpdf` 0.12 with bundled Liberation Sans fonts, subset at render time (Latin-script text; other characters print as `?`) |
| Workspace files | `walkdir` + `glob` + `regex` (no backtracking), `encoding_rs` + `chardetng` to edit non-UTF-8 files in their own encoding |
| System tray | Tauri 2 built-in (`tray-icon` feature) |

---

## 🔒 Storage and privacy

| What | Where |
|---|---|
| Chats, messages, folders, spaces (instructions, reference sources, memories), the Library (texts, files, links, datasets and their search index), global memories, agents, routines and their run history, Writer documents and their earlier versions, which skills each chat has loaded, snippets, snippet variables and saved fill-ins, provider connections, each model's settings, MCP servers (including their headers and environment variables), app settings | SQLite at `<app-data-dir>/loach.db`, unencrypted |
| API keys (one per connection) | OS credential manager (Windows Credential Manager / Linux Secret Service / macOS Keychain) |
| Loach Engine, its llama.cpp build and its models | Loach's local app-data folder: `%LOCALAPPDATA%\dev.loach.app\` on Windows (not the roaming profile), the app data dir below on Linux and macOS; never exported |
| App-lock hash + hint | OS credential manager - same store, separate entry |
| App-lock marker (whether a lock is set, its method, PIN length and whether it has a hint - no hashes) and failed-unlock count | `app_lock.json` and `app_lock_attempts.json` next to `loach.db` |
| Skills you import | `skills` folder next to `loach.db`; skills in `~/.agents/skills` are read where they are |
| Attached files (images, text, PDF, DOCX) and PDFs the pdf tool generates | Stored with their message in `loach.db`; no separate file store |
| Layout and references to memory turns waiting for extraction | The web view's local storage |
| Code opened in VS Code from the canvas | `canvas` folder in the app cache directory |
| App data dir on Windows | `%APPDATA%\dev.loach.app\` |
| App data dir on Linux | `~/.local/share/dev.loach.app/` |
| App data dir on macOS | `~/Library/Application Support/dev.loach.app/` |

`loach.db` is plain, unencrypted SQLite: anyone who can read your user account's files can read your chats, memories and MCP credentials, with or without the app lock, which gates Loach's own window only. On a laptop, full-disk encryption (BitLocker, FileVault, LUKS) with an OS login is what keeps that data private if the machine is lost or stolen.

Loach launches and works completely offline as long as you stick to local providers. The **Models** library, **Spaces**, the **Library**, **Snippets**, search, parameter sidebar, app lock, and chat history are all available without network access. Only chat generations against remote endpoints (Anthropic, OpenAI, Gemini, OpenRouter, …), installing Loach Engine and downloading models, links in your messages and in the Library, embeddings from a remote endpoint, remote MCP servers (and the first launch of an `npx`/`uvx` one, which downloads its package), update checks and, depending on your system, voice dictation require an internet connection. **Settings → Security → Internet cutoff** blocks all of them, along with scripts and local MCP servers, which could go online by themselves; models on your computer or your own network keep working.

Loach Engine downloads only when you ask - the engine and its llama.cpp build from GitHub, models from Hugging Face or, for a few marked so, ModelScope - and checks each download against a checksum. Otherwise it runs offline: no update checks, no telemetry, nothing sent off your computer, and it accepts connections only from your computer. On Windows it also holds two UDP sockets, one of them open on all network addresses, which its WebSocket library uses only to send itself one-byte wake-up messages over loopback; Windows Firewall doesn't ask about them.

---

## 🙏 Credits

Loach Engine is [llama.cpp](https://github.com/ggml-org/llama.cpp) (MIT License) + [Lemonade](https://github.com/lemonade-sdk/lemonade) (Apache License 2.0): llama.cpp runs the models, Lemonade manages it. Loach downloads both from their GitHub releases when you install the engine; neither is bundled in Loach's installers.

---

## 📜 License

[Apache License 2.0](LICENSE) © ZTCS

The open-source software Loach is built with is under its own licenses, in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Installed copies open it from **Settings → About**.
