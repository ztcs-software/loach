# Loach — Feature Documentation

A native desktop chat client for language models: on this computer with its
own built-in engine or Ollama, or through Anthropic and any OpenAI-compatible
API. Loach runs as a Tauri 2 app on Windows, Linux and macOS, stores
everything locally in SQLite, and keeps API keys and the app-lock hash in the
OS credential store.

This document is the source of truth for the public documentation website. Each
section describes a user-visible feature, what problem it solves, and the
options that surround it. Internal implementation notes are kept out unless
they leak through the UX.

---

## 1. Providers

Loach is a chat client, not a model. It needs at least one provider: its own
**built-in engine**, which runs models on this computer, or a connection to
**Ollama**, **Anthropic** or any **OpenAI-compatible** server. **Settings →
Providers** lists them all; each model picker shows the models of every
connection switched on there, one group per connection.

### 1.1 Built-in engine (on this computer)

Loach can download and run its own engine: **Lemonade** (its embeddable
`lemond` server), which runs models with **llama.cpp**. Nothing else to
install, and no separate app to keep running.

- **Setting it up** — in onboarding (§15) or from the engine card at the top
  of **Settings → Providers**. Before anything downloads, the setup says what
  this computer has (GPU and its memory, RAM, free disk) and what **Install**
  will download:
  - the engine, Lemonade (about 11 MB), from GitHub (`lemonade-sdk/lemonade`);
  - the llama.cpp build for this computer, from GitHub: CUDA for an NVIDIA
    GPU (about 500–640 MB), Vulkan for other GPUs, AMD and Intel included
    (about 40 MB), Metal on a Mac, or the CPU build (about 26 MB), picked from
    the engine's own hardware probe;
  - then a model, which you choose: each shows its size first, and comes
    from Hugging Face;
  - and into which folders all of it goes.
  Nothing downloads until you press **Install**. The install shows its five
  steps (download, check, unpack, start, set up llama.cpp) with progress and
  a **Cancel** button; on a typical connection it takes under a minute.
- **Verified downloads** — the engine archive is checked against the SHA-256
  Loach ships for it before anything is unpacked, and the engine checks the
  llama.cpp build against a checksum Loach writes into its configuration; a
  mismatch installs nothing. Models are checked against Hugging Face's own
  hashes.
- **When an install fails**, the setup says what went wrong and what to do —
  no internet connection, a download that didn't match its checksum, security
  software blocking the engine, a port it couldn't open, a full disk, or a
  system that can't run it — with **Try again** and **Connect a provider
  instead**.
- **Models** — onboarding and the Models page (§6) list recommended models,
  any GGUF model on Hugging Face can be added by its repository, any other
  model of Lemonade's catalog by its name, and a GGUF file already on this
  computer can be imported. Downloads can be paused,
  resumed and cancelled. A model's big files come over several
  connections at once, up to 32 on a fast line and fewer on a slow one, as
  Hugging Face can hold a single connection to a small part of what your line
  takes.
