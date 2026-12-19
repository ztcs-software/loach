<div align="center">

# Loach

**A native, local-first AI workspace for desktops**

Run local LLMs with [Ollama](https://ollama.com) or connect any OpenAI-compatible API endpoint side-by-side, with a focused UX and native apps for Windows, Linux and macOS.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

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

Loach is a desktop app for working with language models. It runs local models through Ollama and connects to any OpenAI-compatible endpoint, including llama.cpp, LM Studio, vLLM and LiteLLM.

With a local model such as Qwen, Gemma, DeepSeek, GPT-OSS or Mistral, your chats stay on your computer. Loach has no telemetry and no account to create, works offline, and is free, with no subscription or usage limits.

On first launch Loach offers to install a model sized for your hardware, so you can start chatting right away. When you need more, there are project Spaces, a Library for your documents, memory and tools. With Agents and Skills you can save a setup for a kind of work - its instructions, model and tools - and install skills in the open [Agent Skills](https://agentskills.io) format, which the model loads when a task calls for one.

![Loach UI: new chats explain a concept, call the calculate tool, write TypeScript, summarize an attached PDF, and run a Researcher agent that follows a plan and hands fact-checking to a sub-agent](docs/images/loach-demo.webp)

---

## ✨ Features

- **Local and cloud models, side by side** - switch between Ollama models and any OpenAI-compatible endpoint from the chat header. Pull, customize and delete local models from inside the app, and set parameters per chat.
- **Agents** - save a setup for a kind of work - instructions, a model, the tools it may use - and pick it for a chat by typing `@`. Agents such as Code Reviewer and Translator come built in, and the model can hand a self-contained task to one of your agents as a sub-agent.
- **Spaces** - group chats around a project, with shared instructions, reference sources and memory.
- **Library** - keep texts, files and web links in one place and attach them to any chat or Space. Big sources are searched by keyword, or by meaning with an optional embedding model, and each reply shows which sources it used.
- **Memory** - Loach notes lasting facts about you as you chat, with an Undo on every change and an editor that links each fact back to its chat. Each Space keeps its own memory; global memories, which go into every chat, are opt-in.
- **Tools** - models can call built-in tools - calculate, unit convert, text diff, hash, JSON, PDF generation and more - over several rounds in one reply, keeping a plan checklist in view on longer tasks.
- **Work in folders** - add a folder to a chat and the model can read, search and edit its files, sandboxed to that folder and asking before every change. Running scripts is opt-in, since a script runs as you, with access to all your files.
- **MCP and Agent Skills** - connect Model Context Protocol servers over Streamable HTTP or as local stdio processes, and approve each tool call before it runs. Opt-in [Agent Skills](https://agentskills.io) give the model instructions and scripts to load when a task fits.
- **Code canvas** - open any code block in a wider, resizable view that updates live as the model streams. HTML renders as a live page in an offline sandbox.
- **Snippets** - save reusable prompts, with variables that fill in when you run them, and start a pre-filled chat in one click.
- **Private chats** - an ephemeral chat that writes nothing to disk and wipes its transcript the moment you close it.
- **Search** - search across chats, messages, Spaces, snippets and the Library, plus a browser-style finder inside each chat.
- **Backup and app lock** - back up your content to a JSON file, restore it, or permanently delete your data. An optional PIN or password gates the app's window, not the data on disk - see [Storage and privacy](#-storage-and-privacy).

**Also included:** slash commands, a context-usage bar with compaction, tones, voice dictation and read-aloud, LaTeX math, chat folders, labels and archive, forking, pinned responses, web fetch, sharing a message as an image, themes and in-app updates. The [feature documentation](docs/FEATURES.md) covers all of it in detail.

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
> For local models make sure [Ollama](https://ollama.com) is up and running - see [Using with Ollama](#using-with-ollama). If you don't have any models pulled yet, Loach will offer to install one during onboarding, sized against your GPU's VRAM (or system RAM when there's no discrete GPU) so the suggestion actually runs well on your machine.

### Install on Windows

Requires **Windows 10 or 11, 64-bit (x86_64)**. Run the downloaded `Loach_*-setup.exe` and follow the installer.

Loach's window runs on the Microsoft Edge WebView2 runtime, which is part of Windows 11; on Windows 10 the installer downloads it when it's missing.

The installer isn't code-signed, so Windows SmartScreen may show a *"Windows protected your PC"* warning when you run it. Click **More info**, then **Run anyway**.

### Install on Linux

From the folder you downloaded the package to:

- **Debian / Ubuntu (`.deb`)**: `sudo apt install ./Loach_*_amd64.deb`
- **Fedora / RHEL / openSUSE (`.rpm`)**: `sudo dnf install ./Loach-*.x86_64.rpm` (or `sudo zypper install ./Loach-*.x86_64.rpm`)
- **Any distro (`.AppImage`)**: `chmod +x Loach_*_amd64.AppImage && ./Loach_*_amd64.AppImage`

Builds target **glibc 2.35**, which makes **Ubuntu 22.04** and **Debian 12** the oldest supported distributions.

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

---

## 🚀 Getting started

Loach doesn't provide built-in models, so it needs a provider: Ollama or an OpenAI-compatible endpoint.

### Using with Ollama

```bash
ollama serve
ollama pull gemma4:e4b      # or any other tag
```

Loach probes `http://localhost:11434` on launch. Pulled models appear in the chat header dropdown automatically; the **Models** page, opened from the sidebar, also lets you pull new tags and customize existing ones from inside the app.

You don't have to run `ollama serve` yourself either - when nothing is answering, the model picker offers a **Start Ollama** button, and **Settings → Providers** can start it automatically every time Loach opens (when Ollama is installed on this computer).

### Using with OpenAI-compatible endpoints

Open **Settings → Providers**, paste your API key (stored safely in your OS credential manager), and point the base URL to any compatible endpoint:

| Provider | Base URL |
|---|---|
| OpenAI | `https://api.openai.com/v1` *(default)* |
| vLLM | `http://localhost:8000/v1` |
| LM Studio | `http://localhost:1234/v1` |
| LiteLLM | `http://localhost:4000` |
| llama.cpp `llama-server` | `http://localhost:9931/v1` |
| Groq, OpenRouter, Together, Fireworks, Mistral | per their docs |

Only one OpenAI-compatible endpoint is active at a time - switch the base URL in Settings whenever you want to point to a different provider.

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
| Library search | SQLite FTS5 keyword index + optional embeddings (Ollama or OpenAI-compatible), merged by reciprocal-rank fusion |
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
| Chats, messages, folders, spaces (instructions, reference sources, memories), the Library (texts, files, links, datasets and their search index), global memories, agents, which skills each chat has loaded, snippets, snippet variables and saved fill-ins, MCP servers (including their headers and environment variables), app settings | SQLite at `<app-data-dir>/loach.db`, unencrypted |
| OpenAI-compatible API key | OS credential manager (Windows Credential Manager / Linux Secret Service / macOS Keychain) |
| App-lock hash + hint | OS credential manager - same store, separate entry |
| App-lock marker (whether a lock is set, its method, PIN length and whether it has a hint - no hashes) and failed-unlock count | `app_lock.json` and `app_lock_attempts.json` next to `loach.db` |
| Skills you import | `skills` folder next to `loach.db`; skills in `~/.agents/skills` are read where they are |
| Attached files (images, text, PDF, DOCX) and PDFs the pdf tool generates | Stored with their message in `loach.db`; no separate file store |
| Layout, per-model Thinking defaults and references to memory turns waiting for extraction | The web view's local storage |
| Code opened in VS Code from the canvas | `canvas` folder in the app cache directory |
| App data dir on Windows | `%APPDATA%\dev.loach.app\` |
| App data dir on Linux | `~/.local/share/dev.loach.app/` |
| App data dir on macOS | `~/Library/Application Support/dev.loach.app/` |

`loach.db` is plain, unencrypted SQLite: anyone who can read your user account's files can read your chats, memories and MCP credentials, with or without the app lock, which gates Loach's own window only. On a laptop, full-disk encryption (BitLocker, FileVault, LUKS) with an OS login is what keeps that data private if the machine is lost or stolen.

Loach launches and works completely offline as long as you stick to local providers. The **Models** library, **Spaces**, the **Library**, **Snippets**, search, parameter sidebar, app lock, and chat history are all available without network access. Only chat generations against remote endpoints (OpenAI, Groq, OpenRouter, …), model pulls, web fetch and Library links, embeddings from a remote endpoint, remote MCP servers (and the first launch of an `npx`/`uvx` one, which downloads its package), update checks and, depending on your system, voice dictation require an internet connection.

---

## 📜 License

[MIT](LICENSE) © ZTCS