- **Running** — the engine accepts connections only from this computer, on
  a port chosen at each start, with keys that change every launch.
  `LEMONADE_*` and `LLAMA_*` environment variables, set for a server of your
  own, don't reach it. Requests to it, to a local Ollama and to any other
  server on this computer never go through a proxy (`HTTP(S)_PROXY`,
  `ALL_PROXY` or the system's). It starts when a chat or the Library needs
  it (once you've pressed **Stop**, or it gave up after an error, the Library
  waits for **Start** or a message to a built-in model), unloads models after **Settings → Local models →
  Keep models loaded**, and switching between it and Ollama unloads the
  other side's models so they don't compete for graphics memory. Nothing is
  loaded into memory while the app lock (§13) is unanswered.
- **Speed** — clicking into the message box, typing or attaching an image
  loads the chat's model and has it read the conversation so far, so a send
  waits only for its own message to be read. Text a model copies from the
  prompt (a proofread, an edited file) is guessed ahead and checked, which
  makes it several times faster; the model still picks every word. A vision
  model loads without its image part, which takes extra graphics memory,
  until a chat has an image: the first image loads the model again.
- **The engine card** — status (running, stopped, failed), the Lemonade
  version and llama.cpp build, the models folder and its size, **Start**,
  **Stop**, **Restart**, **Open logs**, and **Uninstall** (keeping the models
  for a later reinstall, or deleting them too).
- **Updates** — the engine version is pinned per Loach release and changes
  only when Loach updates; the card offers **Update the engine** then. An
  update that fails says why, and the installed engine keeps working. One
  that stops at the llama.cpp step leaves the new engine without its build:
  the card offers **Finish setting up**, and the next message to a built-in
  model finishes it too.
- **Shutting down** — quitting Loach stops the engine and the llama.cpp
  processes it started. If Loach itself crashes or is killed, they stop too:
  a job object on Windows, a watchdog pipe on Linux and macOS.
- **Where it runs** — Windows x86_64; Linux x86_64 with glibc 2.38 or newer,
  OpenSSL 3 and libdrm (Ubuntu 24.04, Debian 13, Fedora 39 or newer; Fedora 45
  and newer need the `openssl3-libs` package); Apple Silicon Macs. On a
  system that can't run it, the setup says why and offers the other
  providers instead.

Existing installs keep their provider: Loach doesn't move them to the
built-in engine. The empty chat screen shows a one-time **Built-in engine
available** card; **Set it up** opens the engine card, and either button puts
the card away for good.

### 1.2 Ollama

Loach talks to an `ollama serve` process over HTTP.

- **Base URL** — defaults to `http://localhost:11434`. Override in
  **Settings → Providers** if you run Ollama on another machine or port.
  At `0.0.0.0`, which means every address of this computer, Loach starts
  Ollama there and reaches it at `127.0.0.1`.
- **Auto-detected on launch** — Loach probes the base URL as soon as it
  starts, so pulled models appear in the model picker without a refresh. If
  Ollama isn't running, the picker says so and offers **Start Ollama**
  (below); its section of the Models page shows the connection error.
- **Test connection** — the Providers panel exposes a one-click probe that
  pings `/api/tags` and reports whether the daemon answered and how many
  models it lists, so the user can confirm a custom base URL works without
  leaving Settings.
- **Start Ollama** — when the daemon isn't answering, the model picker
  shows a **Start Ollama** button that launches it on demand and swaps in
  the model list once it responds. Errors surface in the menu itself.
- **Auto-launch Ollama** — an opt-in switch in **Settings → Providers**
  does the same thing at startup, if nothing is already running. Off by
  default (starting a background service is the user's call) and limited
  to a base URL that points at this computer — a remote Ollama isn't
  Loach's to start. The button above has the same limit: it refuses a
  base URL on another machine.
- **Streaming**, **multimodal images**, and **thinking-mode reasoning** are
  passed through to the daemon when the chosen model supports them.
- Ollama can be switched off, not removed.

### 1.3 OpenAI-compatible connections

Any endpoint that implements `/v1/chat/completions` works, and you can add
as many as you like, each with its own name, URL and key: **Add a connection**
offers presets for **OpenAI**, **Google Gemini**, **OpenRouter**, **LM
Studio** (`http://localhost:1234/v1`), **llama.cpp** (`llama-server`,
`http://localhost:9931/v1` on current builds, 8080 on older ones), **vLLM**
(`http://localhost:8000/v1`), **LiteLLM** (`http://localhost:4000`), or a
**Custom** URL.

- **API key** — one per connection, saved into the OS credential manager
  (Windows Credential Manager, Linux Secret Service, macOS Keychain). Never
  written to disk in plain text, never shipped to the renderer. Sent only
  over `https://`, or over `http://` to this computer (`localhost`,
  `127.0.0.1`, `::1`) — an `http://` server elsewhere on the network gets no
  key, so one that requires it answers 401. Under the key field, a hosted
  preset links to where its keys are created; a local one, to its docs on
  keys. A key stays with the server it was saved for: moving a connection to
  another server (another scheme, host or port) removes it, after asking,
  while another path on the same server keeps it.
- **Catalog listing** — fetched with the connection's key, or without one
  for a server that takes none (local servers don't); a hosted preset
  (OpenAI, Gemini, OpenRouter) on its own URL is asked only once it has a
  key, rather than answering 401.
- **Test connection** — calls the endpoint's `/models` listing with the
  stored key (when the rules above let it be sent) and reports the model
  count (or a readable error).
- **Default model** — adding a connection, or saving its key, makes its
  recommended model the default only while **Use most recent** has none yet
  (OpenAI: `gpt-6.3-astra`, then `gpt-6.2-sol`; Gemini: `gemini-helium`, then
  `gemini-3.8-flash`; OpenRouter: `openrouter/auto`). A default you already
  have never changes.
- **Removing a connection** deletes its key. Chats, agents and Spaces that
  use it keep their messages and ask for another model on their next send;
  re-adding the preset brings them back.
- **Reasoning models** — OpenAI's o-series and GPT-5 refuse `max_tokens`
  and a non-default `temperature`. When a server turns a request down over
  either field, Loach resends it with `max_completion_tokens` in place of
  `max_tokens`, or without the temperature. DeepSeek's thinking models
  refuse a chat with tools unless their earlier reasoning comes back with
  it: Loach then resends it with the reasoning, which no other server gets.
  GPT-6.1 Terra and GPT-6 Luna can't call tools through Chat Completions
  the way Loach uses it.
- **Google Gemini** goes through Google's OpenAI compatibility layer, which
  Google labels beta. Loach shows no thinking text for Gemini and offers no
  Thinking switch; the thought signatures Gemini 3 and later require are
  sent back with their tool calls within a reply. A `/delegate` you type may
  fail on the round after it with Gemini 3 and later.
- **Context window** — these servers don't report their window and ignore
  `num_ctx`, so Loach assumes **32k** (32,768 tokens) unless the chat or the
  model's settings (§6.2) set a context length (§8). The figure sizes Library
  sources (§4.4), the context usage bar (§2.10) and how much of a reply's
  earlier tool results is kept as it goes on (§9), so with a larger model set
  its real window.

### 1.4 Anthropic

One Anthropic connection, added from **Add a connection → Anthropic**, talks
to Anthropic's Messages API through Anthropic's official SDK.

- **Signing in** — an API key (stored in the OS credential manager, with a
  link to where keys are created), or the switch **Use this computer's
  Anthropic sign-in**, which uses the sign-in from Anthropic's `ant auth
  login`, or `ANTHROPIC_API_KEY` set where Loach runs.
- **Thinking** — Claude decides how much to think, at the model's default
  effort, and its reasoning summaries appear in the Thinking panel; there's
  no Thinking switch (current models always think). On Claude Opus 5.5 the
  short notes Claude writes between tool calls show there too. Within one
  reply, Claude's turns go back to it exactly as it sent them, so its
  reasoning carries through a run of tool calls.
- **Parameters** — Claude takes no sampling settings; the Parameters panel
  (§8) shows only **Max Tokens** (64,000 unless set, the thinking included,
  and never above the model's own limit). The context window is the model's
  own, as Anthropic reports it.
- **Refusals** — when Claude's safety checks decline a request, Anthropic
  retries it on the model it recommends for that case, in the same reply, at
  that model's rates. On by default; **Retry declined requests on another
  model** on the card turns it off. When every model declines, the reply ends
  with a note saying so.
- **Rate limits** — when Anthropic asks for a wait of up to a minute, a note
  beside the reply says so and Loach tries again after it, twice at most;
  **Stop** ends the wait. For a longer one the reply ends and says how long
  to wait.
- **Prompt caching** is on for every request, so a long conversation's
  earlier turns are read from Anthropic's cache.
- A new chat on Anthropic starts on **Claude Opus 5.5** while it's listed.
- Anthropic has no embedding models, so it isn't offered for the Library.

### 1.5 Model picker

Every chat shows a model dropdown in its header that lists the catalogs of
every connection switched on, one group per connection (each group lists
every model its server offers, except embedding models, which can't chat —
the menu scrolls, and typing a model's first letters jumps to it), with a
tick on the chat's own. Switching a chat's model:

- Persists onto the session row so reloads remember it.
- Updates the global "most recent (provider, model)" pair used by **Default
  model → Use most recent** for new chats.
- Unloads the previous local model from memory and warms the new model's
  parameter cache for the parameters sidebar.

---

## 2. Chats

The primary surface. A "chat" is a session, a model selection, and a
transcript of messages.

### 2.1 The transcript

- **Streaming tokens** — assistant replies render token-by-token, batched on
  `requestAnimationFrame` so the UI stays smooth even on fast local models.
  A reply is saved as it streams (every couple of seconds, and at each tool
  call), so one cut short by Loach closing, reloading or crashing keeps what
  had arrived and the tools it ran, ending in *Reply interrupted*. A reply
  cut off at the **Max Tokens** limit or by a full context window, or
  paused at the limit of tool rounds (§9), ends in a line saying so. None
  of those lines, nor an error line, is sent back to the model.
- **Thinking traces** — for reasoning-capable models the chain-of-thought
  stream is rendered into a separate collapsible block above the answer.
- **Tool-call blocks** — when the model calls a tool (a built-in utility
  or an MCP tool), the calls collapse into a single header above the
  answer — **Called <tool> tool** for one call, **Called N tools** for
  more — styled like the Thinking block. Expand it to
  see each call's name, arguments, and result (or error, *Denied*, or
  *No answer*). Beside the name is what the call was about: its search,
  link, file or script, when its arguments give one.
  A call still open when the reply ends — you pressed Stop, it failed, or
  Loach closed — is marked *Interrupted*, saying whether it can have run: one stopped
  while running may still have finished (a workspace write that was under
  way completes on disk regardless).
  A call that needs your approval — an MCP tool (§9.2), a workspace change
  (§9.4), a script (§9.5, §9.6) or a web page whose link hasn't come up in
  the chat — shows an **approval card** below what the model has said so far, with **Allow
  once**, **Deny**, and a standing yes: **Always allow <tool>** for an MCP
  tool, **Allow <tool> for this chat** for a workspace tool, none for a
  script or a web page. The reply waits until you answer.
- **Metrics chip** — every finished assistant turn shows the completion
  token count, wall-clock time, and tokens/sec. Ollama reports the count
  itself; OpenAI-compatible endpoints do so only when they send a `usage`
  block, otherwise Loach counts streamed chunks. The rate falls back to
  wall-clock timing when the backend reports none.
- **Markdown + code highlighting** — `react-markdown` + `rehype-highlight`
  with GitHub-flavored markdown extensions. Tables, lists, footnotes, and
  language-aware syntax highlighting work out of the box.
- **LaTeX math** — formulas typeset with KaTeX, no opt-in required.
  `$$…$$`, `$…$`, `\(…\)`, `\[…\]` and ``` ```math ``` fences all render,
  and a `$$…$$` alone on its own line is promoted to a centred display
  block. TeX that doesn't parse degrades to showing its own source (parse
  error on hover) rather than flashing an error, which keeps half-typed
  formulas quiet mid-stream. Applies to assistant replies in the transcript
  and Private Chat; other markdown, like release notes, never typesets
  math.
- **Currency-safe `$…$`** — `$` doubles as a currency sign, so a
  single-dollar span only typesets when it reads as math: the content must
  hug both delimiters, stay on one line, not follow a word character, and
  not be chased by a digit. "it costs $5 and $10", "between $5-$10" and
  "US$5" all stay prose, while `$x^2$` — the delimiter most models actually
  emit for inline math — renders with no settings hunt. `\$` always means a
  literal dollar sign.
- **Lazy engine** — KaTeX is a ~270 KB JS chunk plus a ~24 KB stylesheet and
  60 font files, all bundled into the installer like the rest of `dist/`.
  **Nothing is fetched over the network** — the window CSP
  (`default-src 'self'`) would block it if anything tried. What's deferred is
  only *when it's read from disk and parsed*: a dynamic `import()` fires the
  first time a message in that session actually looks like it contains math,
  so a launch that never renders a formula never pays for one. It reloads on
  the next launch — the deferral is per session, not a one-time install step.
- **Unicode symbol fallback** — always on, whether or not a message
  contains math: loose single-token TeX in prose (`\rightarrow`, `\alpha`,
  `\sum`) is rewritten to the equivalent Unicode character. It runs over the parsed
  tree, so code blocks, inline code, and anything inside math delimiters are
  left byte-for-byte intact.
- **Long-prompt clamp** — user bubbles that paste in dozens of lines clamp
  to ten lines with a **Show more** toggle so the answer stays visible.
- **Long chats** — only the last 50 messages are drawn at first; **Show
  earlier messages (N)** at the top brings back the rest.
- **Right-click menu** — right-click any bubble for a contextual menu with
  **Copy** (the current selection inside that bubble, or the full message
  when nothing is selected) and **Select all** (highlights just the body
  text — metrics and toggles stay outside the selection).
- **Per-message action menu** — a `…` button below each bubble exposes the
  deliberate full-message actions: **Copy message**, **Save to Library**
  (§4), **Open in Writer** (§23.4) and **Save as Snippet** (§5) on every
  bubble, and **Regenerate** on the *last*
  assistant message (re-sends the preceding user turn and streams a fresh
  answer in place of the previous reply. That one is deleted once the new
  one has written something or used a tool; a regenerate that fails, or that
  you stop, before then brings it back). **Share** (§2.12) is on every
  bubble; **Pin this response** (§2.11) and **Fork from here** (§2.6) on
  assistant replies, and **Save attachment to
  Library** (**attachments** for several) on user prompts that carry
  readable files — text, PDF, Word, images. A prompt with no text, only
  such attachments, gets just that last item and **Edit and resubmit**.
- **Edit and resubmit** — in the `…` menu of any prompt you sent: opens it
  for editing in its bubble (Enter sends, Shift+Enter adds a line, Esc
  cancels). The edited prompt goes out with the same attachments, in place
  of the old one and everything after it; Loach asks first when that's more
  than the prompt's own reply. To keep the old version, **Fork from here**
  first. Not while the chat is replying, and not on imported or compacted
  messages.
- **Read aloud** — in an assistant reply's `…` menu: reads the reply with
  your system's voices, skipping code blocks and display math, and turns
  into **Stop reading** while it plays (the `…` button shows a speaker).
  One reply at a time; switching chats or locking stops it. Not while that
  reply is still streaming, and absent where the system has no speech
  engine (some Linux builds).

### 2.2 Composer

The input box at the bottom of every chat.

- **Multiline input** with Enter to send and Shift+Enter for newline.
- **Toolbar** — under the text, with no rule between them: **+**, the agent
  picker and **Think** on the left; voice dictation and send on the right.
- **Slash commands** — type `/` at the start of the composer to open the
  command palette and run chat actions, switch model, fetch a URL, and
  more without leaving the keyboard (see §2.9).
- **`+` menu** — **Attach files** opens the file dialog (drag and drop also
  works anywhere in the window); **Work in directory** gives the chat a
  workspace folder, and reads **Change directory** once it has one (§9.4);
  **Add from Library** links saved texts, files, links and datasets to the
  chat — or type `#` in the message box (§4.3).
- **Think** — click to turn the chat's Thinking (§8.1) on or off: bold
  while it's on, plain while it's off, in step with the Parameters panel's
  switch. Greyed out, with the reason in its tooltip, for a model that
  can't think and on a Space's page before its chat exists; not shown in
  an Anthropic chat.
- **Greeting** — above the message box of an empty chat: one of three lines
  at random per visit. With **Settings → General → Your name** set, the first
  new chat after Loach starts says "Good morning", "Good afternoon" (from
  12:00) or "Good evening" (from 18:00 to 5:00) and the name instead, by the
  computer's clock. On Aurora it is cream in dark and a deep brown in light;
  on Solid it is plain text.
- **Suggestion chips** — on the welcome hero screen of an empty chat, four
  pills seed the composer with a starter prompt. Like the greeting above
  them, each visit picks one of five sets at random; every set mixes
  learning, writing, code and thinking ("Explain a concept", "Draft an
  email", "Debug an error", "Weigh pros and cons", …). **Customize** under
  them pins snippets to slots or switches the pills off (§5.2). A chat with
  an agent that has starter
  prompts shows those instead, without **Customize**.
- **Agent picker** — the toolbar's agent button picks the agent the chat
  runs as (§7.1), or the one a new chat starts as on the welcome screen and
  a Space's page. It names the agent, in bold, while one is picked, and
  **No agent** in its list clears it. Typing `@` in the message box offers
  the same list: arrow to one and press Enter or Tab, and the `@name` is
  taken out of the message.
- **Chip row** — the active tone, the skills loaded in the chat (§9.5)
  and its linked Library sources (§4.3) show as chips above the input,
  sharing the row with the attachment chips. These stick across sends;
  file chips are neutral and leave on send, with a divider between the two
  groups. Click a chip's ✕ to clear it (swap the tone from the parameters
  panel). Clearing a tone clears
  it for *this* chat only — it's
  written as a per-chat override rather than an unset, which would fall
  straight back through to the **Settings → Chats** default and put the
  chip right back.
- **Send / Stop morph** — while a reply is streaming for the active chat,
  the send button becomes a stop button. Cancelling persists whatever has
  been streamed so far.
- **Drafts per chat** — unsent text and attached files stay with the chat
  (or the Space page) they were written in, so switching chats never
  carries them along. Drafts are kept in memory only; quitting Loach drops
  them.
- **Paste files** — `Ctrl/Cmd+V` with a file or screenshot on the
  clipboard attaches it like a drop. When the clipboard holds text as well
  as a picture of it (cells copied from Excel, a paragraph from Word), the
  text is pasted instead.
- **Voice dictation** — the microphone button next to Send turns speech
  into text in the message box, using the system's speech recognition.
  It's shown only where the web view offers one (most Linux builds
  don't). On Windows it connects directly, never through a proxy. Opening
  Private Chat (§2.8) stops it.
- **Right-click menu** — right-click the message box for **Cut**,
  **Copy**, **Paste** and **Select All**.

### 2.3 Attachments

Drop any file up to **20 MB** into the composer. Loach handles three flavours:

- **Images** (PNG, JPEG, WEBP, GIF) — sent as base64 to vision-capable
  models alongside the text turn, scaled down first: by default to 1024 px
  on the longest side, since a full-size photo costs thousands of image
  tokens and many local models read it worse, not better. Smaller images
  go as they are; a scaled JPEG stays JPEG, anything else becomes PNG. The
  original stays in your chat. Choose **Scale down** (a longest side in
  px, or a percentage) or **Original** in **Settings → Chats → Image
  scaling**; a Space (its **Settings** tab) and a chat (the parameters
  panel's **Images** section) can set their own, and **Settings → Library
  → Images** covers Library images. The most specific setting wins — chat,
  then Space, then (for Library images) Library, then the app — and
  **Default** follows the next one up.
- **Text and code** (one of ~70 recognised extensions or file names such
  as `Dockerfile`, anything with a `text/*` MIME, and any other file whose
  opening 8 KB reads as text) — read verbatim and inlined into the prompt
  as a fenced
  code block. UTF-16 files and legacy Windows code pages (Windows-1250 /
  -1252, picked by the UI language) are decoded, not just UTF-8.
- **Documents** — **PDF** (text-extracted via `pdfjs-dist`, line by line) and **DOCX**
  (extracted via `mammoth`).

While a file is being read its chip says **Reading**, and the message can't
be sent until that's done; ✕ goes on without the file. Switching chats
meanwhile is fine: the file joins the draft it was added to.

Each text or document attachment is capped at **200,000 chars** (a cut PDF
also tells the model how many pages it got). The file chip flags
truncation; the model is also told inline.

Total inlined content per message is capped at **500,000 characters** across
attachments + URL fetches + the prompt itself. Attachments are inlined
first and fetched pages fill what's left. An attachment that only partly
fits is clipped with a note to the model (the chip shows no *truncated* flag
for this), and anything with no room left is listed by name in a trailing
footer so the model knows it exists.

Files Loach can't decode (legacy `.doc`, archives, binaries) are kept as
base64 in the transcript and announced to the model by name so it can ask
for a readable version.

Clicking an attachment chip opens a per-type preview without leaving the
chat:

- **Images** → lightbox with a **Save** button (clicking the dim backdrop
  closes it, matching standard lightbox behaviour).
- **PDFs** with original bytes retained → multi-page rendered preview
  (lazy per-page rasterisation via `pdfjs-dist`) with **Save**.
- **Text and code** → opens in the **Code canvas** (§11) with language
  highlighting and export (in Private Chat, the file-info card below).
- **DOCX, binaries, and older PDFs without raw bytes** → a file-info card
  with **Save**, so the user can still pull the attachment back out even
  when Loach can't render it inline.

### 2.4 Concurrency model

Loach runs **exactly one generation at a time across all chats** with a global
FIFO queue:

- Sending in a busy chat refuses the second submit (one in-flight per chat).
- Sending in another chat while one is running parks the request; the
  sidebar row shows a spinner while it waits.
- A waiting chat shows a **Waiting for other chats to finish…** banner in
  its transcript with **Respond now** to jump the queue and cancel the
  current runner (and **Cancel** to withdraw the request).
- A reply waiting on a tool approval card (§9.2, §9.4–9.6) keeps its turn,
  so other chats queue behind it until you answer the card. A waiting
  chat's banner then names the chat that needs you, with **Go to it**; or
  use **Respond now**, which cancels the waiting reply.
- A cancelled stream keeps whatever streamed before you stopped it; an
  errored one also gets a visible ⚠ error line, so a failed reply is never
  silently empty.

### 2.5 Chat list (sidebar)

- **Grouped by recency** — Pinned, Today, Yesterday, This week, Older
  chats. Sending a message moves its chat to the top.
- **Per-row indicator** — spinner while generating, accent dot for unread
  replies that finished (or failed) while you were in another chat. A
  folder shows the dot too, beside its count, while a chat inside has one.
- **Per-row menu** — **Pin this chat** / **Unpin**, **Label**, **Move to
  Space** (every Space, plus **Remove from Space** when the chat is in
  one), **Move to folder** (every folder, **New folder…**, plus **Remove
  from folder** when the chat is filed), **Rename**, **Move to archive**,
  **Delete**. A moved chat uses its new Space's instructions, sources and
  memory from its next message.
- **Right-click** anywhere on the row opens the same menu.
- **Spaces icon** marks chats that belong to a Space (not shown on pinned
  or forked chats, whose own icon takes the slot).
- **Colour labels** — tag a chat Red, Amber, Green, Blue, Purple or Pink
  from the **Label** submenu of any chat menu (sidebar row, chat header,
  or Space view). The colour renders as a dot at the start of the row in
  the sidebar and in the Space view. **No label** clears it.
- **Folders** — drag one chat row onto another to group them. Loach asks
  for a folder name and files both chats into a **Folders** section that
  sits between Pinned and the date groups (if the target already sits in a
  folder, the dragged chat joins that folder). Folders are flat — they never
  nest. A new folder opens expanded, and Loach remembers which folders you
  left open between launches.
  - Drop a chat on a folder to file it; drop it on a date caption (Today,
    Yesterday, …) to take it back out. The row menu's **Move to folder**
    submenu does the same without dragging: pick a folder, start one with
    **New folder…**, or **Remove from folder**.
  - A filed chat leaves the date groups, but a pinned one still appears
    under Pinned as well.
  - The folder's own menu offers **Rename** and **Delete folder**.
    Deleting never deletes chats — they move back to the main list.
- **Routines** — the chats of routines (§22) have a section of their own
  under Folders, with a folder for each routine. A routine's folder is listed
  while there are chats in it, and works like any other. Deleting the routine
  moves its folder to Folders, or removes it if it's empty.
- **Empty chats don't pile up** — starting a new chat removes the empty ones
  left behind, and so does starting Loach (it keeps the latest). One you set
  up stays: with a name, a pin, a label, a folder, a workspace folder,
  instructions, parameters, Library sources or skills of its own. So a chat
  emptied with `/clear` stays too, until you delete it.
- **After a crash** — if Loach went down while opening a chat, the next start
  leaves that chat closed and says so. Pick it in the sidebar to try again.
- **Archived** — a quiet footer row with a count appears whenever archived
  chats exist and opens **Settings → Archive** (§2.7).

Below 1080 px the sidebar gets out of the way on its own: opening a right
panel (code canvas or parameters) folds it to its icon rail so the
transcript keeps a usable width, and restores it when the right slot empties
again. A manual toggle always wins — flipping the sidebar yourself cancels the
pending restore.

### 2.6 Header actions (per chat)

- **Search in chat**, **Pin this chat** / **Unpin**, **Label**, **Move to
  Space** (§2.5), **Rename**, **Move to archive** / **Restore from
  archive**, **Delete**.
- **Space breadcrumb** — a chat in a Space shows the Space's name before
  its title; click it to open the Space.
- **Fork this chat** — clone the conversation into a new chat (same model,
  agent, Space, sidebar folder, workspace folder, Library sources and source
  mode,
  loaded skills, instructions, parameters and image scaling) so
  you can branch a tangent without disturbing the original.
  The fork carries a **"Forked from …"** badge in its header that jumps
  back to the source; the badge disappears if the source is deleted. Also
  available as **Fork from here** in an assistant reply's `…` menu (forks
  up to and including that reply) and via the `/fork` command. Forking is
  unavailable while a reply is still streaming in that chat; wait for it to
  finish. A fork cut before the last turn a
  compaction (§2.10) summarised leaves the summary behind and sends the
  turns it copied in full.
- **Export context** — opens a dialog with the transcript rendered as
  Markdown and a **Copy** button. A **Compact context** toggle in the
  dialog shows a summary written by the chat's model instead of the
  verbatim transcript (it needs at least six messages; your chat isn't
  changed). The verbatim Markdown is assembled in Rust and
  the compact one in the renderer; nothing is written to disk — paste it
  wherever you need it. Also reachable as `/export`.
- **Import context** — paste exported JSON/Markdown or any plain text;
  it's parsed into messages and appended to the current chat. Markdown
  counts as a chat when it has a `## You` or `## Assistant` line. A **Hide
  from transcript** toggle folds the imported messages into a single
  collapsed card instead of showing them inline — either way they're
  still sent to the model. The card's trash button (**Remove imported
  context**) deletes the whole batch. Unavailable while a reply streams.
- **Search in chat** — Cmd/Ctrl+F-style find within the chat.

### 2.7 Archive

Chats can be archived (kept around but out of the main list). The Archive
lives in **Settings → Archive** and lets you:

- Open an archived chat. It stays interactive; the header shows an
  **Archived** pill so you know where you are.
- **Unarchive** to bring it back into the main list.
- **Delete permanently** from the archive.
- **Remove all** to permanently delete every archived chat in one step,
  behind a confirmation because it's irreversible.
- **Archive all** to park every live chat before starting fresh.

Archiving a chat also unpins it, stops a reply it's still generating, and
closes it if it was open; **Undo** brings the chat back, but not its pin.

Archiving a chat raises a toast naming it with an inline **Undo**, held for
7 seconds (and longer while hovered), and the sidebar keeps a quiet
**Archived** row with a count whenever archived chats exist — so a mis-click
never reads as a delete. Unarchiving gets no toast: its result is visible in
the list.

### 2.8 Private Chat

A **dark-only, ephemeral chat surface** for conversations that should leave
no trace. Open it from the ghost icon in the title bar (it does nothing
while a dialog such as Settings is open).

- **Nothing is persisted.** No session row, no message row, no metrics, no
  attachment store. The transcript lives entirely in memory and is wiped
  the moment the overlay closes (along with the picked model, persona,
  tone, per-chat instructions, and parameters panel state). Locking Loach
  (§13) ends the session the same way.
- **Models on this computer only** — the built-in engine's (§1.1) and
  Ollama's. Cloud and OpenAI-compatible providers aren't shown in the model
  picker — their data path crosses too many intermediaries to honour the
  "leaves no trace" promise. Ollama's cloud models (`…:cloud` tags) are left
  out too, since Ollama runs them on ollama.com, and so are embedding
  models. When the Ollama base URL points at another
  machine, the overlay says so: messages to Ollama go to the server at that
  address.
- **No tools.** Servers configured in **Settings → MCP** are not exposed
  to the model inside Private Chat, so a tool call can't side-channel the
  conversation out to a third party — and neither are the built-in tools
  (§9.3): the overlay has nowhere to show a call, its result or a PDF one
  makes. A Private Chat never gets a workspace folder (§9.4) either.
- **No canvas and no Writer.** Code blocks keep **Copy** and **Export**, but
  can't open the code canvas (§11): it belongs to the regular window and
  would stay on screen after the overlay closes. Nor can they, or a reply,
  open in Writer (§23), which would save them.
- **No backdrop / Esc close.** The overlay can only be dismissed by the
  explicit `X` in its header. The wipe is destructive; we don't want a
  stray click to throw away the conversation.
- **Regular chat is paused.** Opening Private Chat cancels any in-flight
  regular generation; the regular chat surface is non-interactive
  underneath until the overlay closes.
- **Same shaping layers as regular chats** — persona, tone (falling back to
  the default tone from **Settings → Chats** when not overridden), and a
  free-form per-chat instructions textarea, layered persona → instructions
  → tone. No **Custom instructions** from **Settings → Chats**, no Space
  context or Library sources, no `{{USER_NAME}}` substitution, no temporal
  preamble — those layers belong to persistent chats.
- **Parameters panel** — the Simple view of the regular panel (context
  length, model defaults, Thinking toggle) without its **Images**
  section; there is no Advanced view here. Closes and wipes
  along with the rest of the overlay.

### 2.9 Slash commands

Type `/` as the first character in the composer to open the **command
palette** — a floating list that filters as you type. Arrow keys move the
selection, **Tab** completes the highlighted command, and **Enter** runs a
fully-typed command (or completes a partial one). **Esc** dismisses the
palette. Anything that isn't a recognised command is sent as an ordinary
message, so a prompt that happens to start with `/` is never swallowed —
and text that goes on with a space or a second slash (`// note`,
`/ aside`) doesn't open the palette at all. A command that takes no
argument refuses one (`/regenerate but shorter` errors rather than
dropping "but shorter"), and a command that fails leaves its text in the
composer to fix and run again.

Commands are grouped the way `/help` lists them:

- **Chat** — `/new`, `/clear`, `/rename <title>`, `/pin`,
  `/label <color|clear>`, `/folder <name|none>` (an existing folder by its
  exact name, else a new one), `/archive`, `/delete`, `/fork`,
  `/regenerate`, `/stop` (the reply running or queued in this chat, or a
  send still being prepared), `/copy [N]` (copy the last or Nth-latest
  assistant reply), `/find [text]` (open the in-chat finder), `/export`,
  `/import`, `/stats`, `/compact`, `/private`.
- **Model & agent** — `/model [name]`, `/agent [name|none]`,
  `/delegate <agent> <task>` (hand the task to one of your sub-agents,
  §9), `/tone [name]` (matched by full or partial name; several matches are
  listed so you can retype a more specific name — `/agent` also takes a
  built-in agent's old persona id, such as `code-reviewer`). Bare `/model`
  opens the model picker; bare
  `/agent` and `/tone` say which one is in effect. Where Ollama and the
  OpenAI-compatible endpoint serve the same model id, `/model ollama/<id>`
  or `/model openai/<id>` picks one. `/set <param> <value>` sets a
  generation parameter (§8) within the panel's own ranges, `/set reset`
  drops the chat's overrides, and `/unload` unloads the chat's model from
  memory (the built-in engine's or Ollama's).
- **Listings** — `/list models | agents | spaces | snippets | mcp |
  providers | memories`.
- **Prompts** — `/instructions [text|clear]` (set or clear the per-chat
  system prompt; on its own it shows the current one), `/snippet <name>`
  (expand a saved snippet into the composer, and switch the chat to the
  model it pins, if any; on a Space's page that starts a chat there).
- **Memory & Spaces** — `/remember <fact>`, `/forget <id|query>`,
  `/space <name>` (opens that Space's page, wherever it's typed). On a
  Space's page, or in a chat that belongs to a Space, the memory commands
  act on that Space's memory; anywhere else they act on the global list.
  `/remember` needs that memory turned on — the Space's memory toggle, or
  Global memories.
- **Routines** — `/routine` opens the page (§22); `/routine new`,
  `/routine run <name>`, `/routine pause` and `/routine resume`.
- **Tools & web** — `/tools` (list tools from enabled MCP servers),
  `/web-fetch on|off`, `/fetch <url>`, `/skill [name]` (list skills, or
  load one into the chat — §9.5), `/thinking on|off`.
- **App** — `/settings [tab]` (general, chats, providers, local-models,
  tools, mcp, library, archive, data, security, about),
  `/theme light|dark|system`, `/lock` (needs an app lock — §13), `/help`.

Above those sits a **Recent** group: the four commands you last ran, hoisted
out of their normal groups. The list is persisted (six names, in the settings
table) rather than session-scoped, so it's useful on the first `/` after a
restart instead of only once you've already run the command that launch.

`/clear` and `/delete` are destructive and route through a confirmation
dialog before they run. `/clear` also drops the chat's compaction summary
(§2.10) — your own instructions stay — and is refused while the chat is
being compacted.

### 2.10 Context usage and compaction

A slim **context usage bar** sits just below the message box once a chat
has messages. It shows how much of the model's context window the chat is
using — `used / total` tokens and a percentage — with a popover that breaks
the estimate down into the system prompt (a Space's instructions
included), tools (the definitions of every tool the chat offers, which go
out with each request — with many switched on they can take most of an 8K
window), project instructions (`LOACHFILE.md`, `CLAUDE.md` or
`AGENTS.md`), loaded skills (§9.5), memories, sources (what
the next message will send of them, in full or as excerpts — §4.4) and
messages (attachments called out), plus what's left of the window. It's an
estimate, at about four characters per token, or about one character per
token for Chinese, Japanese and Korean text; tool definitions, being JSON,
count at a little under four. MCP tools count once they have been listed —
which Loach does as you start typing a message, or when one is sent; the
bar itself never starts a server.
On a chat with a model on this computer (the built-in engine's or Ollama's)
the popover's **Expand context window** button doubles this chat's context
length, up to the most the model takes, and isn't offered once the chat is
there. An OpenAI-compatible server ignores that setting, so there the bar
measures against the 32k Loach assumes (§1.3), or the context length the
chat sets; an Anthropic chat measures against the model's own window; and
the button isn't offered for either.

When a chat grows long, **Compact context** (the button in the bar's
popover, or the `/compact` command) summarises the older turns with the chat's own
model and tucks the summary into the system prompt. The summary doesn't
count as the chat's own instructions: it rides along with whichever ones
apply — the Space's, the chat's, or your Custom instructions (§16). The original messages
aren't deleted — they stay in the transcript for scrollback, marked with an
**Earlier messages compacted** divider (click it to read the summary), but
are dropped from what the model sees on the next
turn so the freed context goes to new conversation. The summary has room for
at least 4,096 tokens whatever the chat's Max Tokens; one that is cut off all
the same is dropped, with a message, and nothing changes. The popover button is
only enabled once a chat is large enough to benefit (at least six messages
and a quarter of the window in use); `/compact` checks only the
six-message minimum.

### 2.11 Pinned responses

Any assistant reply can be pinned from its `…` menu (**Pin this response**),
except one folded into a hidden import card (§2.6).
A pin is a bookmark, not an edit — the message still reaches the model
exactly like every other turn.

- A **Pinned** bar appears under the chat header listing each pin as a
  one-line chip. Clicking a chip scrolls that response back into view and
  flashes it.
- Chip text is the response with its markdown stripped, so a code-only
  answer previews as its first line of code. Hovering shows more of it,
  which is usually enough to tell two similar pins apart.
- The pinned reply carries a small **Pinned** badge under its bubble.
- **Unpin this response** lives in the same `…` menu; the bar disappears
  with the last pin.
- Pins are stored with the chat, so they survive restarts and travel in
  Data backups (§14).

### 2.12 Sharing a message

**Share** in any message's `…` menu opens a dialog with two modes.

- **As text** — the message as written. **Copy** puts it on the clipboard,
  or hand it to **Facebook**, **X**, **Reddit** or **LinkedIn**: Loach
  opens that network's composer in your browser with the text pre-filled,
  trimmed to the length each one accepts. Facebook's share link needs a
  URL, so it carries Loach's GitHub page with your text in a separate
  quote field. When a post has to be trimmed, the full text goes on the
  clipboard first and a toast says so.
- **As image** — the same message drawn as a chat-bubble PNG that follows
  your current light/dark theme, captioned **Prompt** or **AI Response**
  and footed with "Shared from Loach". Markdown shows as written, and a
  long message is cut off after about 48 lines. **Copy** puts the image on
  the clipboard; **Save** writes the PNG through the native save dialog.
  The networks' share links carry text only, so image mode swaps them for
  Save.

Loach uploads nothing itself — sharing either hands text to your browser
or leaves an image on your clipboard or in a file you save.

---

## 3. Spaces

A **Space** is a long-lived workspace that bundles instructions, reference
sources, and a memory store. Every chat created inside a Space inherits that
context.

### 3.1 What a Space holds

- **Instructions** — a system prompt that *overrides* any global or per-chat
  prompt when set (the Space is the user explicitly opting into space-level
  guidance).
- **Reference sources** — on the **Sources** tab: files uploaded to the
  Space (text files, PDFs, DOCX documents and images; **20 MB** per file,
  **200 MB** total per Space) and Library items or datasets linked to it
  (§4). Every chat in the Space gets them, as full text or as the most
  relevant excerpts — the tab shows how much of the context window they
  take, and the Space's mode is set on its **Settings** tab (§4.4); images
  ride along with the user turn, scaled as the Space sets (§2.3). A switch on
  each source keeps it in the Space without using it. Uploads in formats
  Loach can't read (spreadsheets, archives, legacy `.doc`) are kept but
  marked **unreadable** and never sent.
- **Memory** — auto-extracted one-line facts about the user (see §3.3).
- **Default provider and model** — pinned per-Space so a "code review"
  Space can always start in a different model than a "writing" Space.

### 3.2 Lifecycle

- Create from the **Spaces** library (**New Space**).
- Edit name and description from the Space's `⋯` menu → **Edit details**;
  instructions live on their own tab, and the default model, default agent
  (§7.1), memory auto-save, source mode and image scaling (§2.3) together
  on the **Settings** tab.
- Open a Space to see its detail view — **Chats**, **Instructions**,
  **Sources**, **Memory** and **Settings**, each on its own tab. Each chat row
  in the Chats tab exposes the main sidebar's `…` action menu, without
  **Move to folder** (Pin this chat / Unpin, Label, Move to Space, Rename,
  Move to archive, Delete).
- **Delete Space** (same `⋯` menu) removes its instructions, uploaded
  sources and memories; Library items linked to it stay in the Library. Its
  chats stay, but leave the Space.

### 3.3 Space Memory

Per-Space auto-memory, on by default for a new Space. After every
assistant reply in a Space, Loach
fires a one-shot LLM call (against the same provider/model the user is
chatting with) and asks it to extract durable, single-sentence facts about
the user. The existing memories are shown to the extractor numbered, so it
can also **update** one that changed (a reversed preference, a move) or
**remove** one that no longer holds, instead of piling up contradictions.
New facts are deduped locally too (token overlap that also checks word
order, so "prefers A over B" is not mistaken for "prefers B over A").
The extractor is told that what you ask for in a chat is a task, not a
fact about you, and a "fact" that just reports a request ("User requested
a Python file…", "Is asking how to…") is dropped locally as well. It reads
what you typed, not the files you attached or the pages Loach fetched for
the turn — text you didn't write isn't a fact about you, and it's where an
injected "remember that I…" would hide. It never saves a secret: it's told
not to, and a "fact" that looks like a password, PIN, API key or token is
dropped locally. Facts you added yourself (in the
Memory tab or with `/remember`) are shown to it as read-only: it can't
rewrite or remove them, only avoid repeating them.

- **Toast for every change** — "Saved to memory" / "Updated memory" /
  "Removed memory" pills with the fact and an **Undo** button.
- **Memory tab** — review, edit, or delete any row, add facts manually,
  search, see when each was saved and jump to the chat it came from, or
  clear the whole list with **Clear all** — while a search is typed it
  reads **Clear N shown** and removes only the facts the search shows.
  Facts too old to fit the prompt (below) are marked *not sent*.
- **Per-Space toggle** — on the Space's **Settings** tab (the Memory tab
  shows whether it's on); turn extraction off without wiping existing rows.
  Existing memories continue to ride along in every chat; automatic
  extraction, the Memory tab's **Add** and `/remember` stop.
- **Coverage** — a reply that finishes while more messages are queued, or
  an extraction aborted by the next send, is parked and read by the next
  extraction run (up to three turns per chat), which starts when a reply
  in any chat ends with nothing else waiting for the model. Parked turns
  survive a restart; one whose chat was deleted, or whose memory was
  switched off, is dropped.
- **Caps** — the newest memories go into both the chat prompt and the
  extractor prompt, up to 60 of them and about 6,000 characters (roughly
  1,500 tokens) per list, so every fact the model sees is also shown to the
  extractor. A fact the extractor saves or rewrites is rejected if
  longer than 280 chars; facts you add or edit yourself aren't capped. One
  run saves at most five new facts and removes or rewrites at most three
  existing ones, and the removals' and rewrites' toasts are shown last, so
  their **Undo** stays on screen. **Undo** on a removal puts the fact back
  where it was, with its original date.

Memories are silently injected into the system prompt of every chat inside
the Space as a `--- Space memory ---` bulleted list. A fact saved while a
chat is open goes with your latest message there instead, so a local model
doesn't have to read the whole chat again. Cancel / error turns never
trigger extraction, since the assistant text is incomplete.

### 3.4 Global Memory

Settings → Chats → **Global memories** (off by default) extends the
same mechanism to chats outside any Space: after each reply the extractor
runs against the global list, and a `--- Global memory ---` block is
injected into every chat, inside or outside a Space (the prompt tells the
model that Space facts win on conflict). Space chats keep writing to their
own Space memory; the global facts are shown to their extractor as
read-only context so they aren't duplicated. **Manage global memories**
opens the same editor as a Space's Memory tab. Turning the setting off
stops both extraction and injection. Global facts go with every chat
whichever provider it uses, so one learned talking to a local model also
reaches a cloud one.
Private Chat never reads or writes memory of either kind.

---

## 4. Library

The **Library** (sidebar) keeps the texts, files and links you give your
models in one place — saved once, used in any chat or Space. Sources are
linked, not copied: edit an item in the Library and every chat and Space
using it sees the new version on its next message.

### 4.1 What it holds

The page has a tab for each kind, and the button in the header adds to
whichever tab is open. The page itself lists everything; to search the
Library, use the search palette (**Cmd/Ctrl+K**, §10), where `in:library`
narrows the results to Library items and datasets.

- **Texts** — written or pasted in the app (**New text**; Markdown works),
  editable at any time.
- **Files** — **Upload files**, or drop them anywhere on the page: text and
  code files, PDFs and Word documents (their text is extracted, as for
  attachments — §2.3) and images. **20 MB** per file; formats Loach can't
  read (spreadsheets, archives, legacy `.doc`) are turned away with a note.
- **Links** — **Add link** fetches a web page once and keeps its text as a
  dated snapshot. **Refresh** fetches it again; **Open in browser** opens
  the original. The fetch follows the web-fetch rules (§9.1): http and https
  only, no `localhost` or private-network addresses, and text pages only — a
  link to a PDF has to be downloaded and uploaded under Files. Adding a link
  that's already in the Library refreshes the copy you have.
- **Datasets** — named groups of texts, files and links, like "Thesis
  research", so a whole set attaches in one click. Each dataset has its own
  page (with a breadcrumb back to the Library) for adding, uploading straight
  into it, and removing items. Items stay in the Library — a dataset only
  groups them, and an item can sit in several.

A text body keeps up to **200,000 characters**; anything longer is cut,
marked **Truncated**, and ends with a note telling the model it's
incomplete. Uploading a file whose content is already in the Library asks
before storing it twice.

### 4.2 Managing items

- Click an item to **preview** it: the full text (or image), when it was
  added or fetched, and the datasets it's in. The title is renamed in place
  (Enter saves, Esc cancels).
- Each item's `⋯` menu has **Preview**, **Edit** and **Open in Writer**
  (texts; Writer gets a copy, §23.4), **Refresh** and **Open in browser**
  (links), **New chat**, **New chat in Space**, **Add to
  dataset**, **Add to Space** and **Delete**.
- Tick several items — across tabs, or a whole tab with **Select all** — to
  act on them together: **Add to dataset** (a new or an existing one), **Add
  to Space**, **New chat** (its ▾ starts it in a Space), **Delete**.
  Datasets can be ticked too, but not added to another dataset.
- **Delete** asks first and names the datasets, Spaces, agents and chats that
  use the item, directly or through a dataset; it's removed from all of them.
  Deleting a dataset keeps its items.
- **Save to Library** from elsewhere: a message's `…` menu saves it as a
  text, whether it's yours, a reply or an Arena reply (§24), and yours also
  saves its attachments; a file uploaded to
  a Space can be saved from its `⋯` menu on the Space's **Sources** tab, and
  a Writer document from its own (§23.4).
  Saving something that's already there just says where it is.

### 4.3 Using sources in a chat

- In the composer, **`+` → Add from Library** opens a picker of datasets and
  items, or type `#` and a few letters to pick one inline (`Tab`, or the
  arrow keys and `Enter`, attaches it; `Esc` dismisses the list). Picked on
  the welcome screen, sources attach to the chat once it's created.
- **New chat** — on a text or dataset card, a dataset page or a selection —
  starts a new chat with them already attached.
- Attached sources show as chips above the message box, with ✕ to remove
  one. A chat in a Space also gets the Space's sources (§3.1), shown
  alongside but managed on the Space's **Sources** tab, and a chat with an
  agent the agent's (§7.1), managed in its editor.
- Forking a chat (§2.6) keeps its sources. Private Chat (§2.8) has none.

### 4.4 How sources reach the model

The **Sources** chip next to the message box sets how this chat uses them
(the same choice sits on a Space's **Settings** tab, and a chat in a Space
follows it until you pick something else):

- **Auto** (default) — the full text while all the sources fit in half the
  context window, the most relevant excerpts once they don't.
- **Full text** — always the whole text. If it can't fit (sources may take
  up to about 80% of the window) it's cut short, and the reply's sources
  chip says so.
- **Excerpts** — always search: for each message, the passages most
  relevant to it (and to your previous question, so a short follow-up still
  finds its subject; a very long message is searched for by its start and
  its end) are added to that message, up to about a quarter of the
  window (at most about 12,000 tokens). They're picked again for every
  message: they aren't saved into your message or sent again on later
  turns.

New Spaces start on **Auto**. Spaces created before Loach 1.6 — and those
restored from an older backup — start on **Full text**, which is what they
did before (their chats follow it); switching them to **Auto** is up to
you.

Full text goes into the system prompt and stays the same from turn to turn,
so a local model's prompt cache keeps it. Image items are attached to the
message as images, for vision models, scaled first (§2.3) — at most 16 per
message, the chat's own first; the sources chip says when some were left
out. The window is the chat's context
length (§8); the context usage bar (§2.10) counts what the sources will
actually cost. An OpenAI-compatible server picks its own window, so for
those chats Loach assumes 32k (§1.3); set the context length to the
model's real window if it differs: it isn't sent, but it's what sources
are sized by. When full text has to leave something out, the
chat's own sources go in first and the Space's after them; any source that
didn't fit is named in the reply's sources chip.

Every reply that drew on sources carries a chip above it — "Read 3 sources
in full" or "Used 6 excerpts from 3 sources". Expand it to see which
sources (click a Library one to preview it) and the excerpts themselves;
warnings show there too, such as sources cut to fit or an embedding model
that couldn't be reached.

### 4.5 Search by keyword and by meaning

Every text source is split into passages of about 1,200 characters and
indexed for **keyword search** the moment it's added — no setup, no
network. Words of a source's title count too, so asking about
`invoice-march.pdf` finds that file. Accents are folded, so `gesla` finds `gęślą`. Chinese, Japanese and
Thai text isn't split into words, though, so keyword search rarely matches
it; use an embedding model for those languages.

**Settings → Library** adds an **embedding model** for **search by
meaning**, which finds passages that answer a question even when they don't
share its words. With no model chosen yet, the tab opens on the built-in
engine while it's installed and switched on. The model runs on the built-in
engine (suggested:
`nomic-embed-text-v1-GGUF`, `Qwen3-Embedding-0.6B-GGUF`,
`nomic-embed-text-v2-moe-GGUF`), on Ollama (suggested: `embeddinggemma`,
`embeddinggemma-2:270m` — newer and better with code, on a recent Ollama —
`qwen3-embedding:0.6b`, `bge-m3`, `nomic-embed-text`), each to **Download &
use** in one click, or on an OpenAI-compatible connection from **Settings →
Providers** (`text-embedding-3-small` / `-large`). Anthropic has no embedding
models. Indexing runs
in the background, and keyword search keeps working meanwhile. The Library
header shows where it stands: **Search settings** without a model,
**Indexing n / m**, **Search by meaning** once done, or **Embedding
paused** (the reason on hover) when the model can't be reached. **Settings
→ Library** shows the same state in its own words (**Embedding is
paused**), with the reason and **Retry**; it also says when the model's
connection is switched off or gone. Searches then fall back to
keywords and the reply's sources chip says so. After a message's search
couldn't reach the model, the next minute's messages go straight to
keywords instead of each waiting on it. A message waits at most 20 seconds,
the built-in engine's start and the model's load included. A passage the
model refuses or fails on by itself is set aside for keyword search rather
than holding up the rest; a server over its rate limit is asked again a
minute later instead.

Changing the model, or the server it runs on (the base URL), re-embeds
every source. **Rebuild** re-embeds everything too, for example after
replacing a model with a new version under the same name.

The two rankings are merged; when nothing matches at all, the model gets
the opening part of each source instead.

With an OpenAI-compatible embedding endpoint, the text of your sources —
and of each message that searches them, in chats with a local model too —
is sent to that endpoint. With the built-in engine or a local Ollama it
stays on your machine.

---

## 5. Snippets

A **Snippet** is a saved prompt with an optional pinned provider/model.
They live in the **Snippets** sidebar tab.

- **Create** with title + prompt body. Optionally pin to a specific provider
  and model so "Run" always starts a chat there.
- **Run** — opens a fresh chat (with the pinned model if set) and primes the
  composer with the snippet's prompt. The user can edit before sending.
- **Save a message** — the `…` menu on any message, yours or a reply,
  offers **Save as Snippet**, which prefills the editor with that text.
- **Library view** — tile grid sorted by recency, with the static-variables
  panel (§5.1) above it. The header's description links to the **Prompt
  Gallery** of ready-made prompts on the web.
- **Run / Run in Space / Edit / Delete** behind a per-tile `⋯` menu
  (**Run in Space** starts the chat inside a Space; a pinned model still
  wins); clicking a tile opens it in the editor.
- **New-chat pills** in the header opens the pill customizer (§5.2).

### 5.1 Snippet variables

Snippet bodies can contain `{{PLACEHOLDER}}` variables (uppercase names)
that get filled in when the snippet is expanded:

- **Static variables** — reusable key/value pairs defined once in the
  Snippets library (e.g. `{{TEAM_NAME}}` → "Engineering"). They're
  substituted automatically every time a snippet that references them is
  run, and in a routine's prompt (§22.1). The built-in template variables
  (`{{USER_NAME}}`, `{{CURRENT_DATE}}`, …; see §16) are reserved and can't be
  redefined.
- **Prompt-on-use placeholders** — any `{{PLACEHOLDER}}` left unresolved
  after the static pass opens a small fill-in dialog when you run the
  snippet. Your answers are remembered per snippet for next time.

### 5.2 New-chat pills

The four pills under the message box on a new chat can hold your snippets.
**Customize** in the bottom right corner, or **New-chat pills** on the
Snippets page, opens the customizer:

- A **preview** of the welcome screen's pills. Click a pill to pick its
  slot; pinned snippets show as solid pills, open slots as dashed suggestion
  pills.
- For the picked slot, choose **Suggestion** or one of your snippets (a
  search box appears past six). A snippet pinned elsewhere is badged with
  its slot and moves when picked. **Move left** / **Move right** swap the
  slot with its neighbour.
- **Show pills on new chats** — off, the welcome screen shows no pills,
  only **Customize** to turn them back on.
- **Fill open slots with suggestions** — off, open slots are left out and
  the pinned pills close up.
- **Reset** goes back to all suggestions. Changes save as you make them.

Clicking a pinned pill runs the snippet in that chat as **Run** would — the
fill-in dialog for placeholders, then the composer primed and the chat
switched to the snippet's pinned model, if any. A pin to a deleted snippet
falls back to a suggestion. The layout is the `home_pills` setting, so it
travels with exports.

---

## 6. Models

The **Models** sidebar tab shows every model you can chat with, as tiles.
**Add model** is every way to get another.

### 6.1 The Models page and Add model

The switch at the top shows **All Providers**, or only **Built-in**, **Ollama**
or **Cloud & API** models, and the page remembers which. An Ollama cloud model
counts as Ollama's. Below the switch is one group per connection switched on,
in the order **Settings → Providers** lists them, and the same tile for every
model: its name and who made it ("by Google"), where it comes from
(**Built-in**, **Ollama**, or **Cloud & API** with the connection's name, such
as **Cloud & API (OpenAI)**), its size and context length where the provider
says, and its quantization, such as `Q4_K_M`: how compactly it is stored. Only
models on this computer have one. The maker is told from how the model's name
starts, so a model someone else made from Llama isn't "by Meta", and a name
Loach doesn't know gets no maker. The icon is the maker's logo; one Loach has
no logo for gets a plain chip.

- **New chat** starts a chat on it. An embedding model can't chat, so it says
  **For Library search** instead.
- Click the tile for its **Model settings** (§6.2).
- The **⋯** menu has both, and **Delete** for a model on this computer, which
  removes its files for good. An imported GGUF file only leaves the list: the
  file stays where it is.
- A cloud connection shows its first 6 models, the provider's recommended
  ones on top and those that look like they can't chat last, with **Show all**
  for the rest.
- A connection that can't list its models says why in its own group.
  **Refresh** re-lists every connection.

**Add model** opens a dialog with the same switch, on the tab the page is on:

- **Built-in** — the recommended models for the built-in engine (§1.1),
  one row per family. A row says how many of its models are installed or being
  downloaded, and opens to list them, each with its quantization, its download
  size and a link to its Hugging Face page. While the built-in engine
  isn't installed, this tab points to its setup.
  **Import from…** has three more ways to add one, each in a pop-up of its
  own. The bar under the list links to the same three, for a model or
  quantization the list doesn't have:
  - **Hugging Face** — paste a GGUF repository or its link, pick
    one of its quantizations by size, and the built-in engine downloads it as
    `<repo>-<quantization>`, with the owner in front when you have another
    owner's repository of that name. The engine reaches huggingface.co only
    while you look up a repository or a download you started runs.
  - **Lemonade catalog** — the catalog that comes with the engine: about
    100 models that chat, or embed text for the Library, each with its maker,
    quantization, size and a link to its page. Find one by part of its name, by its
    `lemonade pull` command, or by the link to its repository, as
    lemonade-server.ai gives them. Listing them reaches no server. The
    MiniCPM models are downloaded from modelscope.cn, where their links go
    too, the rest from Hugging Face.
  - **GGUF file** — pick a model file already on this computer. It runs from
    where it is: nothing is copied, so moving or deleting the file breaks the
    model until you import it again. For a split model, pick any of its parts.
    A vision projector (`mmproj`) in the same folder is added with it, as long
    as the folder holds no other model. On Windows a path with
    accented or non-Latin letters goes to the engine by its short (8.3) name.
    A drive without short names (exFAT, or one formatted without them) can't
    do that, nor can a split model with such letters in its file names: Loach
    says so instead of adding it.
- **Ollama** — the same recommended models from Ollama's library, by the tag
  each has there, and **Import from Ollama Library** for any other tag, which
  the bar under the list links to as well. Ollama keeps what it fetched, so
  downloading a tag again resumes. These are Ollama's own builds, not the
  built-in engine's files, so a model's quantization and size can differ
  between the two tabs.
- **Cloud & API** — the way to **Settings → Providers**, where a provider is
  connected.

The recommended families are Qwen 4, Qwen 3.8, Qwen 3.6, Qwen 3.5, Gemma 4,
Ornith 1.5 and Nemotron 3.5, up to 74B: 4-bit builds for the built-in engine,
and the build Ollama gives for each tag. The lists are
`src/lib/builtinCatalog.ts` and `src/lib/ollamaCatalog.ts`; Loach doesn't
judge which of them suit your computer, and has the engine's own limit (no
model over 80% of its memory) switched off.

Starting a download closes the dialog. **Downloads**, at the top of the page,
has a tile for each one with **Pause**, **Resume** and cancel (**✕**); once
it's done, the model's own tile takes its place. One that was paused or
interrupted earlier has **Resume** and remove (the bin, which deletes its
partial files, never an installed model).

One engine quirk: while a second quantization of the same Hugging Face
repository downloads (or sits paused or cancelled), the engine reports that
repository's other models as not downloaded, so they drop out of the lists
until the download finishes or is removed.

### 6.2 Model settings

Loach keeps settings of its own for any model, on any connection, and
applies them at send time (§8):

- **System prompt** — joined ahead of the chat's own instructions (the
  Space's, the chat's or your Custom instructions), not in place of them.
- **Thinking** — app default, on or off. Setting it makes a model that
  doesn't say it can think switchable in the Parameters panel.
- **Parameters** by group — sampling, length (Max Tokens, context length),
  and for Ollama GPU layers and CPU threads. An empty field shows the value
  it follows: the app default, Settings' context length held to the model's
  maximum, or the provider's own defaults (an Ollama Modelfile's).
- What each kind takes: the built-in engine and Ollama, everything (GPU
  layers and threads are Ollama's); OpenAI-compatible connections, all but
  Thinking; Anthropic, the system prompt and Max Tokens.
- **Save** / **Revert** in the header, **Delete** for a local model, **New
  chat** on the model. Going back or starting a chat with unsaved edits asks
  before dropping them; leave the page any other way and they're still there,
  unsaved, when you open the model again (until Loach closes). Settings are stored in Loach, go into exports (§14),
  and stay when a model is deleted, so a re-download brings them back.
  Private Chat (§2.8) applies them too, the system prompt included.

Ollama's Modelfile **Save as** and **Duplicate** from 1.8 are gone. Models
made with them stay in Ollama, keep listing and chatting, and their Modelfile
values still apply as the model's defaults. Stop sequences, Mirostat,
tail-free and typical sampling, repeat look-back and batch size can no longer
be edited in Loach (Ollama's own values still apply). The per-model Thinking
default 1.8 kept on each device moves into Model settings by itself on first
launch.

---

## 7. Agents and tones

Two layers that compose with the chat's system prompt at send time.

### 7.1 Agents

An agent is a saved setup for a kind of work: a **name**, a one-line
**description** and an **icon**, **instructions**, optionally a **model**
and its **settings** (temperature, top P, context length, max tokens,
Thinking), the **tools** it may use, a **round limit**, whether it's a
**sub-agent** other chats can hand tasks to, and what it brings to its
chats: a **tone**, **starter prompts**, **memory** on or off, a **folder**
and **Library sources**. Make and edit them in **Agents & Skills →
Agents** (the robot in the sidebar); a switch at the top of that page flips
to **Skills** (§9.5).

- **Picking one.** The composer's agent picker, `@` in
  the message box, `/agent <name>`, or **Chat** on an agent's card (a new
  chat as that agent). On the welcome screen or a Space's page the pick
  waits for the chat the first message starts. A chat can switch agents
  at any time, or go back to none; the agent is saved with the chat, so it
  survives a restart, and a fork keeps it.
- **Instructions** head the system prompt, ahead of the chat's own
  instructions and the tone. Template variables (§16) work in them; one
  of the `{{CURRENT_*}}` ones there places the date, so the chat's date
  line is left out.
- **Model and settings.** Picking an agent that has a model switches the
  chat to it, and one with settings sets those on the chat, leaving the
  others as they were — the chat can still change either afterwards. An
  agent's model doesn't become the one new chats default to. Without a
  model the chat keeps its own. A changed model or settings reach a chat
  when the agent is next picked for it; changed instructions, tools and
  round limit reach every chat using it with its next message.
- **Tools.** **All tools** gives the agent whatever the chat would get
  anyway. Turned off, the agent gets only the built-in tools, MCP tools
  and skills ticked in its editor. The list only narrows: a tool switched
  off in **Settings → Tools**, a disabled MCP server or a skill that's off
  stays off whatever is ticked. An agent with none of the workspace file
  tools leaves the chat's folder out of its turns, and one with no MCP
  tools doesn't start or list MCP servers. Skills loaded in the chat stay
  loaded (§9.5). The list also names the sub-agents it may hand tasks to
  (**Sub-agents** in its editor, out of the agents marked as sub-agents);
  **All tools** allows every one.
- **Round limit** — how many times one reply may go back to the model,
  1–50 (10 by default, as without an agent); tools can run in every round
  but the last (§9).
- **Tone** (§7.2) — its chats use it unless they pick their own; picking
  the agent drops a chat's own pick, as it switches the model. Without one
  the chat's tone, else Settings' default, applies.
- **Starter prompts** — up to six, shown instead of the general
  suggestions in an empty chat with the agent; one click puts it in the
  message box.
- **Memory** — on by default. Off, its chats neither see what's remembered
  (global or Space memory) nor have their replies read for new facts.
- **Folder** — chosen in the native folder dialog in its editor, and the
  agent's once you save: a new agent can take one before it's created.
  A chat that picks the agent and has no folder of its own gets it (for
  the workspace file tools, §9.4); one that already has a folder keeps it,
  and so do chats that got it when the agent's folder changes or goes.
  Never in an export, as a chat's isn't.
- **Library sources** (§4) — linked in its editor, a new agent's too, and
  its own once you save: its chats draw on them beside the chat's own and
  its Space's, the chat's own first when they don't all fit.
- **A Space's default agent** (its **Settings** tab) is the one new chats
  there start as, unless you pick another — or **No agent** — first. An
  agent's model wins over the Space's default model.
- **Built-in agents** — the former personas, which can't be edited or
  deleted. They use the chat's model and offer starter prompts of their
  own. None hands tasks to sub-agents.
  - **Code Reviewer** — bug hunts, security checks, blunt PR feedback.
    Reads the chat's folder (the read-only file tools, plus the text diff,
    the plan checklist and questions) but can't change it.
  - **Writing Editor** — tighten prose without flattening voice. No tools.
  - **Brainstorm Partner** — diverge first, converge later, pushes back.
    No tools.
  - **Explain Like I'm 5** — plain language and concrete analogies. No
    tools.
  - **Translator** — accurate translation that preserves tone and idiom.
    No tools, and memory off: what it's given is usually someone else's
    words, which memory would take as facts about you.

On the page each card shows how many chats and Spaces use the agent, and
its **⋯** menu has:

- **Duplicate** — a new agent with the same settings and the Library
  sources switched on for the original (not its folder), named as a copy;
  the sources are listed in its editor, to take off before it's created.
  On a built-in agent it's **Customize**: the way to change one.
- **Export** — saves it as a Markdown file: a `---` header with its
  settings, then its instructions. Not its folder or Library sources,
  which only mean something on this machine. **Import** at the top of the
  page reads one back into a new agent's editor — nothing is saved until
  you press **Create agent** — and says what didn't come across. Agent
  files written for Claude Code import too: their `name`, `description` and
  instructions, and the tools Loach has under other names (`Read`, `Grep`,
  `Glob`, `LS`, `Write`, `Edit`, `MultiEdit`), listed on one line or as a
  YAML list;
  their model and other tools are left out. A tool list Loach can't read
  imports as no tools, never as every tool, and so does a file that only
  names tools it may not use (`disallowedTools`): tick the ones it may.
  Hidden characters in the name, description or starter prompts are
  removed, and a note says so.

Deleting an agent sends its chats and Spaces back to no agent — the
confirmation says how many. Agents aren't available in Private Chat
(§2.8), which keeps the five built-in texts as persona pills.

Your agents can also work as **sub-agents**: switch on **Sub-agent** in an
agent's editor and other chats' models can hand it a task with the
`delegate` tool, and get back only its answer (§9). Its **description** is
what they're told it's for — without one, the first line of its
instructions — and shows on its card.

### 7.2 Tones (style)

Style modifier appended *after* the agent / instructions:

- **Default** — model's natural voice (no override).
- **Direct** — leads with the point; drops hedges and preamble. Replaces
  the old "Concise" tone: a default or chat set to Concise uses Direct.
- **Detailed** — thorough coverage with caveats and reasoning.
- **Casual** — plain English, conversational.
- **Formal** — business register.
- **Encouraging** — supportive framing for learners and first drafts.
- **Playful** — light wit and personality, humour in service of clarity.
- **Skeptical** — stress-tests claims, surfaces counterarguments and
  edge cases.
- **Socratic** — guides with questions instead of handing over answers
  (switches to direct answers when explicitly asked).

Set per chat from the parameters sidebar or with `/tone`, and clear it
from its chip (§2.2), or pick a default tone in **Settings → Chats**.
A chat's own tone isn't kept across launches: after a restart the chat
follows the default tone again. The Chats tab has an
expandable **"What each tone does"** drawer that shows the one-line
summary for every tone, so the default-tone picker doubles as a reference.

---

## 8. Generation parameters

Every chat has a slide-out **parameters panel** on the right. Two modes:

- **Simple** — context length, Thinking toggle, tone, the
  per-chat **Additional instructions** textarea (saved as you type), and
  **Images** (this chat's image scaling — §2.3). The view stays terse on purpose so the
  common knobs are reachable without scrolling.
- **Advanced** — adds **temperature**, top_p, top_k, min_p, max tokens,
  repeat_penalty, frequency and presence penalties, GPU layer count (Ollama
  only), and seed.

An **Anthropic** chat shows only **Max Tokens** (in Advanced, up to 128,000):
Claude takes no sampling settings, has no Thinking switch, and reports its
own context window (§1.4).

**Private Chat** (§2.8) reuses the Simple view, without **Images** and
with its persona pills (§7.1), and
sends exactly the values it shows: the merge below, minus the model's
settings (layer 4).

The parameter merge order, top to bottom (later layers win):

1. **App defaults** — universal fallback (temp 0.7, top_p 0.95, etc.). The
   context length among them is **Settings → Local models → Default context
   length**, held to the most the model takes. An Anthropic chat takes the
   model's own window and Max Tokens 64,000 here instead.
2. **Global Thinking default** — the **Settings → Local models → Thinking**
   switch (models on this computer: the built-in engine's and Ollama's).
3. **Provider defaults** — an Ollama model's Modelfile PARAMETER block,
   cached after the first chat with that model. An OpenAI-compatible chat
   gets the 32k window Loach assumes (§1.3) here instead.
4. **Model settings** (§6.2).
5. **Space defaults** — parameters a Space carries for its chats. No
   control sets these today; they arrive only with a backup made by a
   version that had one.
6. **Per-session overrides** — what the sliders in this panel save.

A **Reset to defaults** button below the sliders (labelled
**Reset to model defaults** when the model ships Modelfile defaults) clears
the per-session overrides and falls back to the merged defaults.

### 8.1 Thinking toggle

For models on this computer that can think: a built-in model whose catalog
labels say it reasons, an Ollama model whose `capabilities` include
`"thinking"`, or any local model whose Model settings set a Thinking default
(§6.2). Sent as `think` to Ollama and as `enable_thinking` to the built-in
engine; ignored by OpenAI-compatible providers. Anthropic has no switch
(§1.4). A chat that hasn't set its own follows the model's Model settings,
else **Settings → Local models → Thinking**. A chat sets its own from the
composer's **Think** (§2.2), the Parameters panel or
`/thinking on|off`.

---

## 9. Tools

Capabilities Loach offers to the models. Opt-in in **Settings → Tools**
(MCP servers in **Settings → MCP**, skills in **Agents & Skills → Skills**).
The Tools page groups them by use: **Web**, **Files and chats**, **Working
through a task** and **Exact answers**. The last is folded into one row, with
how many of its tools are on and **All off** / **All on**; click its name for
the single switches.

Whichever tools a model uses, one reply gets at most 10 rounds with the
model — or its agent's round limit (§7.1): tools can run in every round
but the last, in which the model can't call any — with a note telling it so,
so it says what it found, did and has left. A reply that used up its rounds that way
**pauses** rather than failing: it ends with *Paused at this chat's limit
of tool rounds*, keeps everything it did, and shows a **Continue** button
while it's the chat's last reply. Continue sends "Continue where you left
off." — with the paused reply's tool calls and results — so the model
picks up where it stopped. An agent can also narrow which tools a chat is
offered (§7.1).

Each tool result the model gets back is capped at 32 KB, with a note
saying so, and the chat keeps the same 32 KB of it.

**Tool results are remembered.** A reply's tool calls and what they
returned go back to the model with the later messages, so a follow-up
doesn't run the same tools again or guess at what they said: the latest
reply that used tools sends back up to 8,000 characters of each result,
the three before it 600, older ones none, and long strings in a call's
arguments (a whole file being written) are cut short. They go as real
tool calls when the next message offers tools, and as text in the reply
when it doesn't.

**Within the context window.** Each round re-sends the conversation with
every tool result so far. Before one goes out, Loach estimates its size in
tokens against the model's context length — less room for the reply (Max
Tokens, at most half the window) and the tool definitions — and when it
doesn't fit, shortens the oldest tool results to their first 1,500
characters, then drops them, until it takes at most about 80% of that —
so the next rounds fit too, and a local model doesn't read the
conversation again on each. It never touches what you or
the model wrote, nor the results the model is about to read. An
OpenAI-compatible model is measured against the context length set for
the chat (32k unless you set one), since those servers don't report
theirs.

**Plan checklist.** For a task of several steps the model can keep a
checklist with the built-in `update_plan` tool; it's pinned above the
message box — each step pending, in progress or done — and updates as the
reply goes. It stays up across a Continue, can be collapsed or closed, and
goes once every step is done. On by default in **Settings → Tools → Plan
checklist**, but only offered in a chat that already has other tools (so
a model that can't take tools never gets sent one); an agent's tool list
can leave it out.

**Questions.** With the built-in `ask_user` tool the model can stop
partway through a reply to ask you something: which of two readings you
meant, or a choice only you can make. It can offer a few answers to pick
from. The question shows as a card below the reply so far, like an approval
prompt, with a button for each offered answer, a box for your own, and
**Skip**, which tells the model to carry on with its best judgement and
say what it assumed. The reply waits for the answer, up to the same ten
minutes as an approval; one nobody answers reads *No answer*, and the
model goes on the same way. A chat waiting behind it says so, as for an
approval. The question and your answer stay on the reply's tool card. On
by default in **Settings → Tools → Ask questions**, but only offered in a
chat that already has other tools, like the plan checklist. A sub-agent
never gets it, and an agent's tool list can leave it out.

**Sub-agents.** With the built-in `delegate` tool the model can hand a
self-contained task — exploring a folder, searching, reading a lot to
answer one question — to one of your agents marked as a sub-agent (§7.1),
which it's told about by their descriptions. The agent works
on it in a fresh conversation: its own instructions, the task, and this
turn's tools narrowed to the agent's own list (the chat's folder note
too, when it gets the file tools). Only its final answer comes back, as
the result of the `delegate` call, so what it read never fills the chat's
context — which helps small local models most. Limits:

- It runs inside the reply, on the same Stop button. Its tool calls sit
  inside the `delegate` call's card, and the ones that need approval ask
  as usual — the card names the agent. While it works the tool block
  reads *Working with …*, with the last of what it's writing or thinking
  under it (the card shows more); that text isn't kept once it answers.
- One level only: a sub-agent can't delegate, and it doesn't get
  `update_plan`. Of the skills the chat may use it gets the ones its own
  agent allows, with the ones that agent preloads already loaded; a skill
  it loads lasts for its task and isn't added to the chat.
- Its rounds count toward the reply's round limit, less one kept back for
  the reply to answer with, and it gets at most its own agent's round
  limit of them. When they run out, the sub-agent's answer says it was cut
  short; with too few left for it to use a tool and then answer, the model
  is told so instead. When Claude declines the task, the card shows it as
  failed, with the reason. After a `/delegate` that left the reply only that last
  round, the reply pauses as above, with **Continue**.
- It runs on the chat's model and context length, whatever its agent
  names: switching mid-reply would have Ollama reload the model, slow on a
  small graphics card. Its agent's temperature, top P, max tokens and
  Thinking do apply: changing those needs no reload. Its instructions are
  templated as the chat's are (§16).
- What it generates counts in the reply's token count and speed.
- Built-in agents and the chat's own agent aren't offered, and a chat
  that runs as an agent with a tool list offers only the sub-agents ticked
  there. Later messages send back the `delegate` call and its answer,
  never the sub-agent's own tool calls.

**`/delegate <agent> <task>`** hands a task to a sub-agent yourself: it's
sent as your message, the sub-agent works on it first, and the chat's
model replies with its answer. Attached text files, PDFs and Word
documents go with the task; an image is refused, as a sub-agent is only
given text. Regenerating that reply hands it over
again. It needs the same as the model's own delegating, but not other
tools in the chat. Two sub-agents with one name are offered as *Name* and
*Name (2)*, to the model and here alike.

On by default in **Settings → Tools → Sub-agents**, but only offered in a
chat that has other tools — or whose agent ticks sub-agents in its tool
list, which is asking for it — and when you have an agent marked as a
sub-agent the chat may delegate to.

### 9.1 Read links in messages

When a prompt contains an `http(s)://` URL, Loach downloads the page,
strips HTML to readable text, and appends it as a fenced block.

- **Off by default** — Loach is offline-first; opt in to make outbound
  HTTP calls.
- **Per-message cap of 5 URLs**, deduped.
- **30 s total timeout** per URL, **10 s connect timeout**.
- **5 MB body cap** — a longer page is cut there and marked truncated —
  and ~12,000 chars of extracted text per fetch.
- **SSRF guard** — only `http`/`https` schemes; the resolved IP must not
  land on loopback, RFC1918 private ranges, link-local, carrier-grade NAT,
  or another reserved range. A hostname that DNS-resolves to a private
  address is rejected. Redirects are walked manually and re-screened per hop.
  Loach connects straight to the screened address and never through a
  proxy (`HTTP(S)_PROXY` or the system's), since a proxy would look the
  host up again itself.
- **A failed URL doesn't block the send** — the reply's tool-call block
  shows the failure and why, and the model gets a short
  `Failed to fetch <url>: …` stub so it knows Loach tried.
- **Shown on the reply** — the URLs Loach fetched for a turn appear as
  small chips on the assistant message.

### 9.2 MCP (Model Context Protocol)

Loach speaks two MCP transports. Configure servers in **Settings → MCP**.

- **Streamable HTTP** — a `https://…` endpoint plus optional headers
  (typically `Authorization`). URLs are validated (the scheme must be
  `http`/`https`, and link-local cloud-metadata addresses are refused;
  `localhost` and private LAN addresses are allowed, since self-hosted
  servers commonly live there). Headers go through size and character
  checks, each response is capped at 4 MiB, and the per-request
  timeout is 30 s. Like reading links (§9.1), Loach connects to the screened
  address directly, never through a proxy, and doesn't follow redirects.
  What a server keeps for its session (an open page, a sign-in) lasts until
  15 minutes pass without a call, unless the server ends it sooner.
- **Local process (stdio)** — a command (`npx`, `uvx`, `node`, or a full
  path), one argument per line, and optional `NAME=value` environment
  variables layered over Loach's own. Loach starts the program and
  speaks newline-delimited JSON-RPC over its pipes — the way most
  published servers ship. It starts in your home folder, so a relative
  path in its arguments means the same thing however Loach was launched.
  The process stays running between turns. When
  the server is disabled, edited or deleted, Loach closes its input and
  gives it two seconds to exit, as the MCP spec asks; one that doesn't is
  stopped together with every process it started, such as the `node`
  behind `npx`, while one that exits by itself keeps what it deliberately
  left running (the browser `mcp-remote` opens to sign in, say). When Loach
  itself exits, servers get their input closed and about a second between
  them to exit; any still running are then stopped. Startup is allowed 60 s
  (first-run package downloads) and each request 30 s; a request that runs
  out of time fails, but the server keeps running — it may still be working
  on it — and is told the result is no longer wanted
  (`notifications/cancelled`), as it is when you press **Stop** mid-call.
  A server that leaves two requests in a row unanswered counts as hung,
  and the next call starts it afresh.
  A single reply over 4 MiB fails that call only — the server keeps
  running, and the model is told to ask for less at a time. An error reply
  (bad arguments, an unknown tool) likewise fails only that call.
  When the process exits or stops accepting input, **Test connection**
  quotes the last lines of its stderr so a failed launch says why (a
  timeout doesn't include them). In a chat the error stops short of the
  stderr — it can print anything, keys included, and the chat's text goes
  to the model and into exports — and **Test connection** shows it in full. On Windows a bare `npx` resolves to
  `npx.cmd` through Loach's own `PATH`/`PATHEXT`, so commands work as
  typed; a `PATH` set in the server's environment isn't used for that
  lookup. On macOS and Linux the server gets the `PATH` your login shell
  builds — the one a terminal sees, read once per launch — followed by
  Loach's own, so tools installed through Homebrew, nvm or `~/.local/bin`
  are found even when Loach was started from the Dock or an app menu. A
  `PATH` set in the server's environment replaces both.

On either transport, a tool call whose server reports progress on it
(`notifications/progress`) gets a fresh 30 s with each report, up to 10
minutes in all, so a long tool that says it's still working isn't cut off.

The model reads the text a tool returns, a text file it attaches included, up
to the cap every tool result has (§9). Images show in the chat; of them and of
any other file the model gets only a note. Structured data is passed on when
the tool sends no text with it.

For each server:

- **Display name** — the label shown in menus.
- **Enabled toggle** — disable without deleting.
- **Test connection** — runs `initialize` + `tools/list` without
  persisting and reports the server name, protocol version, and tool
  list.
- **Ask before each tool call** — the per-call approval switch, on by
  default (see below).

**Running a local program needs consent.** Testing a stdio configuration,
saving a new one switched on, changing its command, arguments or environment,
and turning a disabled one on each raise a native OS dialog first. It shows
the program and each argument on a line of its own (quoted when it
contains spaces) and the environment variables with their values — except
variables whose names say they hold a credential (`…TOKEN`, `…_KEY`,
`…SECRET`, `…PASSWORD`, `…AUTH…` and the like), which read *value hidden*.
Variables that change what runs (`PATH`, `NODE_OPTIONS`, `PYTHONPATH`,
`LD_PRELOAD`, package-index settings and the like) are always shown in
full. On Windows, when a bare command such as `npx` is found on `PATH`,
the dialog also names the file that will run (`…\nodejs\npx.cmd`). A command
line too long to show in full is refused rather than cut short, and so are
control characters and invisible or text-reordering Unicode anywhere in the command, arguments or environment, and variable
names that aren't plain ASCII. **Cancel** is the dialog's default button,
so pressing Enter declines; only clicking **Start server** starts the
program. The dialog is raised by the Rust side, not by the web view, so a
compromised renderer can't get a program run without a person clicking
through it. Snapshot imports store stdio servers **disabled** for the
same reason; enabling one in Settings raises the dialog. Saving a server
switched off doesn't ask; turning it on does. Approved command lines are
remembered for the rest of the session, so a test followed by a save asks
once. The dialog guards changes, not every launch: after a restart, an
enabled server you already approved starts without asking — though
**Test connection** asks again. When **Ask before each tool call** is off,
the dialog says so: agreeing to run the program then also means its tools
run unasked. Turning it off later on a server you already approved doesn't
ask again. A server's name is shown in the dialog too, so it follows the
same rules: one line, at most 100 characters, nothing invisible.

Environment variables are treated like headers: they hold API keys, so
they are scrubbed from exports, exactly like HTTP headers. Arguments are
exported as typed, except a URL's credentials (the password in
`postgresql://user:…@host`, a token before the `@`, a `?api_key=` value),
the value of a flag like `--token`, `--key` or `--api-key=…`, and an
environment assignment or header whose name says it holds a credential
(`-e GITHUB_TOKEN=…`, `-e OPENAI_KEY=…`, `--header "Authorization: …"`), and
an argument shaped like a key on its own (`sk-…`, `ghp_…`, a long run of
letters and digits), which read `REDACTED` — as the settings list shows
them masked on screen. An HTTP server's URL loses its user-info and every
query value the same way, but keeps its path, so a token written into the
path (`…/s/<token>/mcp`) is exported as it is. Re-enter them after an
import: a server that came back with a `REDACTED` value is switched off
until then.
A header or an environment variable is still the better place for a
secret.

#### Per-call approvals

By default every MCP tool call pauses the reply and shows what the model
wants to run — server, tool, and the arguments — with three answers:

- **Allow once** — run it this time.
- **Always allow `<tool>`** — run it, and stop asking for this tool on
  this server. The choice is stored on the server row and listed in its
  editor under *Always allowed*, where **Ask again for all** clears it
  once you save the server. It's an answer about that program or
  endpoint: saving the server with a different command, arguments,
  environment or URL clears the list.
- **Deny** — the tool does not run. The model is told the user declined
  and continues without the result.

A prompt left unanswered for 10 minutes doesn't run either: the call is
marked *No answer*, and the model is told nobody answered — not that you
declined. **Stop** cancels the reply as usual. While the card waits, other
chats queue behind the reply (§2.4); if it's waiting in a chat you aren't
looking at, a notice says so with a way there, and a chat queued behind it
names the chat it's waiting on. Turning **Ask before each tool call** off on
a server skips the prompt for all of its tools; the server row shows an
*Auto-approve* badge so the exception stays visible. Built-in tools
(§9.3) never ask — they run in-process, with no network access — except
the four workspace file tools that change files (§9.4), which ask unless
you've allowed them for the chat, and the tools that run scripts (§9.5,
§9.6), which ask every time.

### 9.3 Built-in tools

A set of small, local utilities the model can call mid-answer through the
same tool-call loop as MCP. Each has its own toggle in **Settings →
Tools** and all of them are **off by default** until you turn them on —
onboarding's Tools step offers a Recommended set (§15) — so turn on only
what you want a given model to reach for. They run entirely in Rust on
your machine (no network, no disk writes beyond a PDF you ask for). The
one exception is the workspace file group in §9.4, which does touch the
disk — inside a folder you pick. None of them is offered inside Private
Chat (§2.8).

- **calculate** — evaluate arithmetic, trig, functions, and constants;
  results carry 12 significant digits (as do **unit_convert**'s), and
  whole numbers up to about 9 quadrillion every digit.
- **datetime** — parse, format, and do arithmetic on dates/times, with
  timezone conversion (the current time, and a time without an offset, are
  in the zone the model names, your computer's by default, whose UTC
  offset is left out) and business-day counting. Differences
  count whole periods elapsed — a year only once the same date comes
  round — and days as wall-clock days in the chosen zone, or without one
  on the offset each time is written with.
- **count** — count characters (Unicode scalar values), user-perceived
  characters (graphemes — an emoji with a skin tone, a flag or an accented
  letter counts once), bytes, words, lines, or substring hits.
- **hash** — SHA-224/256/384/512 over UTF-8, hex, or base64 input.
- **uuid** — generate v4 or v7 UUIDs (up to 100 per call).
- **encode** — to and from base64 (standard or URL-safe), URL
  percent-encoding (for one part of a URL, so `/` and `&` are escaped
  too), HTML entities (decoding knows every name HTML has), hex, and
  Unicode code points, which also show
  invisible characters in a text. It was **base64** up to 1.8; its switch
  and the agents that use it carry over.
- **json** — validate, pretty-print, or pull values out by JSON Pointer,
  keeping object keys in their original order. A key repeated in one
  object is pointed out, since only its last value is kept.
- **unit_convert** — convert between units across nine categories (length,
  mass, volume, speed, time, area, energy, pressure, temperature).
- **diff_text** — unified diff between two strings by line, or the text
  with its changes marked in place by word or character.
- **sort** — sort lines (lexical, natural, or numeric; reverse / unique).
  Natural puts `Chapter 08` between 7 and 9, and long ids keep every digit.
- **ip** — CIDR membership checks and subnet info.
- **regex** — find every match with its line, column and groups (the first
  200 listed, fewer when they're very long), replace with `$1` / `${name}` (a group the pattern doesn't
  have is an error), or split. No look-around or
  backreferences: the engine never backtracks, and the tool says so when a
  pattern uses one.
- **table** — filter, group, sort and total a table: CSV, TSV, `;` or `|`
  separated, or Markdown, written in the chat (up to 1 MB) or in a file in
  the chat's folder (up to 20 MB; §9.4). Works out count,
  sum, mean, median, min, max, sample standard deviation, distinct values
  and percentiles; with nothing asked it summarises every column. Decimal
  commas are recognised column by column; when nothing in a column tells
  whether `1.234` is a decimal or a thousand, a note says how it was read.
  Whole numbers keep every digit, other figures up to 15. Asking for a
  number column above or below something that isn't a number is an error,
  and `code = 007` finds that code, not `7`.
  Values it can't read as numbers are left out and counted in a note, and
  so are rows that don't fit the header. It reads files only where the
  model also has `read_file`: with
  **Workspace files** on, a folder picked, and `read_file` on the agent's
  tool list if it has one. Files keep to the folder and are never changed.
  Excel workbooks have to be saved as CSV first. A table that's only in the
  chat is written out again into the call, so a long one is better kept in
  a file.
- **random** — whole numbers in a range, dice (`2d6+3`, as many rolls as
  asked for), shuffles, picks
  and passwords, from the system's secure generator. A password made this
  way stays in the chat, and with a cloud provider it's sent there.
- **pdf** — generate a downloadable PDF from a structured spec (headings,
  paragraphs, lists, tables of up to 16 columns, page breaks), up to 200
  pages. The result
  lands in the chat as a previewable, savable attachment. The bundled font
  covers Latin-script text only: Cyrillic, Greek, CJK and emoji print as
  `?`, and the tool tells the model how many characters that hit.

**update_plan** (Plan checklist, §9) is, with **delegate** (Sub-agents,
§9), an exception to "off by
default": it's on, but only offered beside other tools. Its calls don't
show as tool chips — the checklist above the message box is the view of
them — unless one fails.

Calls render in the collapsible tool-call block described in §2.1.

### 9.4 Workspace files

Give a chat a folder and the model can work in it — read the project,
search it, and make changes — the way a coding assistant does, minus the
shell (running code is a separate opt-in, §9.6). Click the **+** button
next to the message box and choose **Work in
directory** (the same menu's **Attach files** attaches file contents to one
message instead; the two are not variants of each other). A chat needs
its first message before it can have a folder, and the picker refuses a
whole drive (`C:\`, `/`) and Loach's own data folder, whose `loach.db`
holds every chat. For the rest of
the chat the message box reads "Working in *folder*" just above where you
type; click the folder's name to open it in your file manager, or remove
it with the ✕ beside it. Picking a folder also switches
on **Workspace files** in **Settings → Tools** if it was off, and the
notice says so if that switch is later turned off again — while it's off,
the model gets neither the tools nor
the folder's note and project instructions. While a reply is running in the
chat, the folder can't be changed or removed — that turn keeps the folder
it started with. Forking a chat carries the folder over; exports and
imports never do — a path means nothing on another machine. If the folder
is later moved or deleted, the notice still shows it but the model gets no
folder tools and no project instructions until you pick the folder again.

Eight tools appear in the model's catalogue only while a chat has a
folder; without one the model never sees them. All paths are relative to
the folder, and nothing outside it is reachable: absolute paths and `..`
are refused up front, and every path is resolved through symlinks and
checked against the folder again before it is used, so a link pointing
elsewhere is refused too — as is a link whose target doesn't exist, since
writing through it would create that target wherever it points. Deleting
or moving a link acts on the link itself, never on what it points to.
Names that would be misread are refused as well: control characters,
text-direction marks and invisible characters (zero-width spaces and
joiners, variation selectors) anywhere — a right-to-left override can make
`txt.exe` look like `exe.txt` on the approval card, and a `main.rs` with a
zero-width space in it is a different file that looks the same.
Emoji built with a joiner or a variation selector (👨‍💻, ⚙️) are refused
with them. On Windows, a `:` (a hidden data stream such as `setup.exe:Zone.Identifier`), a reserved
device name (`CON`, `nul.txt`, `COM1`) or a name ending in a dot or a
space — Windows tools can't open or delete those afterwards. A path that
reaches a file through its Windows 8.3 short name (`IMPORT~1.MD` for
`important-notes.md`) is refused too, so the approval card names the file
that would actually change.

- **list_directory** — tree of a directory, two levels by default, with
  dependency and build directories (`node_modules`, `target`, `.git`, …)
  shown but not descended into, and links marked rather than followed.
- **find_files** — locate files by name with a glob (`*.rs` anywhere,
  `src/**/*.test.ts` by path, `*.{ts,tsx}` for either), ignoring case.
- **read_file** — contents with line numbers, paged for long files.
- **search_files** — regex search across contents, with file and line.
- **write_file** — create a file or replace one whole.
- **edit_file** — replace an exact snippet; an ambiguous match is refused
  unless the model asks to replace every occurrence, which the approval
  card points out.
- **move_file** — rename or move a file or directory; never overwrites.
  A rename that only changes case (`readme.md` → `README.md`) works on
  Windows and macOS too.
- **delete_file** — remove one file or one empty directory per call.

With **Tables** on, `table` (§9.3) reads files here too, wherever the model
has `read_file`.

`find_files` and `search_files` go at most eight levels below the
directory they start from. When a walk stops above deeper directories,
the result says so, so the model can point `path` at a subdirectory
rather than conclude the file isn't there. Other limits: `read_file` and
`edit_file` handle files up to 4 MB, a write may be at most 1 MB and one
edit may grow a file by at most 1 MB, `search_files` skips files over
512 KB, names them, and searches one of up to 20 MB when the model asks for
it by path; it stops after 2,000 files or 100 matches, `list_directory` stops
at 500 entries and `find_files` at 200 results — each says so when it
stops early. Both searches also give up after looking at 50,000 entries.

The four that change files ask you first, unless you've allowed that tool
for the chat. The consent card shows the change itself rather than raw
arguments: the contents of a write — saying whether it creates a new file
or replaces an existing one, and how big that one is; a new file isn't
written if one by that name has appeared before you answer — a `-`/`+` diff for
an edit, `from → to` for a move, and a red warning for a deletion. The
path is shown in full, and for a write or an edit whose path goes through
a link, so is the file that really changes. In a diff, runs of unchanged lines are folded down
to three lines of context around each change, and when an edit adds or
removes the line break at the end of its text, the line is marked *no line
break after this* — without one, the file's next line joins it. A long
write is cut at 20,000 characters in the card and a long diff at 400 rows
(with a count of the rows removed and added below the cut), each with a
**Show all** link — the whole change is still what gets applied. Characters
that would otherwise display as nothing or reorder the text around them
(zero-width spaces, text-direction marks, control characters) are drawn in
paths and contents as visible `U+…` tags, so what you approve reads the way
it will be written.

**Allow once** runs that call;
**Allow … for this chat** stops asking for that tool in this chat until
you change or remove its folder, delete the chat, switch the workspace
tools off, or quit Loach (the grant is kept in memory, is tied to the
folder it was given for, and covers only Loach's own tool — never an MCP
server's tool of the same name). It never covers a place git runs
commands from the next time you use it, so changes there always ask:
anything inside a `.git` directory (which also shows in no `git status`
or diff), the hook folders `.husky` and `.githooks` and the one the
repository names as `core.hooksPath` (a repository inside the folder
included), a `.pre-commit-config.yaml`, a
lefthook config (`lefthook.yml` and its variants), and any folder laid out
as a bare repository (`HEAD` beside `objects` and `refs`). Nor does it
cover the files read in as instructions — the root's `LOACHFILE.md`, a
`CLAUDE.md` or `AGENTS.md` anywhere in the folder, and anything in a
skills folder (§9.5) — so the model can't rewrite its own instructions
without a card. Moving a folder that holds one of these places, or another
into its place, asks too. **Deny** tells the model to carry on
without it. Line endings are preserved: editing or overwriting a CRLF file
keeps it CRLF.

Writes and edits replace the file rather than rewriting it in place. A
file that is also hard-linked from elsewhere — a pnpm or uv package store,
say — gets its own new copy, and the other links keep the old contents;
a write that fails partway leaves the old file intact. Permissions carry
over: a script stays executable, a file's own access rules are copied to
the new copy, and on Linux and macOS so are its owner and group. Where
your account can't hand those over — another user's file you may only write
to — the file is rewritten in place after all, or refused if it is also
hard-linked from elsewhere. A read-only file is refused.

The text encoding is preserved too. Files that aren't UTF-8 —
Windows-1250 or another legacy code page, or UTF-16 with a byte-order mark
(what PowerShell 5.1 writes by default) — are read, searched and edited
in their own encoding and written back in it, byte-order mark included;
only the edited text changes. A legacy encoding is recognised from the
file's contents, so it is a best guess, and `read_file` tells the model
which one it used. A change the encoding can't store (an emoji in a
Windows-1250 file) is refused rather than written as `?`, and a file that
doesn't decode cleanly — a UTF-8 one with a damaged byte, say — can be read
or replaced whole but not edited.

The tools run inside Loach, but what they read becomes part of the
conversation: with a cloud provider, those file contents are sent to it
like any other message.

**Project instructions.** If the folder has a `LOACHFILE.md` at its root,
its contents are added to the system prompt on every turn, right after the
note that tells the model where it is: the project's own notes on how to
work in it (how to run the tests, what not to touch, house style). A
folder without one falls back to the file it may already keep for another
coding agent — `CLAUDE.md` (Claude Code), else `AGENTS.md` (Codex and
others) — so a project needn't keep a third copy; only the first of the
three that's usable is sent, and the model is told a borrowed file was
written for an agent that may have tools it lacks, such as a shell. To
send only `LOACHFILE.md`, turn off **Use CLAUDE.md or AGENTS.md** under
Workspace files in **Settings → Tools** (on by default). It is read fresh
each turn, so an edit — yours, or one the model makes through `write_file`
— takes effect on the next send, and it goes through the same sandbox as
everything else, so a file that is a link out of the folder is ignored.
The "Working in" notice shows a badge naming the file while one is in use,
with its first line in the tooltip, and the context usage popover (§2.10)
lists it on its own row. Anything past 32 KB is cut with a note; local
models follow short instruction files far better, so keep it brief. A
blank file counts as none, and the next one in line is used. The file goes
in fenced between clear start and end markers, ahead of your own
instructions, and the model is told it's the project's text rather than
yours: it can't grant permissions, yours win when the two conflict, and
anything in it asking to send files or data elsewhere is to be ignored
unless you ask for that too — a folder you just cloned can say anything,
and the approval card on writes, moves and deletions remains the backstop.
A sample to start from is in
[`docs/LOACHFILE.md.sample`](LOACHFILE.md.sample).

Deliberately absent from these tools: a shell, a recursive delete, and any
way to point them at a folder other than through the native picker.
Running code is a separate opt-in that asks every time (§9.5, §9.6), and
a script, once allowed, isn't confined to the folder.

### 9.5 Skills

Skills are folders that teach the model a kind of task: a `SKILL.md` with a
`name`, a `description` of when to use it, and instructions, plus any
reference files, templates and scripts those instructions point to. They
follow the open [Agent Skills](https://agentskills.io) format, so a skill
written for another agent works in Loach unchanged. Off until you turn on
**Use skills** in **Agents & Skills → Skills**.

**Where skills come from.** Loach reads two folders: its own skills folder
(**Open folder** in Agents & Skills → Skills shows it) and `~/.agents/skills`, the
folder other agents share. **Import skill** copies a skill's folder into
Loach's own, named after the skill. When both folders have a skill of the
same name, Loach's is used and the other is listed under **Not loaded**,
along with any folder whose `SKILL.md` is missing a description, has a
name with uppercase letters, spaces or punctuation other than hyphens, has
no `---` header (or one that's never closed), is larger than 256 KB or
isn't UTF-8 text, and any folder that is a whole drive or holds Loach's
own data. Smaller departures from the format — a name that doesn't
match its folder, an over-long description — load with a warning. Every
installed skill has its own switch; the folders are read again on every
message, so a skill added, edited or removed takes effect on the next one.

**How the model uses them.** The model sees the name and description of
every enabled skill (from a few dozen to a few hundred tokens each, on
every message — switch off the ones you don't use). When your request
matches one, it loads that skill's instructions with the `activate_skill`
tool; `/skill <name>` loads one yourself, and `/skill` lists them. A
loaded skill stays loaded for the rest of the chat: its instructions go
with every message, shown as a chip above the message box, until you
remove the chip. Forking a chat keeps its skills, and backups carry them
(§14). The model reads a skill's other files with `read_skill_file`, which
reaches nothing outside that skill's folder. Skills need a model that can
call tools to load themselves; `/skill` works with any model. Private Chat
has no skills.

**With an agent.** An agent with its own tool list (§7.1) narrows the
skills the model sees and may load, read or run to the ones ticked on it.
Skills already loaded in the chat — with `/skill`, or under an earlier
agent — stay loaded, and stay usable.

A skill's instructions are text from a folder, not from you. They go in
fenced, ahead of your own instructions, and the model is told they can't
grant permissions and that yours win when the two conflict. Nothing in a
skill changes what asks for approval — the format's experimental
`allowed-tools` field is ignored.

**Scripts.** With **Let skills run scripts** on, the model can also run the
scripts a skill ships with through `run_skill_script`: `.py` (Python),
`.sh` (bash), `.js`/`.mjs`/`.cjs` (Node.js) and `.ps1` (PowerShell), using
what's installed on your computer: `python` on Windows and `python3`
elsewhere, `bash`, `node`, and `powershell` on Windows or `pwsh` (PowerShell
7) elsewhere, which must be on `PATH`: on macOS and Linux the one your
login shell builds, as for local MCP servers (§9.2). On Windows `bash` is
never WSL's launcher, which can't open a Windows path: Loach takes another
`bash.exe` on `PATH`, or Git Bash next to the `git` on `PATH`. A `.ps1` runs
with its execution policy bypassed. A Python script whose first two lines
name an unusual encoding (anything but UTF-8, ASCII, ISO 8859 or Windows
125x) is refused: Python could read it differently from how the card shows
it. Only files inside an enabled skill's
folder can be run, the interpreter comes from the extension, and the
arguments are passed as they are, with no shell in between. **Every run
asks first**, showing the exact command, the folder it runs in and any
input; there is no "allow for this chat" for scripts. A script file changed
while its card waits isn't run, and one that can't run (a missing file, say)
fails without asking. A script runs as you,
with your access to every file on the computer — not just the chat's
folder — so allow runs only from skills you trust. It runs in the chat's
workspace folder if it has one and **Workspace files** is on (§9.4),
otherwise in the skill's folder, with no
terminal, for up to 5 minutes; Stop ends it, along with anything it
started — a script can't leave a program running after it. The model gets
the exit code and the output, cut to fit a tool result (about 30 KB: the
start and end of what it printed, and the end of its error output).

### 9.6 Scripts

With **Run scripts** on in **Settings → Tools** (off by default, and not
part of onboarding's tool presets), the model can run a script in any chat
through `run_script` — not only one that ships with a skill (§9.5). It can
write the code itself, in Python, bash, Node.js or PowerShell, or, in a chat
with a workspace folder (§9.4) while **Workspace files** is on, run a `.py`,
`.sh`, `.js`/`.mjs`/`.cjs` or `.ps1` file from that folder; either way it
uses what's installed on your computer (the same programs as for skill
scripts, §9.5). Code it writes is saved to a temporary file, deleted after
the run.
**Every run asks first**: the card shows the code, the exact command, the
folder it runs in and any input, and there is no "allow for this chat".

The rest works as for skill scripts: the arguments are passed as they are,
with no shell in between; the script runs as you, with your access to every
file on the computer; it gets up to 5 minutes with no terminal, and Stop
ends it, along with anything it started. It runs in the
chat's workspace folder if it has one and **Workspace files** is on,
otherwise in the temporary folder —
so files it writes there are gone afterwards; give the chat a folder to keep
them. The model gets the exit code and the output, cut to fit a tool result
as a skill script's is, and what a script prints becomes part of the
conversation: with
a cloud provider, it's sent there like any other message. Not in Private
Chat.

### 9.7 Searching sources and chats

Two built-in tools let the model look things up for itself. Both are off
by default; switch them on in **Settings → Tools**. They run on your
computer like the utilities (§9.3), but what they find goes to the model,
so with a cloud provider it's sent there like any other message. Neither
is offered in Private Chat, and an agent's tool list can leave either out.

- **Search sources** (`search_sources`) searches the Library items and
  Space files a chat draws on (§4.3, §3.1): the ones linked to the chat,
  to its agent and to its Space, switched-on ones only, a dataset as its
  items. Images aren't searched. It uses the same keyword-and-meaning
  search as excerpts (§4.5), so the model can find a passage the excerpts
  sent with your message missed: another part of a document, or a
  different topic. It returns up to 10 excerpts, about 10,000 characters,
  each under its source's title and labelled as reference material, not
  instructions. It's only offered in a chat with a text source to search,
  and what it searches is worked out from the chat itself, never from the
  model's arguments.
- **Search chats** (`search_chats`) searches your other chats for a few
  keywords when you refer back to something: your messages and the
  model's replies, in every chat except archived ones and the one asking.
  Words inside an attached file or fetched page don't count. Messages with
  the most of the keywords come first, then the newest, up to 20. Each
  comes as an excerpt with its chat's title, who wrote it and the date.
  Case is ignored, and a keyword needs three letters, or two in Chinese,
  Japanese and Korean.

---

## 10. Search palette

Press **Cmd/Ctrl+K** (or click the title-bar search pill) to open a global
command palette:

- Cross-searches **chats**, **messages**, **spaces**, **snippets**, the
  **Library**, Writer **documents**, **routines** and **agents**.
- Empty query shows recent chats, spaces, snippets, Library items and
  documents as suggestions.
- Arrow keys to move, Enter to commit, Esc to dismiss (or to clear a
  non-empty query first).
- Picking a chat opens it. Picking a Space opens its detail view. Picking
  a Snippet starts a fresh chat with the snippet's prompt primed, in the
  Space you're in (its page, or a chat that belongs to it) if any. Picking
  a message opens its chat and jumps to that turn. Picking a Library item
  opens its preview where you are; picking a dataset opens its page in the
  Library. Picking a document opens it in Writer, and a routine or an agent
  its editor.

This is the Library's only search (its page has no box of its own):
datasets match by name and description, items by title, the opening of
their text (about 280 characters) and a link's address — not by the whole
body; searching inside sources is what a chat does with them (§4.5).
Documents match by title and the start of their text too, routines by name
and prompt, agents by name and description. When
many kinds match, the slots are shared out between them so chat titles
can't push Library hits off the list.

**Message search** looks inside transcripts, not just titles. Hits carry a
`MESSAGE` badge and an excerpt that opens just before the match, and sort
below title matches — a chat whose *title* matches is the stronger signal, but transcript
hits keep a reserved block at the bottom so a common word can't squeeze them
out. It starts at two characters, is debounced, and returns up to 8 hits
(20 when the search is scoped to messages).

What it deliberately doesn't reach: archived chats (matching the title
search), system notices, imported turns hidden inside a collapsed card, and
matches that only occur inside an attachment or fetched-page body the bubble
doesn't display — jumping to any of those would scroll nowhere or highlight
nothing. Private Chat never touches the database, so it can't appear here.
Case is ignored in every script, in messages and titles alike; accents
count, so `zolw` doesn't find `żółw`.

**Scoping.** A dropdown beside the input narrows to one kind: *everywhere*
(the default), *chats*, *messages*, *spaces*, *snippets*, *library*,
*documents*, *routines* or *agents*. It works by writing an `in:<scope>`
token into the query itself — the token *is* the scope, so you can type `in:messages borrow` or `in:library thesis`
by hand, or `notes in:spaces` with the token last, and the dropdown label
follows either way. Clearing the token from the text returns to
*everywhere*.

The palette is suppressed while onboarding, the lock screen or Private
Chat owns the window, and while another dialog (Settings, a confirmation)
is open.

---

## 11. Code canvas

Inline code blocks in assistant messages get an **Open** button (tooltip
"Open in canvas"). Clicking opens a right-side panel:

- Header reading *Code Canvas* (*Text canvas* for plain text, or the
  file's name when opened from an attachment), with a badge for the
  block's language.
- **Copy** to clipboard.
- **Export** — opens the native save dialog with a sensible default
  filename (extension picked from the language: `snippet.ts`, `snippet.py`,
  `Dockerfile`, etc.).
- **VS Code** (tooltip "Open in VS Code") — writes the snippet to a
  scratch file in Loach's cache folder and opens it in VS Code — via the
  `code` CLI on Windows and Linux, and through `open -a "Visual Studio
  Code"` on macOS, where PATH doesn't matter. If `code` isn't on your PATH
  (or, on macOS, VS Code isn't installed), the button
  surfaces a short hint on how to add it rather than failing silently.
- **Writer** — opens the code as a document in Writer (§23), which saves it.
  Code blocks in replies have the same button. Not while the block is
  still being written.
- **Editable** — click into the code and change it, with line numbers,
  highlighting and indentation for its language, undo, and find and replace
  (`Cmd/Ctrl + F`). Not while the block is still being written. A few
  languages, such as GraphQL and Makefiles, and blocks that don't name one
  have no colours here.

  You change a copy: the reply, or the attached file, stays as it was.
  **Copy**, **Export**, **VS Code**, **Writer** and the HTML preview all use
  your version. A bar at the bottom says **Edited**, with:
  - **Revert** — back to the original. Undo brings your changes back.
  - **Add to message** — attaches your version to the message you're writing.
    The model doesn't see your changes otherwise, and would go on from its
    own version.

  Changes aren't saved. Each block's are kept until you close Loach, also when
  you close the canvas or open another block in it. To keep them longer, use
  **Writer** or **Export**.
- **Live updates** — when opened on a reply that's still streaming, the
  canvas keeps mirroring the latest code block as more tokens arrive.
- **Resizable** — drag the left edge to set the panel width; the choice
  is remembered. In a small window the canvas gives way so the chat keeps
  its room, and goes back to your width when there's space again.
- **HTML preview** — for HTML (an `html` code block, or an `.html` /
  `.htm` attachment) a **Code / Preview** switch renders the page, and
  HTML code blocks get a **Preview** button that opens the canvas straight
  on it. The page shows with its **scripts off**: markup and styles only,
  enforced by the preview's own security policy (inline scripts, event
  handlers and `javascript:` links are refused). The preview bar's **Run
  scripts** button (not the Settings switch of the same name, §9.6) turns
  them on for that page — any other code block or edit starts off again —
  and then scripts and form handlers work; **Reload** starts the page
  over. On macOS and Linux the preview runs on Loach's own thread, so a
  script that never stops freezes the app until you quit it; the button's
  tooltip says so. On a reply that's still streaming, the preview appears
  once the code block is complete.

  The page runs in a sandbox, on an origin of its own: it can't reach
  Loach, your chats or your files, can't open windows or navigate away,
  and runs **offline** — scripts, stylesheets, images and fonts linked from
  the web don't load, so a page built on a CDN library (Tailwind,
  Chart.js, …) shows without it. `localStorage` and `sessionStorage`
  work but last only until the page reloads; cookies aren't available, and
  `alert()` does nothing. Frames inside the page (`<iframe>`, `<object>`,
  `<embed>`) are removed as they're added, and WebRTC isn't available (on
  Windows the engine itself also refuses it the UDP it would need). One gap
  is left on macOS and Linux: with **Run scripts** on, a page's own code can
  still open a connection to a server with a `<link rel="preconnect">`,
  which tells that server your IP address. A page that floods Loach with
  messages, or keeps reloading itself, is stopped, with a note in its place.

The canvas and the parameters sidebar share the right slot — the canvas
wins when both would be open.

---

## 12. Appearance

In **Settings → General**:

- **Theme** — *Solid* (calm flat background, azure accent) or *Aurora*
  (blurred mesh gradient under translucent glass panels, warm orange
  accent).
- **Color mode** — Light, System, Dark.
- **Font size** — Small, Normal, Large. Applied as a CSS scale to both
  rem-based and pixel-based text sizes.

Background style and color mode update instantly. On Windows and Linux the
window is borderless and the title bar draws its own window controls
(minimise / maximise / close); on macOS the window keeps the native
traffic-light buttons, overlaid on the title bar (and hidden in full
screen, where the bar takes the room back).

---

## 13. App lock (Security)

Optional credential gate that runs before any chat data hydrates, with
opt-in triggers (§13.4) that re-engage it mid-session. Configure in
**Settings → Security**.

The lock gates Loach's window only; it doesn't encrypt anything. The
database (`loach.db` and its `-wal` file) and the marker files next to it
are ordinary files, readable by anyone who can read your user account's
files or the disk — with Loach closed, locked or not installed. What
protects that data on a lost or stolen machine is full-disk encryption
(BitLocker, FileVault, LUKS) together with an OS login.

- **PIN** (4, 6, or 8 digits), **Password** (at least 8 characters), or
  **both**.
- **Optional hint** stored alongside (plaintext — the user has to be able
  to read it after a failed unlock). It can't contain the PIN or password.
- **Argon2id** hashing in Rust; the lock blob lives in the OS credential
  store (Windows Credential Manager / Linux Secret Service / macOS
  Keychain), never on disk in plaintext, never in SQLite.
- **Marker file** — a non-secret copy of the lock's shape (whether one is
  set, its method, PIN length, and whether it has a hint) sits next to the
  database as `app_lock.json`, so the lock screen comes up at launch
  without reading the credential store (and without a keychain prompt).
  The credential store is read when you unlock; a read that fails or is
  refused keeps Loach locked. One exception: when the marker is missing
  (the first launch after updating from a version without it, or after
  it was deleted), Loach reads the credential store at launch instead,
  and if that read fails or is refused it opens unlocked for that session
  rather than stranding you behind a lock it can't check.

### 13.1 Lock screen

Fills the window until the user authenticates. PIN field first when both
are required (fastest to type on a numeric pad). Wrong attempts clear the
PIN field (the password field is kept so the user can fix a typo). At launch
it comes up in the theme, color mode and font size last in use.

### 13.2 Rate limiting

After 5 consecutive wrong credentials — at the lock screen or in any
re-authentication prompt (§13.3) — every credential check is refused for an
escalating window (30 s, 60 s, 2 min, … capped at 2 h). The count resets on
any successful check and when the lock is set or removed. It's saved next
to the database (`app_lock_attempts.json`), so restarting Loach doesn't
reset it.

### 13.3 Re-authentication for destructive actions

Changing or removing the lock, deleting a profile and the destructive Data
commands (import, wipe, factory reset) require the user's *current*
credentials even though the app is unlocked, so a compromised renderer
cannot silently disable the gate or trigger a wipe.

### 13.4 Auto-lock

On its own the lock only gates *launch*: clear the lock screen once and you
stay unlocked until you quit — no help when you walk away from an unlocked
machine. Two opt-in triggers close that gap, both in the **Auto-lock** card
that appears in **Settings → Security** once a lock is configured:

- **Lock after inactivity** — off, 1, 5, 15 or 30 minutes with no typing,
  clicking, scrolling, touch or mouse movement. A reply already streaming
  keeps running behind the lock screen. The countdown is a deadline checked periodically
  rather than one long timer, so a machine that sleeps through the interval
  is over the threshold the moment it wakes; the trade is that the lock can
  land up to 15 seconds late.
- **Lock when minimized** — locks as soon as the window is minimized or
  otherwise hidden. Keyed on visibility, not focus, so a native save / open
  dialog (export, import, attaching a file) doesn't lock you out mid-task.

Both apply to every profile, as the lock itself does, and restoring a backup
leaves them as they are.

**`Cmd/Ctrl + Shift + L`** (or `/lock`) locks immediately from anywhere in
the app, whether or not either trigger is on. On macOS, closing the window
— which hides Loach there rather than quitting it — always locks it too.
Re-locking never touches the backend — it flips the render gate, and the
credentials were never in the renderer to begin with.

Locking closes any open confirmation dialog and drops pending toasts (their
**Undo** included), and ends a Private Chat session, wiping it as closing it
would (§2.8). Unlocking doesn't re-run startup: the open chat and its
draft are where you left them.

### 13.5 Internet cutoff

**Settings → Security → Internet cutoff**, off by default, keeps Loach off
the internet. It needs no app lock, holds through a restart, and covers every
profile; restoring a backup leaves it as it is, and a factory reset switches
it off. While it's on:

- **Refused** — cloud providers, Ollama's cloud models (which your own
  Ollama runs on ollama.com), web search, links in messages and in the
  Library, MCP servers outside your network, installing the built-in engine,
  model downloads (Ollama's too), and checking for or installing updates.
  A server's name isn't even looked up. The error says that Internet cutoff
  is on.
- **Not run** — scripts (§9.5, §9.6) and stdio MCP servers. They are programs
  that can go online by themselves, and Loach has no way to keep them
  offline. Models aren't offered these tools, or web search.
- **Hidden** — voice dictation (§2.2), whose audio can leave the computer.
  An HTML preview's scripts stay off too (§11): on Windows until Loach is
  restarted, on macOS and Linux for as long as the cutoff is on.
- **Still working** — the built-in engine, and Ollama, other model servers
  and HTTP MCP servers on this computer or your local network. Those are
  reached by a private address (`192.168.…`, `10.…`), or by a name without a
  dot (`nas`) or ending in `.local`, `.lan`, `.home`, `.home.arpa` or
  `.internal`, if it leads to such an address. Any other name is refused,
  even if it's a machine of yours: use its address. So are a VPN's
  `100.64.…` and `fd7a:115c:a1e0:…` addresses, as Tailscale's are.

Switching it on stops every reply under way, one from a local model included,
as it may be in the middle of a script or a search. MCP servers are closed (a
local one gets two seconds to finish), an engine install is cancelled, model
downloads are paused, and an update's download is stopped. Any other request
to a server outside your computer ends too, and so do the connections kept
open to one.

**On Windows, restart Loach after switching it on.** WebView2, the part of
Windows that draws Loach's window, can never reach any server but Microsoft's,
which dictation uses, and Loach switches off what it sends there by itself.
Those servers are closed off too in a window opened with the cutoff on, so
the Security page offers a restart. It does so again after you switch the
cutoff off, as dictation needs a window that can go online.

If `auto_lock.json`, where the setting is kept, turns out damaged, the cutoff
is on until you switch it off.

It covers what Loach does, not other programs: a local server that passes
requests on to a cloud provider, or your browser, where links you click still
open. **Ollama** asks ollama.com for models to suggest when it starts and
every few hours after. Started by Loach with the cutoff on, it's told not to;
one that was already running isn't (its own setting is `OLLAMA_NO_CLOUD=1`).

---

## 14. Data management

**Settings → Data** is where backups, restores, and cleanups live.

A read-only **storage breakdown** sits above the controls, so "how big is
this?" is answered before you reach for a destructive one:

- **Database** — total bytes on disk (the SQLite file plus its write-ahead
  log and shared-memory file) and the path, itemised into chats (messages,
  their reasoning and tool calls included, with message and chat counts),
  attachments inlined into messages and
  snippets, Spaces (with source counts), the Library (its items and the
  search index built over them), Writer's documents (their earlier versions
  included), and **Other** (snippets, snippet
  variables and saved fill-ins, global memories, MCP servers, settings, and
  each chat's title, instructions and parameters).
- **Built-in engine models** — how many there are, the engine's models folder
  and its size on disk (unfinished downloads included): these are Loach's
  own, in its local app-data folder. Each one's size and **Delete** are on
  the Models page. Models kept by an uninstall stay here as one size, with
  **Delete these models**.
- **Ollama models** — how many Ollama models are installed and what they
  weigh, as reported by Ollama. Listed for context, not as something Loach
  can reclaim: they're stored by Ollama, outside the app-data folder above.

Below it sit the actions:

- **Export data** — produces a single JSON blob with every chat, message,
  folder, Space, source, memory, Library item and dataset (and which chats
  and Spaces use them), snippet, snippet variable and saved fill-in, MCP
  server, agent (with its Library sources, and which chats and Spaces use
  it), routine (without its run history, §22.5), Writer document (without
  its earlier versions, §23.5), and setting, plus
  which skills each chat has loaded and which
  skills you've switched off in **Agents & Skills → Skills**. The skills
  themselves are folders on disk (§9.5) and aren't included.
  The Library's search index is left out; Loach rebuilds it after a restore.
  MCP headers and environment variables are scrubbed, and so are
  secrets passed as arguments and the credentials and query values in an
  HTTP server's or a provider connection's URL (§9.2); chats, agents and
  routines leave out their folder (§9.4). The save dialog and the file write happen in Rust; the panel
  confirms the path it saved to. Exports are tagged `loach/v4`: Loach 1.8
  and older refuse them rather than restore them without routines and with
  most connections missing (as 1.7 and older refuse a `loach/v3` one, which
  they'd restore without agents), while this version still restores
  `loach/v1` to `loach/v3` backups.
- **Import data** — open a previously exported JSON. It **replaces**
  everything in the database — the Library, memories, provider connections
  and models' own settings (§6.2) included; a backup
  from before the Library existed leaves it empty — shows a count
  of the chats, messages, Spaces, Library items and datasets, snippets,
  variables, agents, routines, Writer documents and MCP servers that came in,
  then reloads. The stored
  OpenAI
  key is kept, and so is the current OpenAI base URL while a key is stored,
  so the key never goes to a server a backup names. Stdio MCP servers
  arrive disabled (§9.2), and so do HTTP servers whose address can't be
  looked up during the import or is link-local — re-save one to check it
  again — and any server whose URL or arguments had a credential replaced
  by `REDACTED` in the export. A provider connection whose URL had one gets
  it back where this install has the same connection at the same address, and
  arrives switched off otherwise. A server's auto-approve and **Always
  allow** answers are dropped too, unless this install already has that
  server pointed at the same program or address, so its tools ask again.
  A server name that breaks the naming rules is fixed up rather than
  failing the import. A routine this computer doesn't already have on
  arrives switched off (§22.5). Once it has reloaded, Loach lists the
  servers, connections and routines that came back switched off, the
  servers it renamed, and how many damaged items it left out. Chats get back the skills they
  had loaded, and skills switched off in the backup stay off; the skill
  folders on disk are left as they are. Requires
  current app-lock credentials when a lock is configured.
- **Erase & Reset → Remove my data** — drops chats, folders, Spaces (with
  their sources and memories), the whole Library (texts, files, links and
  datasets), global memories, snippets, snippet variables and saved
  fill-ins, agents, routines, Writer's documents and their versions, MCP
  servers and the skills loaded in each chat, but keeps app
  settings and the stored API keys. Gated on the app-lock credentials,
  and on typing `YES`.
- **Erase & Reset → Factory reset** — the same wipe + clear all settings +
  remove every stored API key and the app lock from the credential store.
  Same `YES` confirmation. Loach then reloads straight into onboarding.
  Irreversible. If something couldn't be removed — a key or the lock because
  the credential store didn't answer, a profile because another program has
  its files open — Loach lists it before reloading, and such a profile stays
  in the profile menu.

Neither erase touches the skill folders (§9.5): imported skills stay in
Loach's skills folder — delete them from **Agents & Skills → Skills → Open
folder**. Nor do they touch the built-in engine and its models, often several
GB: **Uninstall** in **Settings → Providers** removes those (§1.1).

Both erases, and an import, stop any reply or memory extraction still
running first, then compact the database file (`VACUUM`), so what was
deleted or replaced doesn't linger in `loach.db` and the file shrinks. An
export still being written holds that up until it's done.

---

## 15. Onboarding

A six-step wizard runs on first launch (and after a factory reset). Each
step writes its choice straight into settings, so dismissing partway through
still leaves the app in a consistent state.

1. **Welcome** — intro card, plus *Restore from backup* for users arriving
   from another install.
2. **Provider** — the **Built-in engine** (recommended, §1.1) or **Connect
   a provider**: Ollama, Anthropic, OpenAI, Google Gemini, or another
   OpenAI-compatible server (the key is optional for local servers). The
   built-in path says what it will download, from where, how large and into
   which folders before anything downloads, installs the engine with its
   progress shown, then lists recommended models; every failure
   offers **Connect a provider instead**. On a system that can't run the
   engine, its card says why. This is the only required step; the X / Esc
   on it, and on Welcome before it, routes through a "Skip setup?" confirm
   dialog. It sits second so a model download has the rest of the wizard to
   make progress, and Continue unlocks as soon as one starts.
3. **Features** — defaults for Global memories, Tell models the date, and
   Thinking (recommends OFF / ON / ON), plus the Default context length
   (starting at the app's own default). Committed on Skip as well as
   Continue.
4. **Tools** — Read links in messages, Run scripts and the in-process utility tools,
   which before
   this screen existed were discover-by-accident in Settings. The
   utilities open on a **Recommended** preset — everything on except the
   five only a developer asks for (hash, UUID, encode, IP/CIDR, regex),
   PDF, whose description is long enough to slow every message down, and
   Workspace files, which switches itself on when a chat gets a folder
   (§9.4) — and **All OFF / Recommended / All ON** buttons flip the set at
   once.
   Because the screen *shows* a selection, the write rules differ from
   Features: **Continue** commits the utilities exactly as displayed, while
   **Skip** writes only what was explicitly flipped, since skipping past is
   not consent to the recommended set. **Read links in messages** and **Run
   scripts** are exempt from both the preset and the default — each starts off and is
   only ever written when touched, one reaching the network and the other
   starting programs on your computer.
   MCP gets a row with no switch: it's described here but configured in
   Settings.
5. **Prompt** — the global *Custom instructions* textarea.
6. **Final** — closes the wizard, lands the user in a fresh chat with the
   model dropdown auto-opened so they can pick a model immediately.

The wizard does not ask for a display name. `{{USER_NAME}}` still resolves
from Settings → General, which also puts the name in the new-chat greeting;
it just isn't collected up front.

### 15.1 Choosing a model

Once the built-in engine is installed, or when Ollama is running but has no
models, the step lists the recommended models of **Add model** (§6.1) by
family, each with its quantization, its download size and a link to its page.
Ollama's list also has a box for any other tag.

No provider path pins a default model silently. A download started here
becomes the default; a built-in engine or Ollama that already has models
shows a picker of them, without its embedding models, which can't chat; the
API paths rank the server's catalog so a chat model leads (the preset's
recommended model first — §1.3, §1.4 — and an embedding or audio model never)
and show the pick in the same picker. Looking at the built-in engine or Ollama
leaves a default already set on another provider as it is.

### 15.2 Downloads that outlive the wizard

Pulls started here keep running while the user finishes setup, so the
download is surfaced the whole way:

- A progress strip pinned to the bottom of every remaining wizard step, with
  pause and stop buttons per download (both the built-in engine and Ollama
  keep what they already fetched, so a re-pull resumes from it).
- The final screen swaps "You're all set" for "Setup complete / still
  downloading" rather than claiming readiness it doesn't have — or, when
  the download failed or was cancelled and no model is installed, for "Your
  download didn't finish", with **Finish anyway** and **Pick a model**.
- `ModelDownloadBanner` above the composer in the chat itself.
- `sendUserMessage` refuses a send against a still-downloading model with
  "<tag> is still downloading (43%)" (and "Resume the download" for a paused
  one). Without it the provider answers that the model doesn't exist — a
  wrong and unactionable first impression.

### 15.3 When Ollama isn't reachable

The step offers **Start Ollama** (the same `ollama_start` command the chat
header uses) before suggesting a download, since "installed but not running"
and "not installed" look identical from a failed probe — the error from a
failed start is what tells them apart. It also re-probes every 3 s in the
background, so a user who leaves to install Ollama returns to a green panel
instead of a stale warning they have to know to dismiss.

---

## 16. Custom instructions and template variables

The **Custom instructions** textarea in **Settings → Chats** is applied
as the system prompt of every new chat (Spaces and per-chat overrides win
when set). Supported template variables — usable anywhere a prompt is
authored (custom instructions, Space instructions, snippets, per-chat,
agents):

- `{{USER_NAME}}` — the name from **Settings → General**.
- `{{CURRENT_DATE}}` — `YYYY-MM-DD`.
- `{{CURRENT_TIME}}` — `HH:MM` (24-hour, local).
- `{{CURRENT_WEEKDAY}}` — `Monday`, `Tuesday`, …
- `{{CURRENT_DATETIME}}` — `YYYY-MM-DD HH:MM`.
- `{{CURRENT_TIMEZONE}}` — IANA zone (e.g. `Europe/Warsaw`) with a UTC
  offset fallback for very old WebViews.

### 16.1 Tell models the date

When **Settings → Chats → Tell models the date** is on, Loach prepends a
short preamble with the current date, weekday and timezone (not the time)
to every system prompt if the prompt doesn't already use a
`{{CURRENT_*}}` placeholder. Authors who need the values inline — the time
included — drop the placeholders in directly; everyone else gets the auto
preamble. Under **Custom instructions**, an expandable **"Template
variables"** cheat sheet lists all of these placeholders, the five
`{{CURRENT_*}}` ones with an example value.

---

## 17. Default model preferences

**Settings → Chats → Default model** controls which model new chats land
in. Three modes:

- **Use most recent** (default) — the model you last switched a chat to
  or started one on (from the Models page, a snippet or a search result).
  A Space's pinned model doesn't count.
- **Pin to a connection** — **Use last <connection> model** (one entry per
  connection): the model of your most recently active chat on that
  connection, skipping models you've since deleted. With no chat on it yet,
  its recommended model (§1.3, §1.4), else its first chat model.
- **A specific model** — pick one from the per-connection lists in the same
  menu to always start there.

Adding a connection, or saving its key, makes its recommended model the
default only while **Use most recent** has none yet; a default you already
have never changes. Onboarding sets it from the model you download or the
connection you verify.

**Preload on startup** (**Settings → Local models**; off by default, for
models on this computer): on app launch Loach loads the resolved default
model into memory ahead of your first real prompt — not before the app lock
is answered. Pins graphics memory even if you open Loach just to read old
chats, so the toggle is opt-in. It's greyed out while the default model's
connection is switched off, or the built-in engine is uninstalled.

**Keep models loaded** (**Settings → Local models**) — how long a model stays in
memory after a reply: **5 min** (shown by default), **30 min**, **1 hour** or
**Always**. The built-in engine unloads it after that; for Ollama, until you
pick an option Loach sends nothing and the daemon's own `OLLAMA_KEEP_ALIVE`
(or Ollama's 5-minute default) applies, and once you pick one — 5 min
included — it's sent as `keep_alive` with every request, so it overrides
`OLLAMA_KEEP_ALIVE`. Quitting Loach unloads the built-in engine's models
whatever this says, but not Ollama's.

---

## 18. Updates

In-app updater for the Tauri-supported install formats:

- **Windows NSIS** — passive install of the downloaded signed
  `-setup.exe` after a click on **Install update**.
- **Linux AppImage** — same path; in-place replacement.
- **Linux `.deb` / `.rpm`** — the signed package is downloaded and handed
  to `dpkg -i` / `rpm -U` through a `pkexec` prompt (falling back to
  zenity / kdialog + `sudo`), so the package database stays consistent
  instead of a package install being silently overwritten. Package
  installs are recognised by a marker the bundler patches into the binary
  at build time (an AppImage by the variable its runtime sets), and the
  same check gates the panel — dev builds and `cargo run` report
  unsupported. There's no apt/yum repository, so `apt upgrade`
  still won't see new versions; updates are in-app only.
- **macOS `.app`** — in-place replacement of the application bundle from
  the downloaded `.app.tar.gz`. Works even though the build isn't
  Apple-notarized: the updater's integrity check uses our own Ed25519
  signature, separate from Apple notarization.

**Auto-check for updates** — off by default. Switch it on in **Settings →
About** and Loach asks the release server once per launch whether a newer
version exists. If one does, an **Update available** dialog opens with the
current and new version numbers, that release's notes, and **Update now** /
**Later**; nothing is downloaded or installed until you pick Update now.
The manual **Check for updates** button in the same panel works whether or
not the auto-check is on. On an install the updater can't patch, the panel
shows neither control — just a note to download the release manually and an
**Open releases** button.

One historical gap: installs from **v1.2.3 or earlier** on `.deb` / `.rpm`
hide the Updates panel entirely, because that build's gate looked for an
AppImage environment variable. Those users need one manual download of a
newer build before in-app updates reach them.

**What's new** — every release includes a markdown notes file that
populates both the GitHub release body and the in-app **Updates** panel
when an upgrade is available.

Cryptographically signed with the Tauri updater's Ed25519 keys; signature
verification happens before the binary is replaced.

---

## 19. Storage and privacy posture

- **Everything except API keys and the app-lock hash and hint lives in a
  local SQLite database** under the user's app-data directory (apart from the
  built-in engine and its models, in the local app-data folder — on Windows
  `%LOCALAPPDATA%`, never the roaming profile — and never exported; scratch
  files written for the canvas's **VS Code**
  button; skills, which are folders — Loach's own `skills` folder next to
  the database and `~/.agents/skills` (§9.5); code `run_script` saves to a
  temporary folder for the run (§9.6); layout preferences and references
  to memory turns waiting for
  extraction (§3.3), kept in the web view's local storage; and the
  app lock's non-secret marker, failed-attempt count and auto-lock settings,
  with Internet cutoff —
  `app_lock.json`, `app_lock_attempts.json` and `auto_lock.json` next to the
  database, §13). Foreign
  keys are enforced in normal use; restoring a backup checks message roles,
  MCP servers and setting keys (a chat naming an unknown provider is kept,
  and asks for a model on its next send), but skips foreign-key checks so
  older or partial backups still load — afterwards a chat pointing at a
  Space or folder the backup doesn't carry simply leaves it, and rows whose
  parent is missing are dropped.
- **API keys (one per connection), app-lock hash and hint** — OS credential
  store (Windows Credential Manager / Linux Secret Service / macOS Keychain
  via the `keyring` crate). An Anthropic connection set to use this
  computer's sign-in reads it from Anthropic's `ant` login or the
  environment instead, and Loach stores nothing for it.
- **The database isn't encrypted.** Everything in `loach.db` — chats,
  memories, the Library, Space uploads — is stored as plain text, and the
  app lock (§13) doesn't change that.
- **MCP credentials are not in the credential store.** A server's HTTP
  headers (an `Authorization` token, say) and a stdio server's environment
  variables are stored in the SQLite database like the rest of its
  configuration. They are scrubbed from exports (§9.2), but anyone who can
  read the app-data directory can read them.
- **No telemetry** — Loach makes no outbound network requests beyond
  the providers the user configures (an embedding model for the Library
  included — §4.5), the built-in engine's downloads (below), the optional URL
  fetches the user triggers (Library links included), the MCP servers the
  user wires up, and the in-app updater check against the GitHub releases
  endpoint. A script you allow
  to run (§9.5, §9.6) can do anything you can, network included, and voice
  dictation (§2.2) uses the system's speech recognition, which on some
  systems is an online service. **Internet cutoff** (§13.5) blocks all of
  these.
- **The built-in engine** (§1.1) downloads only when you ask: the engine
  and its llama.cpp build from GitHub when you press **Install** (or
  **Update the engine**), and models from Hugging Face when you download
  one. Every download is checked against a checksum before use. The rest of
  the time it runs offline: it doesn't check for updates or contact anyone
  when it starts or loads a model, its telemetry and network broadcast are
  off, and it never sends prompts or replies anywhere. It accepts
  connections only from this computer (loopback), on a port and with keys
  that change every launch, and its model servers refuse requests from web
  pages. On Windows it also holds two UDP sockets, one of them bound to all
  network addresses: its WebSocket library (libwebsockets) uses the pair
  only to wake its own event loop, sending one-byte messages from one to
  the other over loopback, and never reads from the network through them.
  Windows Firewall doesn't ask about them.
- **Anthropic** requests go to `api.anthropic.com` (or to
  `ANTHROPIC_BASE_URL` when the connection uses this computer's sign-in and
  that's set). Anthropic's SDK adds headers naming the operating system,
  the processor architecture and the Rust version.
- **CSP is locked down** — no remote scripts, no inline scripts, no eval.
  The Tauri global is disabled; the renderer talks to the backend only
  through registered commands. The one place inline scripts run is the
  canvas's HTML preview (§11), and only inside its sandboxed frame, which
  has its own policy: nothing it loads comes from outside the page, and it
  can't reach the network (but for one gap with scripts on, on macOS and
  Linux, §11) or Loach's commands.
- **File I/O is backend-owned** — every save dialog, the Data import
  dialog, the workspace folder picker (§9.4), and the actual read / write
  happen in Rust. The renderer can't pick a path itself (it only learns
  where a backup landed after the write), so a compromised UI cannot read
  or overwrite arbitrary files through them. Scripts are the exception
  (next point).
- **Starting an MCP server is backend-gated** — a stdio MCP server's
  command line is confirmed in a native OS dialog before it can start
  (§9.2), and every MCP tool call asks in the chat before it runs unless
  you opted that server or tool out. The in-chat approval cards guard
  against what the model asks for; they're answered in the app window, so
  for MCP servers the native dialog is the barrier against a compromised
  UI, not the cards. Scripts (§9.5, §9.6) have no such barrier: their
  switches and their approval card are all in the app window, so a
  compromised UI could run one — one more reason **Run scripts** and
  **Let skills run scripts** start off.

---

## 20. Keyboard reference

Press `Cmd/Ctrl + /` to open an in-app cheat sheet of the eleven app-wide
shortcuts (the first eleven below) and Writer's `Cmd/Ctrl + J`, grouped into
Navigation, Chat, Writer, Layout, Security and Help; the composer and palette keys after them aren't in it.
The dialog reads the same table as the shortcut handler, so the keys listed
there are the keys the app actually listens for (`Cmd/Ctrl + K` is handled
by the search palette's own listener). The app-wide shortcuts are off
while onboarding, Private Chat or a dialog (the search palette included) is
open — except `Cmd/Ctrl + Shift + L` — and while the lock screen is up or
Loach is still checking at launch whether there is one. On keyboard
layouts without Latin letters (Cyrillic, Greek) a shortcut follows the
key's position, and `Cmd/Ctrl + /` works where `/` itself needs Shift
(German, French, Nordic layouts).

- `Cmd/Ctrl + K` — global search palette.
- `Cmd/Ctrl + N` — start a new chat.
- `Alt + ←` and `Alt + →` (`Cmd + [` and `Cmd + ]` on macOS), or a mouse's
  back and forward buttons — go back to the page visited before this one, or
  forward again: a chat, a Space, a model's settings, a dataset, a document or
  a section. Pages deleted since are passed over, and the list starts afresh
  when Loach does. In Writer's editor on macOS, `Cmd + [` and `Cmd + ]` indent
  instead.
- `Cmd/Ctrl + F` — find within the current chat transcript.
- `Cmd/Ctrl + U` — attach files to the current chat (opens the file picker).
- `Cmd/Ctrl + Shift + Backspace` (or `Delete`) — delete the current chat,
  after a confirmation — only while that chat is on screen, never from
  behind another page (a Space, a model, the Library).
- `Cmd/Ctrl + Shift + S` — show / hide the left sidebar.
- `Cmd/Ctrl + Shift + P` — show / hide the parameters panel (beside an open
  chat).
- `Cmd/Ctrl + Shift + L` — lock Loach now (when an app lock is configured;
  see §13.4).
- `Cmd/Ctrl + /` — open the keyboard-shortcuts cheat sheet.
- `/` (start of the composer) — open the slash-command palette.
- `#` (in the composer) — pick a Library source to attach (§4.3); `Tab`
  attaches the highlighted one, as does `Enter` after moving with the arrow
  keys.
- `@` (in the composer) — pick an agent for the chat (§7.1), with the same
  keys as `#`.
- `Enter` — send the composer; in the command palette, complete the
  highlighted command (or run it once fully typed); in the search palette,
  open the highlighted result; in the in-chat finder, jump to the next match
  (`Shift + Enter` for the previous one).
- `Shift + Enter` — newline in the composer.
- `Enter` / `Cmd/Ctrl + Enter` in a create or edit dialog (snippet, Space,
  Library text, variable) — `Enter` in a one-line field, or `Cmd/Ctrl +
  Enter` in a multi-line one, saves once the form is complete; before
  that it moves to the field still to fill.
- `Tab` — in the command palette, complete the highlighted command.
- `Esc` — clear the search palette's query (a second press closes it),
  close the command palette, the `#` or `@` picker or the in-chat finder,
  dismiss menus and dialogs, exit onboarding (with confirm on the welcome
  and provider steps).
- Up / Down inside the search or command palette — move the active entry;
  in the in-chat finder, step through matches.
- In a Writer document (§23): `Cmd/Ctrl + J` goes to the ask bar, `Cmd/Ctrl +
  Enter` accepts the change at the cursor or goes to the next one, `Esc`
  discards it or stops the model, `Cmd/Ctrl + F` finds and replaces, in text
  `Tab` at the end of a paragraph finishes the sentence and `Cmd/Ctrl + B` and
  `Cmd/Ctrl + I` make it bold and italic, and in code
  `Cmd/Ctrl + /` comments a line out instead of opening the cheat sheet.

---

## 21. Platform support

- **Windows 10/11 x86_64** — NSIS installer, in-app updater. The window
  runs on the Microsoft Edge WebView2 runtime, part of Windows 11; the
  installer fetches it when it's missing.
- **Linux x86_64** — AppImage, `.deb`, and `.rpm`, all three with the
  in-app updater (§18). Built against **glibc 2.35**, so Ubuntu 22.04 and
  Debian 12 are the oldest supported distributions.
- **macOS 11+ Apple Silicon, with Safari 16.4 or later** — `.dmg` install
  plus a `.app` bundle, with in-app updater. Loach's window runs on the
  system's WebKit, which follows the installed Safari rather than the macOS
  version, and the Markdown renderer needs Safari 16.4's JavaScript — a Big
  Sur or Monterey Mac still on Safari 14 or 15 has to update Safari first.
  The build is **not Apple-notarized** (we don't subscribe to the Apple
  Developer Program), so first launch requires a one-time Gatekeeper
  bypass — see the README "Install on macOS" section. Intel Macs are not
  supported.

**The built-in engine** (§1.1) runs on Windows x86_64, on Linux x86_64 with
glibc 2.38 or newer, OpenSSL 3 and libdrm (Ubuntu 24.04, Debian 13 and
Fedora 39 or newer; Fedora 45 and newer need the `openssl3-libs` package —
on Ubuntu 22.04 or Debian 12 Loach runs, but offers the other providers
instead), and on Apple Silicon Macs.

Loach runs as a single instance: launching it again (the Start menu, a
desktop file, a double click on the app) brings the running window
forward — out of the tray too — instead of starting a second copy over the
same database.

System requirements depend on the local model you pick (Loach itself is
small — a few hundred megabytes resident). For models on this computer, the
built-in engine uses an NVIDIA GPU through CUDA, other GPUs through Vulkan
(Metal on a Mac), or the CPU. A model runs best when it fits the GPU's
memory; what doesn't fit runs from RAM, slower. Ollama's own GPU requirements
apply when running models there.

---

## 22. Routines

A routine is a saved prompt that Loach sends on a schedule: a news briefing
at 08:00 on weekdays, a check of a web page every six hours, a sweep of a
project's TODO notes on Mondays. Open them from **More → Routines** in the
sidebar, or with `/routine`.

Routines run on this computer, while Loach is open. Loach doesn't wake a
sleeping computer or start itself.

### 22.1 Making one

Press **New routine**, or start from one of the eight templates: **Morning
briefing**, **Research tracker**, **Page watch**, **Project TODO sweep**,
**Language practice**, **Weekly reflection**, **Inbox triage** and **Blank
routine**. A template says what it needs (web search, a project folder, an
MCP server), and a need that isn't set up links to its settings. The editor
has four pages, and a fifth once the routine is saved:

- **Prompt** — the name, the icon and what to send. `{{LAST_RUN}}` becomes
  the date and time of the last successful run, and `{{CURRENT_DATE}}` and
  `{{CURRENT_TIME}}` the run's own. `{{USER_NAME}}` and your snippets' static
  variables (§5.1) are filled in too. Nobody is there to ask during a run, so
  a placeholder without a value is sent as written.
- **Schedule** — at set times (up to twelve a day, on the days you pick),
  every 15 minutes to 24 hours, once, or only by hand. Times are local, and
  stay local when the clocks change or you travel.
- **Run as** — the model, and optionally an agent (§7.1), a Space (§3),
  Thinking and a project folder (§9.4).
- **Behaviour** — a new chat for each run or one chat that every run adds
  to, how many run chats to keep, what happens to tools that need approval,
  when to notify you, and the time limit (15 minutes unless you change it).
- **Runs** — what happened each time it ran, or didn't, how long it took,
  and a link to the run's chat.

The **⋯** menu in a card's corner has **Run now**, **Edit**, **Runs**,
**Duplicate** and **Delete**, and its switch turns the routine off. **Pause all** holds every
routine until you press **Resume**.

### 22.2 What a run does

- Each run is an ordinary chat that you can read and carry on. New ones are
  filed in a folder named after the routine, under **Routines** in the chat
  list (§2.5). Past the number you keep (20 by default), older ones are
  archived, not deleted. Pinned chats and those you replied in stay.
- When every run adds to one chat, that chat takes what the routine says
  under **Run as** at each run, so a change there reaches it, and a change
  made in the chat itself lasts until the next run. Its project folder
  changes, or goes, as soon as you change or remove the routine's. Once its
  messages fill half the model's context window, or about 30,000 tokens, the
  older runs are summarised before the next one, as **Compact context** does
  (§2.10); if that fails, the run goes ahead with the whole chat.
- Runs share the queue with your own chats (§2.4). One that comes due while
  a reply is being written waits for it.
- **Tools that need approval** are skipped by default: the call is refused,
  the model carries on without it, and the run is marked **Needs
  attention**. Set to **Wait for me**, the usual approval card appears and
  counts as refused after 10 minutes. No setting approves a call for you.
  The model can't ask you questions during a run.
- A run still going at its time limit is stopped and marked **Timed out**.
  The limit counts from when its reply starts, not while it waits.
- If the agent or Space a routine uses was deleted, its runs fail and say
  so. Pick another one, or none, under **Run as**.

### 22.3 Closed, asleep or locked

- **Missed runs.** If Loach was closed, the computer asleep or routines
  paused at the scheduled time, the routine runs once when Loach is back,
  however many times it missed. It looks back a week at most. Set **If Loach
  wasn't running** to **Skip it** to leave missed runs out. A one-time routine
  whose time has already passed because you changed time zones counts as
  missed too.
- **Closing the window** quits Loach on Windows and Linux, and routines stop.
  **Settings → General → Keep running when closed** hides it in the tray
  instead, and routines keep running. The Routines page offers this too. It
  needs a desktop with a tray: GNOME has none without its AppIndicator
  extension, and closing quits there either way. On macOS closing the window
  only hides it; on macOS 13 and older, the system may pause routines a few
  minutes after the window is closed or minimized, until you bring it back.
- **App lock** (§13). Nothing runs between launch and the first unlock.
  If Loach locks later, routines keep running behind the lock screen.

### 22.4 Notifications

A system notification can tell you how a run ended: always, only on problems
(the default) or never. It also tells you when a run is waiting for your
approval, unless you chose never. With an app lock set, notifications name
neither the routine nor what happened. Clicking one opens the run's chat on
Linux; on Windows that works only while the banner is still on screen. The
tray icon's **Routines** entry opens the page.

### 22.5 Backups

Exports carry routines but not their run history or project folders (§14).
After an import, a routine stays switched on only if this computer already
had the same one on, without a project folder. The rest come back switched
off, and Loach lists them, so a backup from somewhere else can't start
sending prompts by itself and two computers don't both run the same routine.
Nothing that came due before the import runs.

---

## 23. Writer

A page for writing text or code, with a model that helps when you ask it to.
Open it from **More → Writer** in the sidebar. What a model writes never goes
straight into your text: it's shown as a change that you accept or discard.

### 23.1 Documents

- **New document** starts an empty **Text** or **Code** document, or opens a
  file: text, code, PDF or Word (their text only). The file on disk isn't
  changed.
- Documents are **saved as you type**. The top of the page says **Saved**, or
  **Not saved** with a way to try again.
- A document is called what its first line says until it has a title. Give it
  one yourself, or the model does: once you pause for a few seconds, or leave
  the document. A text that starts with a main heading (`# …`), or is one
  short line, keeps that as its name. A title you set is never replaced. A
  cloud model, Ollama's own cloud models included, names only documents you've
  asked it about since Loach started, so nothing is sent to a provider just for
  a title. **Settings → Chats → Name chats and documents automatically** turns
  this off.
- The list shows the last one written in first, and searches by title. It can
  also rename, duplicate, export and delete a document.
- **Version history** (`⋯` menu) keeps a copy of the text before every change
  of the model's that you accept, and every 10 minutes while you write. A
  sentence finished with **Tab** makes none. The last 50 are kept, and any of
  them can be restored.
- A document holds up to **500,000 characters**.

### 23.2 The editor

- **Text** is Markdown, styled as you type: large headings, real bold, dimmed
  marks. **Code** has highlighting, line numbers and indentation for its
  language, picked at the bottom right.
- **The toolbar** above a text has undo and redo, the text style (**Text** or
  **Heading 1** to **3**), bold, italic, strikethrough, inline code, links,
  bulleted, numbered and check lists, and quotes. A button shows when it's on
  at the cursor, and a second press takes the formatting off again. With
  nothing selected, bold and the like go on the word the cursor is in, or on
  what you type next. In a code block only undo, redo and quote work, and a
  code document has only undo and redo.
- **Find and replace** with `Cmd/Ctrl + F`, word (or line) and character
  counts, and the system's spell check in text.
- **Preview** shows Markdown with its math, or an HTML page in the canvas's
  sandbox, with its scripts off until you press **Run scripts** (§11).

### 23.3 Asking a model

The model is picked at the top of the page, for all documents. Until you pick
one, it's the model a new chat starts on.

- **Select text** and a menu offers **Improve**, **Fix spelling & grammar**,
  **Shorten**, **Expand**, **Tone** and **Translate**, or in code **Fix**,
  **Simplify** and **Add comments**.
- **The ask bar** at the bottom (`Cmd/Ctrl + J`) takes your own instruction.
  Beside it is what it will work on: the **Selection**, **This section** (from
  the heading above the cursor to the next one), or **At cursor**, where it
  writes something new. **Continue writing** goes on from the cursor.
- **Tab** at the end of a paragraph (text only) finishes the sentence, or
  writes the next one after a full stop. It's shown in grey: **Tab** again
  keeps it. `Esc`, moving the cursor or typing something else drops it, and
  typing what it says leaves the rest there. In lists, tables and code Tab
  indents, and inside a paragraph it does nothing. The model makes up what it
  can't know, such as reasons, so read it first.
- **Suggestions while typing** do the same without the first Tab: pause for
  half a second in a sentence of three words or more, at the end of a
  paragraph. They're off until you turn on **Settings → Chats → Suggest while
  typing in Writer**, and only come from a model on Ollama or the built-in
  engine, never from a cloud one. The model works at every such pause. On a
  graphics card that takes about half a second, on the processor several.
- **Proofread** (`⋯` menu, text only) goes through the whole document for
  spelling mistakes, a paragraph at a time, while you go on writing.
- Every result is marked in place, old words struck through and new ones
  highlighted, with **Accept**, **Discard** and **Try again**. A section or a
  long selection can get several changes. Each is decided on by itself, or all
  of them with **Accept all**, which one undo takes back. A change whose place
  in the text can't be found is listed with its text to copy.
- **About this document** (`⋯` menu) is a note sent with every request, such as
  "for new customers, friendly, British English".

A small model can miss a place when it's asked to change something everywhere,
such as a name. Find and replace doesn't.

The model gets the document (or only the section or paragraph it works on),
the instruction and the note. It doesn't get your custom instructions,
memories, agents, tones or Library, and it has no tools. With a model that
runs elsewhere, that text goes to its provider, as a chat's does. A suggestion
while typing takes only the text around the cursor. As Tab is easily pressed
out of habit, it works with such a model only in documents you've asked it
about since Loach started. One request runs at a time. With a model on this
computer it waits for a chat's reply or an Arena round to finish, and routines
wait for it.

### 23.4 Moving text in and out

- **Open in Writer** is in a message's `…` menu, an Arena reply's (§24)
  included, on a reply's code blocks, in the code canvas (§11) and on a Library
  text. It makes a new document. The original
  stays as it was, and the two aren't linked. Private Chat (§2.8) doesn't have
  it.
- **Discuss in chat** (`⋯` menu) starts a new chat with the document attached,
  as it is now. As with any attached file, only the first 200,000 characters
  go in.
- **Save to Library** (`⋯` menu) puts a copy in the Library: text under
  **Texts**, code under **Files**. One longer than 200,000 characters is cut,
  and Loach says so. Saving again after a change adds a second copy.
- **Copy text** and **Export…** take the text elsewhere.

### 23.5 Backups

Exports carry the documents and their notes, not their earlier versions (§14).
Both erases remove all of it. Each profile has its own documents.

---

## 24. Arena

Two chats side by side under one message box, to compare replies: two models,
or one model set up two ways. Open it from **More → Arena** in the sidebar.

### 24.1 Comparing

- Pick a model for **A** and one for **B**, then write once: the message, and
  any files attached to it, goes to both. Each side carries on its own
  conversation and sees only its own earlier replies.
- Each side has a **Parameters** tab with its own instructions and generation
  parameters (§8). Until you change them, they are what a new chat with that
  model starts on (§6.2).
- Under each reply are its model, the time to its first token, its length, its
  speed and how long it took.
- **Take turns** answers one side at a time, so two local models don't compete
  for the GPU and their speeds compare. It's on by default when both sides are
  local.
- **Blind** shuffles the sides when you send the first message and hides the
  models until you vote or press **Reveal models**. It can be changed only
  before a comparison starts.
- After each round, vote **A is better**, **Tie** or **B is better**; the
  header keeps the count for this comparison.

What's compared is the model itself: a side gets no custom instructions,
memory, Library sources, agent or tools.

### 24.2 Keeping what you get

- A reply's `…` menu has **Copy message**, **Save to Library** (§4), **Open in
  Writer** (§23.4) and **Save as Snippet** (§5).
- **Continue as a chat**, at the top of each side, copies its conversation,
  model, instructions and parameters into a new chat. It waits until a blind
  comparison is revealed.
- **New comparison** clears both conversations and the votes, and keeps the
  models and settings. Arena is never saved: closing Loach clears all of it.
