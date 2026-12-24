# Loach — Troubleshooting

Common problems and how to fix them. Each entry follows the same shape:
a short description of what you're seeing, then what to do about it.

If your problem isn't here, the app version and a description of the steps
that reproduce it are usually enough to file a useful bug report.

---

## 1. Providers and connections

### The built-in engine won't install

**Problem.** **Install** on the built-in engine (in onboarding, or on its
card in **Settings → Providers**) stops with an error.

**Solution.** The setup names what went wrong; each case has its own fix,
and **Connect a provider instead** is always there.

- **Couldn't download the engine** — no internet connection, or GitHub
  couldn't be reached. Check the connection (and any proxy or firewall
  that blocks `github.com`), then **Try again**.
- **The download didn't match what Loach expects** — nothing was
  installed. Try again; if it keeps happening, something on the network
  (a proxy that rewrites downloads) is changing the files.
- **Something blocked the engine** — security software stopped or
  quarantined it. Allow the engine folder the setup names (on Windows,
  `%LOCALAPPDATA%\dev.loach.app\engine`), then try again.
- **The engine couldn't open a local port** — another program holds the
  ports it tried. Try again in a moment, or restart Loach.
- **Not enough disk space** — free up space on that drive. The llama.cpp
  build for an NVIDIA GPU is about 500–640 MB, before any model.

Cancelling partway is safe: nothing is left half-installed. A cancel or a
failure during the llama.cpp step leaves the engine installed, and its card
offers **Finish setting up**. After an update, built-in models need that
step before they reply again.

### "This computer can't run the built-in engine"

**Problem.** Onboarding's **Built-in engine** card is greyed out, or the
setup shows this message with a reason.

**Solution.** On Linux the engine needs glibc 2.38 or newer, OpenSSL 3 and
libdrm: Ubuntu 24.04, Debian 13, Fedora 39 or newer. The reason names what's
missing:

- **glibc** or **a newer C++ runtime** — the distribution is too old
  (Ubuntu 22.04, Debian 12, RHEL 9 and their derivatives). Use Ollama or an
  API provider there.
- **OpenSSL 3** — on Fedora 45 and newer, install `openssl3-libs`
  (`sudo dnf install openssl3-libs`), then press **Try again** (or
  **Install**).
- **libdrm** — install `libdrm` (`libdrm-amdgpu1` on Debian and Ubuntu).

The built-in engine isn't available on Intel Macs, Windows on ARM or Linux
on ARM.

### The built-in engine stopped after an error

**Problem.** Its card in **Settings → Providers** reads **Stopped after an
error**, or replies fail with "The built-in engine stopped answering".

**Solution.** The engine restarts by itself after a crash, three times; after
that it waits for you. Press **Start** on its card. **Open logs** opens the
folder with `lemond.log`, which says why it stopped — include the end of it
in a bug report. A model that doesn't fit in memory is a common cause:
pick a smaller one, or a smaller context length.

### Ollama is installed but Loach can't see it

**Problem.** **Test connection** in **Settings → Providers** says
**Connection failed**, the model picker lists Ollama as **Not running**, or
the model dropdown is empty even though `ollama list` works in a terminal.

**Solution.**

1. Make sure Ollama is running. If it's installed on this computer, click
   **Start Ollama** in the model picker, or turn on **Auto-launch Ollama** in
   **Settings → Providers** so Loach starts it each time it opens.
   Otherwise: on Windows, the Ollama tray icon needs to be active; on Linux,
   the `ollama` service must be started; on macOS, launch the Ollama
   menu-bar app or run `ollama serve` from a terminal.
2. Open **Settings → Providers** and check the **Ollama base URL**.
   The default is `http://localhost:11434`. If you run Ollama on another
   machine or a custom port, change it here.
3. Click **Refresh** in the Models tab. The list re-queries Ollama's
   `/api/tags` endpoint.
4. If Ollama runs on another host, make sure its firewall allows inbound
   connections on the chosen port and that `OLLAMA_HOST=0.0.0.0` is set on
   the server side (Ollama binds to localhost by default).

### An API connection says "invalid key" or returns 401

**Problem.** You added a key to an OpenAI-compatible connection (OpenAI,
Gemini, OpenRouter, …) but every request fails with 401.

**Solution.**

1. Re-enter the key on that connection's card in **Settings → Providers**
   (each connection has its own).
   Keys are stored in the operating system's credential store, not on
   disk. Leading and trailing spaces are trimmed before saving, so a
   sloppy copy-paste isn't the problem — a truncated one can be.
2. Confirm the key is active on your OpenAI dashboard and has not been
   rotated.
3. If you're using a custom OpenAI-compatible endpoint (vLLM, LM Studio,
   LiteLLM, OpenRouter, Groq), make sure the **API base URL** is the one
   its docs give — usually ending in `/v1` (LiteLLM's is
   `http://localhost:4000`; **Add a connection** fills in the common ones
   from its presets) — and that the endpoint accepts the same
   `Authorization: Bearer …` header the real OpenAI API uses.
4. A server on another machine reached over plain `http://` never gets the
   key: Loach only sends it over `https://`, or over `http://` to this
   computer, so it can't be read off the network. Put the server behind
   HTTPS, or turn off its key requirement if it's on a network you trust.
   When the server rejects the request for that reason, the error says so
   ("API key withheld because the base URL is http:// to another
   machine") rather than "API key invalid or expired".
5. Moving a connection to another server removes its key, so the old
   server's key never goes to the new one: paste in the new server's. A
   backup holds no API keys either, so after a restore each connection needs
   its key entered again. A connection with no key says so ("Loach has no
   API key for this connection") rather than "API key invalid or expired".

### A Gemini or OpenRouter connection lists no models

**Problem.** The connection is switched on, but no models appear and the
Models page shows no section for it.

**Solution.** A hosted preset (OpenAI, Google Gemini, OpenRouter) is asked
for its models only once it has a key — without one it could only answer
401. Save the key on its card; the models appear once it's stored.

### Anthropic says the credentials aren't accepted

**Problem.** Replies or **Test connection** on the Anthropic card fail with
"Anthropic didn't accept the credentials".

**Solution.**

1. With an API key: re-enter it on the Anthropic card in **Settings →
   Providers** (keys are created in the Claude Console), and check it
   hasn't been revoked or expired.
2. With **Use this computer's Anthropic sign-in**: run `ant auth login` in a
   terminal again (a sign-in expires), or check `ANTHROPIC_API_KEY` in the
   environment Loach starts in — an app started from the Start menu or the
   Dock doesn't see variables set only in a terminal. Then press **Test
   connection**.
3. "Anthropic's rate limit was reached" and "Anthropic is overloaded" are
   temporary. Loach waits up to a minute by itself, with a note beside the
   reply; when the reply ends with one of them, send again after the time it
   names.

### An API connection says the account is out of credit

**Problem.** Every request fails with "the account is out of credit or over
its spending limit", often on a new account.

**Solution.** The key works, but the provider won't run requests for it. Add
credit or raise the limit on the provider's billing page; waiting doesn't
help. Other errors quote the provider too, after "The server said": go by
that when the advice before it doesn't fit.

### Key won't save on Linux

**Problem.** Saving an API key throws an error, or when you reopen
Settings the key field shows the `sk-…` placeholder instead of
`•••••••• (stored)`. (The field itself is always blank — a saved key is
never shown back.)

**Solution.** Loach uses the system Secret Service to store secrets. On
minimal Linux installs (server-style, some tiling window managers) there is
no Secret Service running.

1. Install and start **gnome-keyring** or **KWallet** — whichever fits your
   desktop environment.
2. Make sure a login session is unlocked so the keyring is available to
   user processes.
3. Re-enter the key. Loach connects to the Secret Service again on each
   try, so a keyring that started after Loach is picked up without a
   restart; restart Loach if saving still fails.

### Models list shows no models

**Problem.** The built-in engine or Ollama is running but its list is empty.

**Solution.** You haven't downloaded any models yet. In the **Models** tab,
open **Add models** and download one from **Recommended for this machine**
(built-in engine), or type a tag under **From Ollama** (for example
`llama3.1:8b`), and wait for the download to finish. The list refreshes automatically.

---

## 2. Sending and receiving messages

### My new message is stuck on "waiting"

**Problem.** You sent a prompt in one chat but it shows a spinner without
streaming anything.

**Solution.** Loach runs **one generation at a time across all chats**.
If another chat is busy, your message is parked in a FIFO queue.

- Wait for the current generation to finish, or
- Open the chat that's waiting: its transcript shows a **Waiting for other
  chats to finish…** banner with **Respond now**. That cancels the current
  runner and starts yours.
- If nothing seems to be generating, the running chat may be waiting on a
  tool approval card. The banner then reads **Waiting for your approval of
  a tool call in "…"** and offers **Go to it** — answer the card there (see
  "The reply is stuck on 'Waiting for your approval…'").

### The reply stopped halfway and shows an error

**Problem.** A streaming reply errored, and the bubble ends with an italic
error line starting with ⚠.

**Solution.** Whatever streamed before the failure is kept — open the
message's `…` menu and use **Copy message** if you want to preserve it. To get a
full answer, send the same prompt again, or click **Regenerate** if it's
visible. The error line itself isn't sent back to the model with the rest
of the chat. If errors repeat, see the connection section above or the VRAM
section below.

### I see no "thinking" trace even though the model supports reasoning

**Problem.** A reasoning model is selected but no thinking block appears
above the answer.

**Solution.**

1. Open the **Parameters** sidebar and confirm the **Thinking** toggle is
   on for this chat.
2. Make sure the model actually advertises the `thinking` capability — when
   it doesn't, the Thinking row in the Parameters sidebar is disabled with
   "This model doesn't support a thinking step". Many tags of the same base
   model differ on this.
3. The Thinking toggle is **Ollama-only**. In a chat on an
   OpenAI-compatible provider it's disabled and reads off; a thinking block
   still appears there only if the server streams its reasoning as a
   separate `reasoning_content` or `reasoning` field (some DeepSeek, vLLM,
   llama.cpp and OpenRouter setups do, and so does Ollama's own `/v1`
   endpoint).

### A formula shows as raw TeX instead of rendering

**Problem.** The reply contains `\frac{a}{b}` or similar and you see the
source, not typeset math.

**Solution.** Which case it is:

- **Broken TeX renders as its own source** on purpose, with the parse
  error on hover — that keeps a half-typed formula quiet while it streams
  rather than flashing an error. Hover it to see what KaTeX objected to.
- **`$…$` didn't typeset.** Single dollars are treated as currency unless
  the span reads as math: it has to hug both delimiters, stay on one line
  and at most 200 characters, not follow a word character, and not be chased
  by a digit. "$5 and $10"
  and "US$5" stay prose by design. Ask the model for `$$…$$`, `\(…\)` or
  a ```` ```math ```` fence if you need the ambiguous case.
- **Nothing renders at all.** Math is on with no setting to find, so this
  is more likely a delimiter the model didn't emit — check the raw text
  via **Copy message**. Math inside backticks or a code fence (such as
  ```` ```latex ````) stays code on purpose; only ```` ```math ```` fences
  typeset.

### The metrics chip's numbers don't match my provider

**Problem.** The token count or tokens/sec under a reply doesn't line up
with what the backend or your provider's dashboard reports.

**Solution.** The chip appears once a reply finishes and counts
**completion tokens only**. Ollama reports the count itself; OpenAI-compatible
endpoints only do so when they honour Loach's request for a `usage` block —
older proxies ignore it, in which case Loach counts streamed chunks as an
approximation. The rate
falls back to wall-clock timing when the backend reports none, so it
includes any queueing or model-load time.

### Replies are off-topic, repetitive, or too short

**Problem.** The model is technically responding but the quality is poor.

**Solution.** Open the **Parameters** sidebar. **Temperature**, **Max
Tokens** and **Repeat Penalty** only appear in its **Advanced** view:

- Lower **Temperature** for more focused answers, raise it for more variety.
- Raise **Max Tokens** if the answer keeps cutting off — a reply that hit
  the limit ends with a "Cut off at the Max Tokens limit" line. A tool call
  it was still writing then, such as a long file, isn't run. On a
  thinking model the limit covers the reasoning too, so a long chain of
  thought can leave little room for the answer.
- A reply that ends with "Cut off: the context window is full" ran out of
  **Context Length** instead: the prompt and the reply share the window,
  and Max Tokens can't raise it. Every enabled tool's definition goes out
  with each request — with many of them on, they alone can take most of an
  8K window. Raise Context Length — on an OpenAI-compatible chat, raise the
  model's context length on its server instead, since the server decides
  it — or switch off the tools you don't use in **Settings → Tools**.
- Raise **Context Length** if the model is forgetting earlier turns. A
  longer context uses more VRAM.
- Increase **Repeat Penalty** (default 1.1; try up to 1.3) if the model
  loops. On an OpenAI-compatible chat Repeat Penalty is ignored — use
  **Frequency Penalty** for loops instead — and Context Length isn't sent
  to the server, which decides its own window; Loach still sizes Library
  sources, the context bar and how much earlier tool output a reply keeps
  by it, so set it to your model's window.
- Click **Reset to defaults** (or **Reset to model defaults**) below the
  sliders to discard per-chat overrides and fall back to the Space's and
  model's defaults.

### An HTML preview shows the page but nothing on it works

**Problem.** In the code canvas, buttons, games or animations in a
previewed page do nothing.

**Solution.** Previews open with the page's scripts off — markup and styles
only. Click **Run scripts** in the preview bar to turn them on for that
page; another code block, or an edit, starts off again. On macOS and Linux
a script that never ends freezes Loach until you quit it, because the
preview runs on the app's own thread there — only run pages you're willing
to restart for. If a page still misbehaves with scripts on, it may load a
library from the web: previews are offline, so a CDN `<script src>` never
arrives.

### No "Read aloud" in a reply's menu, or it says nothing

**Problem.** The reply's `…` menu has no **Read aloud**, the item is greyed
out, or it fails with a toast.

**Solution.**

- **Missing** — Read aloud uses the system's speech engine through the app's
  web view. Where the web view has none (some Linux builds of WebKitGTK),
  the item is hidden. On Linux, installing a speech engine and voices for
  your distribution may help.
- **Greyed out** — the reply is still streaming. Wait for it to finish.
- *Nothing to read aloud* — the reply is only code or formulas, which Read
  aloud skips.
- *Couldn't read aloud* — the system's speech engine reported an error.
  Check that your system has a voice installed for text-to-speech.

Reading stops when you switch chats, regenerate the reply or lock Loach.

---

## 3. Performance and VRAM

### Ollama crashes with "out of memory" or the model fails to load

**Problem.** A pull works, but the model fails to load or the reply fails
with "ran out of memory loading or running the model".

**Solution.**

1. Lower **Context Length** in the Parameters sidebar — a smaller context
   window uses dramatically less VRAM.
2. Set **GPU Layers** (Advanced view; blank means auto, 0 means CPU only)
   below the model's layer count to push more of it onto CPU/RAM at the
   cost of speed.
3. Pick a smaller quantization (for example `q4_K_M` instead of `q8_0`)
   or a smaller parameter size.

Loach 1.6 and earlier also had a **Low VRAM** toggle (and **Settings →
Features → Low VRAM mode**). It's gone because it only sent Ollama's
`low_vram` option, which Ollama releases since mid-2025 no longer read; the
steps above are what actually frees VRAM.

### Onboarding sized my machine wrong

**Problem.** The model recommendation calls a model too big (or too small)
for what your hardware actually manages, or names a constraint you don't
recognise.

**Solution.** The card names the number it used — "Based on 8.0 GB VRAM ·
NVIDIA GeForce RTX 4060 · 120 GB free on disk", or a RAM figure when
there's no usable GPU reading. Which one you get:

- **Windows** reads dedicated video memory directly, for any vendor.
- **Linux** reads `nvidia-smi` (under WSL, Windows' copy in
  `/usr/lib/wsl/lib`), then the amdgpu sysfs node. **Intel Arc
  isn't covered** and falls back to system RAM, which is usually more than
  the card holds — so the pick can overflow it. If Ollama runs on your Arc,
  choose a variant that fits its VRAM by hand.
- **macOS** deliberately uses system RAM: Apple Silicon shares it with the
  GPU, so a separate figure would double-count.
- Adapters under 1 GB — and any adapter that reports unified memory on
  Windows, or that amdgpu reports as an APU on Linux — are treated as
  integrated graphics and ignored, since they carve out system RAM the RAM
  path already counts.

Any probe that fails falls back to RAM. Nothing here restricts you — every
catalog entry stays pullable, and the custom-tag field takes any tag at
all. The badges are advice, except **Not enough disk space**, which does
disable that row's Pull button.

If a model marked **Runs slowly** feels fine in practice, that's the
expected direction of error for a rough estimate — Ollama publishes no
runtime memory figures to size against.

### The UI feels sluggish

**Problem.** Scrolling, typing, or window resizing is choppy.

**Solution.**

- In **Settings → Appearance**, switch the theme from **Aurora** to
  **Solid**. Aurora's heavily blurred gradient and translucent panels are
  heavy on weak GPUs.
- Long chats mount only their latest 50 messages; **Show earlier
  messages** mounts more. **Search in chat** and jumping to an old pinned
  response mount the messages around it instead. Switch to another chat and
  back to collapse them again.

### The first reply takes forever, even on a fast model

**Problem.** Sending the first prompt of the day takes 10+ seconds before
streaming starts; subsequent replies are instant.

**Solution.** Ollama loads the model into VRAM on first use. To preload at
launch, turn on **Preload on startup** under **Settings → General → Default
model** (available when the default model is an Ollama model). Only that
model is warmed, at the cost of pinning VRAM as soon as Loach opens, and it
stays loaded only as long as **Keep model loaded** allows (5 minutes by
default). Loach also starts loading a chat's Ollama or built-in engine model
as you click into the message box or begin typing, so the load usually
overlaps your typing; a prompt pasted and sent at once still waits for it.

### Making Ollama generate faster

**Problem.** Generation is slower than you'd expect, or you want to squeeze
more tokens/sec out of your hardware.

**Solution.** These are environment variables on the **Ollama server** (not
Loach settings) — set them where `ollama serve` runs, then restart it. As of
Ollama 0.5+:

- **`OLLAMA_FLASH_ATTENTION=1`** — enables flash attention, which lowers memory
  bandwidth and usually speeds up generation, especially at longer contexts.
  Newer builds enable it by default for some models on the new engine; setting
  it explicitly is harmless.
- **`OLLAMA_KV_CACHE_TYPE=q8_0`** — quantizes the KV cache to 8-bit, roughly
  halving its memory so you can run a bigger context (or a bigger model) in the
  same VRAM. Only takes effect **with flash attention enabled**. `q4_0` is
  smaller but lossier; `f16` (the default) is highest quality.
- **`OLLAMA_KEEP_ALIVE=30m`** (or `-1` for "until unloaded") — how long Ollama
  keeps a model resident after a request, so a reply after a pause skips the
  cold reload. Loach also exposes this under **Settings → Features → Keep
  model loaded** (5 min, 30 min, 1 hour, Always). Until you pick an option
  there, Loach sends nothing and this env default applies — even though the
  control already shows **5 min** highlighted. Once you click any option,
  it's sent with every request and overrides the env default, and there's
  no way back to "unset", so pick the one that matches your env var.
- **`OLLAMA_NUM_PARALLEL=1`** — caps concurrent requests per model. The default
  splits VRAM across parallel slots; pinning it to 1 gives a single chat the
  whole budget (and the largest usable context).
- **`OLLAMA_MAX_LOADED_MODELS=1`** — keeps only one model resident at a time.
  Useful on a single-GPU machine where a second model would evict the first or
  spill to system RAM.

Setting environment variables for Ollama: on Windows, use **System Properties →
Environment Variables** (or `setx OLLAMA_FLASH_ATTENTION 1`) and restart the
Ollama tray app. On Linux with systemd, `systemctl edit ollama` (add an
`[Service]` block of `Environment="OLLAMA_…=…"` lines) then
`systemctl restart ollama`. On macOS, `launchctl setenv OLLAMA_FLASH_ATTENTION 1`
and relaunch the Ollama app.

---

## 4. Attachments

### "… is larger than 20 MB" when dropping a file

**Problem.** The composer refuses the file with that message under the
input.

**Solution.** There's a **20 MB** cap per file. Split large logs, or paste
the relevant section as text instead.

### The PDF came in empty or with garbled text

**Problem.** The model says it can't see the document, even though you
attached a PDF.

**Solution.** Loach extracts text from PDFs, but **scanned PDFs** (image
pages with no text layer) have no text to extract. Run the PDF through an
OCR tool first, paste the relevant pages as plain text, or export the pages
as images and attach those to a vision-capable model.

A password-protected PDF doesn't attach at all: the composer shows
*Couldn't read <file>: …* under the input. Save a copy without the password
and attach that.

### The model can't read my Word document

**Problem.** A `.doc` file attached, but the model says it only knows the
file's name.

**Solution.** Only `.docx` is extracted, not legacy `.doc`. A `.doc` still
attaches, but as an opaque file the model is told about by name. Open the
file in Word or LibreOffice and **Save As → Word Document (.docx)**.

### A long document's chip says "truncated"

**Problem.** A long PDF or text file was attached, its chip carries a
**truncated** pill, and only part of it reached the model.

**Solution.** Per-file cap is **200,000 characters**; total inlined content
per message is **500,000 characters**, counting your prompt. Files past that
per-message budget are clipped or left out without a **truncated** pill —
only the model is told. Fetched pages go in after your files and only fill
the room left, so removing URLs doesn't make room for a file. Either:

- Trim the document to the parts you actually need, or
- Send several focused messages, each with a different excerpt.

### Images don't seem to be working

**Problem.** You attached a PNG/JPEG but the model can't describe it, or it
misses small text or detail in a screenshot.

**Solution.** The model needs **vision capability** — check the model's
page on the Ollama library or the capabilities line of `ollama show`.
Switch to a vision-capable model (Llava, Llama 3.2 Vision, GPT-4o, etc.)
and re-send.

If the model sees the image but misses fine detail, it may be the scaling:
images are scaled down before they're sent, to 1024 px on the longest side
by default (the original stays in your chat). Choose a larger size, or
**Original**, under **Images** in the chat's Parameters sidebar, under
**Image scaling** on a Space's **Settings** tab, or for every chat under
**Settings → Features → Image scaling** (Library images:
**Settings → Library → Images**). The most specific setting wins. Larger
images cost more tokens.

---

## 5. Web fetch and MCP

### Pasted URL is ignored

**Problem.** Your prompt has a link but the model only sees the bare URL,
not the page content.

**Solution.**

1. Web fetch is **off by default**. Turn it on in **Settings → Tools →
   Web fetch**.
2. Only `http://` and `https://` URLs are fetched.
3. Up to **5 URLs per message** are followed. Extras are ignored.
4. **Private Chat** never fetches URLs, whatever the setting says.

### The model can't use tools in Private Chat

**Problem.** A model that calls tools in regular chats says it has none in
Private Chat.

**Solution.** By design: Private Chat offers no tools at all — no MCP
servers, which could carry the conversation off your machine, and no
built-in tools, since the overlay has nowhere to show a call or a PDF one
makes. Use a regular chat for tool work.

### "Refusing to fetch …" for `localhost`, `192.168.x`, or my office VPN

**Problem.** Loach refuses to fetch an internal URL.

**Solution.** This is intentional. The SSRF guard rejects any URL whose
resolved IP lands on loopback, link-local, private RFC1918 ranges,
carrier-grade NAT (`100.64.0.0/10`, which Tailscale uses) or IPv6
unique-local addresses (`fc00::/7`), even if the hostname looks public but
resolves there via DNS. To share internal content with a model, copy the
page text and paste it into the chat instead.

### A URL fetch failed or came back cut short

**Problem.** The model is told a URL was attempted but no content came
back — the reply's tool-call block shows a red warning — or only part of
the page arrived.

**Solution.** Expand the tool-call block on the reply and open its
`web_fetch` entry to read the reason. A fetch fails on:

- **30 s total timeout** or **10 s connect timeout**,
- A non-2xx HTTP response,
- More than **10 redirects**,
- A DNS lookup failure or a TLS / certificate error,
- The rate limit of **60 URLs per 60 seconds**, shared across all chats and
  Library link adds and refreshes (*Web fetch rate limit hit (60 URLs / 60
  seconds). Try again shortly.*).

A body over the **5 MB cap** isn't a failure: the page is cut off at the
cap and the entry says "truncated by Loach" (so does a page whose
extracted text runs past ~12,000 characters).

Try the URL in a browser. If it works there but not in Loach, the page is
likely slow, large, or blocks non-browser user agents — or your network
only lets traffic out through a proxy. Web fetch, Library links and HTTP
MCP servers connect directly and never use a proxy (`HTTP(S)_PROXY` or the
system setting): a proxy looks the host up again itself, which would undo
the check above.

### MCP "Test connection" fails (HTTP)

**Problem.** An HTTP MCP server is configured but the test button reports
an error.

**Solution.**

1. Confirm the URL is the **Streamable-HTTP** endpoint. Loach does not
   support the legacy two-endpoint SSE transport. If the server is
   distributed as a command to run (`npx …`, `uvx …`), add it as a
   **Local process (stdio)** server instead.
2. If the server requires auth, open it in **Settings → MCP** and add an
   `Authorization: Bearer …` line under **Headers**.
3. Check that the response body fits under **4 MiB** — misconfigured
   servers that dump full schemas can exceed this. The error then reads
   *MCP server response exceeded 4194304 bytes*.
4. Per-request timeout is **30 s**.
5. Loach doesn't follow redirects. When the error says the server
   redirects to the same URL with (or without) a trailing `/`, change the
   server URL to match. For any other redirect the error names at most the
   other server's address, never the path (it can carry credentials) — look
   up the full endpoint URL in the server's docs.
6. Loach connects directly, never through a proxy — a server reachable
   only through one won't answer.
7. Chats reuse each server's tool list, and its last error, for about
   5 minutes, and the first message after that still gets the old one
   while Loach fetches a fresh list. If **Test connection** now works but
   a chat still reports
   the old error or misses a new tool, save the server in **Settings →
   MCP** (or switch it off and on) to refresh straight away.

### A local (stdio) MCP server won't start

**Problem.** **Test connection** on a stdio server fails, or a chat shows
an error for it, with "couldn't start", "exited before replying", or a
timeout. (Saving doesn't start the server — it first runs when you test
it, with **Test connection** or `/tools`, when you start typing in a chat's
composer, or when you send a message with it enabled.)

**Solution.**

1. Use **Test connection** in **Settings → MCP**: when the server
   process exits, it quotes the last lines the server wrote to stderr
   (`npm ERR! 404`, a Python traceback, "command not found"). That is
   usually the whole answer. An error in a chat stops short of the stderr,
   which can print anything — keys included — and would otherwise be sent
   to the model and saved with the chat. A timeout doesn't include stderr
   either; run the command in a terminal to see what it's waiting on.
2. Make sure the runtime the command needs is installed and on `PATH`
   for your user: Node.js for `npx`, `uv` for `uvx`. Loach hands the
   program its own environment, read when Loach started — if you installed
   the runtime since, restart Loach.
   - On macOS and Linux, Loach asks your login shell for its `PATH` once
     per launch, so tools installed through Homebrew, nvm, pyenv and the
     like are found even when Loach was started from the Dock or an app
     menu. If one still isn't — your shell took over 10 s to start, or
     sets `PATH` somewhere a login shell doesn't read — run `echo $PATH`
     in a terminal and add the result to the server's environment
     variables as `PATH=…`; Loach then uses that `PATH` instead.
3. On Windows, `npx` is a `.cmd` shim (`uvx` an `.exe`). Loach finds
   either on `PATH` for you, but a full path also works.
4. First runs of `npx -y …` download the package. Startup is allowed
   **60 s**; a slow network can exceed that — run the command once in a
   terminal to warm the cache, then test again.
5. Put one argument per line. Don't quote arguments the way you would in
   a shell — Loach passes each line as one argument, spaces included
   (only leading and trailing whitespace is trimmed).
6. If you clicked **Cancel** on the "Run MCP server …?" system dialog —
   or pressed Enter, which picks Cancel — nothing was saved or started.
   Save again and click **Start server**.
7. A tool call that times out doesn't stop the server; it may still be
   working (a tool that reports progress gets up to 10 minutes). When two
   requests in a row go unanswered, Loach treats the server as hung and
   starts it afresh on the next call; to restart it sooner, disable and
   re-enable it.
8. Chats reuse each server's tool list, and its last error, for about
   5 minutes, and for one more message after that while Loach fetches a
   fresh list — so after a fix (step 4's warm-up included), a chat can
   report the old error even though **Test connection** works. Save the
   server in **Settings → MCP** (or switch it off and on) to refresh
   straight away.

### A server imported from a backup is disabled and won't turn on

**Problem.** After **Settings → Data → Import**, a stdio MCP server shows
up switched off, and flipping the toggle opens a system dialog.

**Solution.** That is deliberate: a backup can't prove *you* configured
that command on this machine, so imported stdio servers arrive disabled
and the first enable asks you to confirm the command line. Review it and
choose **Start server** to enable the row. HTTP servers import enabled —
unless their host couldn't be looked up during the import (offline, off
the VPN), in which case they arrive switched off too; turn them on once
the host is reachable again. So does a server whose address is
link-local (`169.254.x.x`, `fe80::`): Loach never connects to those, so it
stays off until you point it at another address. And so does any server
whose URL or arguments had a credential replaced by `REDACTED` (below):
left on, it would run with the placeholder as its key.

Backups never contain MCP headers or environment variables, and a URL's
credentials, the value after a `--token`-style argument and a credential
passed as `NAME=value` come back as `REDACTED` — as does every query value
in an HTTP server's URL — so after an import, re-enter any `Authorization`
header, API-key variable, URL or redacted argument a server needs. An
imported server also goes back to asking before each tool call — its
auto-approve and **Always allow** answers aren't restored — unless this
install already has that server pointed at the same program or address.

A server whose name breaks the naming rules (from a backup made before
them) is imported under a fixed-up name rather than failing the import.

### The reply is stuck on "Waiting for your approval…"

**Problem.** The assistant bubble shows an approval card and nothing else
happens.

**Solution.** The model asked to run an MCP tool, to change a file in the
chat's workspace folder, to run a script, or to open a web page whose link
hasn't come up in the chat, and Loach is waiting for you — answer **Allow
once**, **Always allow** (**Allow … for this chat** for a file change), or
**Deny** on the card. A script's or web page's card has only **Allow once**
and **Deny**: each one asks, and nothing turns that off. An
**Allow … for this chat** lasts until you quit Loach, change the chat's
folder, or switch **Workspace files** off. A prompt left unanswered for
10 minutes isn't run — the call is marked *No answer* — and the Stop
button cancels the reply. Until you answer, other chats queue behind this
one; if the card is in a chat you aren't looking at, Loach shows a notice
with an **Open** button. To stop being asked for a server you trust, open
it in **Settings → MCP** and turn off **Ask before
each tool call**; to re-enable prompts for tools you answered "Always
allow" for, use **Ask again for all** in the same editor and save.

### A routine didn't run

**Problem.** A routine's time passed and nothing happened.

**Solution.** Open **More → Routines** and check the card, then **Runs** in
its menu, which says why a run was skipped or failed:

- **Loach has to be running.** Closing the window quits it on Windows and
  Linux. Turn on **Settings → General → Keep running when closed** to keep it
  in the tray. That needs a desktop with a tray; on GNOME, install the
  AppIndicator extension. On macOS 13 and older, keep the window open on
  screen: the system may pause a closed or minimized one. A sleeping computer
  runs nothing. A missed run catches up once
  Loach is back, unless **If Loach wasn't running** is set to **Skip it**.
- **It's switched off or paused.** A routine from a backup usually comes back
  switched off, and one set to run once switches itself off afterwards.
  **Resume** at the top of the page ends a pause.
- **Loach hasn't been unlocked** since it started. With an app lock set,
  nothing runs before the first unlock.
- **Another reply was being written.** The run waits for it.
- **Its agent, Space or model is gone.** Pick another one under **Run as**.

A run marked **Needs attention** did run, but the model asked for a tool that
needs your approval, and the call was refused. Set **Tools that need
approval** to **Wait for me** under **Behaviour** to answer it yourself.

### "Paused at this chat's limit of tool rounds"

**Problem.** A reply ends with this note and a **Continue** button while
the task isn't finished.

**Solution.** Each reply gets at most 10 rounds with the model, so a
model stuck in a loop can't run forever: tools can run in the first nine,
and the tenth is sent without tools, with a note asking the model to say what it found, did and has left, so it wraps up with what it
has. The reply keeps everything it did. Press **Continue** to let it carry
on — the reply's tool calls and results go back with that message, so it
doesn't start over — or break the task into smaller requests. If it
pauses again on the same step, it's probably stuck: ask it what's going
wrong instead. A chat that runs as an agent gets the agent's round limit
instead of 10, and you can raise it to as many as 50 in the agent's
editor (**Agents & Skills → Agents**). (Loach 1.7 and earlier ended such a
reply with *Stopped after 10 tool-use turns* instead.) With the
workspace tools, pointing it at the right files up front (or putting that
in the folder's `LOACHFILE.md`, or the `CLAUDE.md` or `AGENTS.md` Loach
falls back to) saves rounds spent searching.

### The model doesn't delegate, or a sub-agent can't do the task

**Problem.** The model never uses `delegate`, or a sub-agent answers that
it couldn't do something.

**Solution.**

- `delegate` is only offered when **Settings → Tools → Sub-agents** is on,
  the chat has other tools (or its agent ticks a sub-agent in its tool
  list, or you use `/delegate`), and one of your agents other than the
  chat's
  own has **Sub-agent** switched on in its editor (**Agents & Skills →
  Agents**) — built-in agents aren't offered. If the chat runs as an agent
  with a tool list, tick the sub-agent under **Sub-agents** in that
  agent's editor. A chat running as a built-in agent hands tasks to none:
  switch it to another agent, or **Customize** the built-in one and tick
  the sub-agent there. `/delegate <agent> <task>` hands it a task yourself.
- The model picks a sub-agent by its description: give each a line that
  says what it's for.
- A sub-agent gets only the tools this chat has *and* its own list
  allows. A sub-agent meant to read files needs the workspace tools on, a
  folder added to the chat, and `read_file` (and friends) ticked in its
  editor.
- Its rounds come out of the reply's limit, and it gets at most its own
  agent's round limit of them. If the answer says it ran out of rounds,
  raise the round limit of the chat's agent (and of the sub-agent's), or
  press **Continue** when the reply pauses. With too few rounds left for it
  to use a tool and then answer, the model is told so instead of
  delegating.
- Small models can be slow to delegate on their own; asking for it
  ("have the Explorer agent find where X is defined") helps.

### The model can't use a file or folder name on Windows

**Problem.** A workspace tool refuses a path with "contains `:`", "ends
with a dot or a space", or "is a device name Windows reserves".

**Solution.** Those names are refused on purpose: a `:` names a hidden
data stream, and `CON`, `nul.txt` or a trailing dot would be created as
files that Explorer and most tools can't open or delete. Ask the model to
pick another name.

### A script won't run

**Problem.** A `run_script` or skill-script call ends with an error instead
of the script's output.

**Solution.** Expand the tool-call block on the reply to read the reason:

- *Couldn't start `…`: it isn't installed, or isn't on PATH.* — Loach picks
  the program from the language or the file's extension: `python` on
  Windows and `python3` elsewhere, `bash`, `node`, and `powershell` on
  Windows or `pwsh` (PowerShell 7) on macOS and Linux. Install it or add it
  to `PATH`, then restart Loach. On macOS and Linux, scripts get the `PATH`
  your login shell builds, as local MCP servers do, so tools installed
  through Homebrew, nvm or pyenv are found even when Loach was started from
  the Dock or an app menu. If one still isn't, your shell took over 10 s to
  start or sets `PATH` somewhere a login shell doesn't read.
- *Couldn't start `bash`: the only one here is WSL's …* — on Windows,
  `bash.exe` in `System32` (or its alias in `WindowsApps`) is WSL's: it
  runs the script inside Linux, where the script's Windows path doesn't
  exist. Loach passes it over for another `bash.exe` on `PATH`, or Git
  Bash next to the `git` on `PATH`. Install
  [Git for Windows](https://git-scm.com/download/win), or put another
  `bash.exe` on `PATH`, then restart Loach.
- *Stopped after 300 seconds, the most a script may run.* — a script gets 5
  minutes. Ask for a faster approach, or split the work.
- *Running scripts is switched off in Loach's settings.* — turn on **Run
  scripts** in **Settings → Tools**. For scripts that come with a skill the
  message is *Running skill scripts is switched off…*; turn on **Let skills
  run scripts** in **Agents & Skills → Skills**.
- *This chat has no workspace folder, so there's no script file to run.* —
  a script file can only come from the chat's folder, and only while
  **Workspace files** is on. Choose **Work in directory** in the composer's
  **+** menu, or let the model send the code instead.

Scripts never run in Private Chat. The **Run scripts** button in the code
canvas's HTML preview is unrelated: it only runs a previewed page's own
scripts.

### A skill isn't used, or `/skill` refuses

**Problem.** The model ignores a skill you installed, or `/skill` answers
with an error.

**Solution.**

- Turn on **Use skills** in **Agents & Skills → Skills**, and the skill's own
  switch in the list. `/skill` says *Skills are off. Turn them on in
  Agents & Skills → Skills.* while the first is off, and *No enabled skill matches
  "…". Type /skill to list them.* when no enabled skill has that name.
- A skill missing from the list may be in the **Not loaded** box below it,
  with the reason — for example *Skipped: SKILL.md has no `description`, so
  the model couldn't tell when to use it.* Fix the `SKILL.md`; the folders
  are read again on every message.
- The model loads a skill itself only if it can call tools; with any other
  model, load it with `/skill <name>`. Private Chat has no skills.
- After restoring a backup on another computer, a chat's skills come back
  once a skill of the same name is installed and switched on there: a
  backup records which skills each chat had loaded and which you switched
  off, not the skill folders themselves.

---

## 6. Spaces and memory

### Memories aren't being saved

**Problem.** You set up Space memory but nothing appears in the Memory
tab.

**Solution.**

- Memory extraction only runs **after a complete assistant reply**.
  Cancelled or errored turns are skipped.
- Memory must be on in the Space's **Settings** tab. Outside a Space,
  memory stays off until you turn on **Settings → Features → Global
  memories**.
- Extraction waits while the model is busy — another message queued or
  sending — and catches up on the parked turns when it's free.
- Only what you typed is read: facts that appear only in an attachment or
  a fetched page aren't saved.
- Each candidate fact must be **at most 280 characters**. Longer "facts"
  are dropped, and so are ones that look like a password, PIN, key or
  token, ones that only describe what you asked for, and duplicates. One
  run saves at most 5 new facts.
- Memory uses the same provider/model the chat is using. Tiny models
  often return empty extractions; try a larger one.

### Memory captured something wrong or private

**Problem.** A bad fact landed in long-term memory.

**Solution.** Right after it lands, click **Undo** on the "Saved to
memory" toast. Later, open the Space's **Memory** tab — or, for global
memory, **Settings → Features → Manage global memories** — and click a
memory's text to edit it, or hover the row and click the trash icon to
delete it. Turning a Space's memory toggle off only stops *new* writes; its
existing memories still ride along until you remove them. Turning off
**Global memories** stops both.

Extraction can also correct or retire a fact it saved earlier. Those
changes show an **Updated memory** or **Removed memory** toast, and its
**Undo** puts the old fact back. Memories you added yourself (the Memory
tab's **Add** or `/remember`) are never changed automatically.

### Reference sources won't add to a Space

**Problem.** Uploading a source on a Space's **Sources** tab fails with an
error below the **Upload** button.

**Solution.**

- *… exceeds the 20 MB limit* or *Adding "…" would exceed the 200 MB space
  limit.* — each file can be at most **20 MB**, and a Space's sources at
  most **200 MB** in total. Remove older references, or move the content
  into a smaller text file. Library items linked with **From Library**
  don't count toward that limit.
- *…: no readable text — it may be a scanned PDF* — the PDF has no text
  layer (or the document is empty). Run it through an OCR tool, or upload
  its pages as images or the text as a plain text file.

### Space instructions seem to override my custom instructions

**Problem.** Your global Custom Instructions don't appear to apply in
chats inside a Space.

**Solution.** This is by design. When a Space has its own instructions,
they replace the global ones for chats in that Space. Either clear the
Space's instructions, or repeat the relevant parts in them.

---

## 7. Library

### Search by meaning says "Embedding paused"

**Problem.** The Library header shows **Embedding paused** (**Settings →
Library** says **Embedding is paused**), and replies' sources chips say the
embedding model was unavailable.

**Solution.** Loach can't reach the embedding model, so it searches your
sources by keyword until it can — nothing is lost. **Settings → Library**
shows the reason:

- *model … not found* — the model isn't installed in Ollama. Click
  **Download it**, or pick a suggested model with **Download & use**.
- *error sending request* — Ollama, or the OpenAI-compatible endpoint, isn't
  running or can't be reached. Start it, check the base URL under
  **Settings → Providers**, then click **Retry**.
- *The built-in engine is stopped*, or *stopped after an error* — the Library
  doesn't start it again by itself then. Press **Start** on its card in
  **Settings → Providers**, or message a built-in model.
- *HTTP 429* — the endpoint's rate limit. Indexing goes on by itself.
- The endpoint answers but rejects the model — pick one it serves for
  embeddings; a chat model won't do.

Loach tries again by itself every minute, and straight away when you change
the model or the base URL. Messages sent meanwhile don't wait on the model:
once one couldn't reach it, those in the next minute go straight to
keyword search.

### Indexing never seems to finish

**Problem.** **Indexing n / m** stays in the Library header.

**Solution.** Embedding runs in the background, a batch at a time, and a
large Library on a CPU-only machine takes a while; keyword search works
throughout. If the count stops moving, check **Settings → Library**: when
something fails the status turns into **Embedding is paused** with the
reason (see above). Passages a model refuses or fails on by themselves —
too long for some servers, or one that crashes the model's runner — are
set aside for keyword search and don't hold up the rest; editing the source, new
embedding settings or a rebuild gives them another try. **Rebuild** in
**Settings → Library** starts over from scratch.

Changing the embedding model, or the base URL of the server it runs on,
re-embeds every source, so the count starts over then.

### A link won't add

**Problem.** **Add link** fails with an error.

**Solution.**

- *Refusing to fetch …* — links to `localhost`, private networks and VPN
  addresses are refused, the same as for web fetch (see "Refusing to fetch
  …" above). Copy the page's text into a **New text** instead.
- *This link serves `application/pdf`…* (or another file type) — the link
  points at a file, not a page. Download it and add it under **Files**.
- *The page has no readable text* — the page builds its content with
  scripts, which Loach doesn't run. Copy its text into a **New text**.
- A slow page gets 30 seconds, and anything past 5 MB is cut.

A link is a snapshot: when the page changes, **Refresh** it.

### The model ignored my source, or used the wrong part of it

**Problem.** A reply doesn't reflect a source you attached.

**Solution.** Expand the sources chip above the reply. It lists the sources
and says whether the model read them **in full** or got **excerpts**.

- **Excerpts** — only the passages most relevant to your message were sent.
  Name the topic in the message, set an embedding model so sources are also
  searched by meaning, or switch the chat's **Sources** chip to **Full
  text** if they fit.
- **Cut to fit** — the sources didn't fit the context window. Raise the
  chat's context length, attach fewer sources, or switch to **Excerpts**.
  On an OpenAI-compatible chat Loach assumes a 32k window unless you set
  one; set the context length to the model's real window if it's larger.
  A Space made before 1.6 stays on **Full text**, as it always worked —
  switch it to **Auto** on its **Settings** tab to have long sources
  searched once they don't fit.
- **No chip** — the source isn't reaching the chat at all: check it's
  switched on (a Space's **Sources** tab) and attached to this chat or its
  Space. Private Chat never uses sources.

Small local models sometimes overlook long context; a larger model helps.

### Keyword search finds nothing in Chinese, Japanese or Thai text

**Problem.** Excerpts from these sources don't match the question — the
chip shows the opening part of each source instead.

**Solution.** These languages don't put spaces between words, so keyword
search treats each unbroken run of text between punctuation as one word,
and matches only when your query is that whole run. Set a multilingual
embedding model in **Settings → Library** (`embeddinggemma`,
`qwen3-embedding:0.6b` or `bge-m3`) — search by meaning doesn't depend on
spaces — or switch the chat to **Full text** when the sources fit.

### An item is marked "Truncated"

**Problem.** A Library item shows a **Truncated** badge.

**Solution.** An item keeps up to 200,000 characters (roughly a 100-page
document); the rest was cut, and the model is told the text is incomplete.
Split the document and add the parts as separate items — put them in one
dataset to attach them together.

### A Space upload says "unreadable"

**Problem.** On a Space's **Sources** tab, an upload shows **unreadable**
instead of a token count.

**Solution.** Loach can't read that format (spreadsheets, archives, legacy
`.doc`), so it keeps the file in the Space but never sends it to a model.
Save it as PDF, DOCX or plain text and upload that instead. The Library
turns such files away outright.

---

## 8. App lock

### I forgot my PIN or password

**Problem.** You can't unlock the app.

**Solution.** There is **no recovery path inside the app**. The lock is an
Argon2id hash in your OS credential store; Loach cannot read or reverse it,
and the in-app **Factory reset** itself asks for the credentials. Your
options are:

- Try the optional hint shown on the lock screen (if you set one).
- Remove the lock entry from the credential store by hand. Loach stores it
  under the service `dev.loach.app` with the account `app_lock`:
  - **Windows** — open **Credential Manager → Windows Credentials →
    Generic Credentials** and remove the entry whose name contains
    `dev.loach.app` and `app_lock`.
  - **Linux** — delete it in your keyring app (Passwords and Keys /
    KWalletManager), or run
    `secret-tool clear service dev.loach.app username app_lock`.
  - **macOS** — in **Keychain Access**, delete the `dev.loach.app` item
    whose account is `app_lock`.

  Your chats and settings are untouched — only the lock is gone. Loach
  remembers that a lock was set in a marker file next to its database
  (`app_lock.json` in the app-data folder), so the next launch still shows
  the lock screen once: enter any PIN of the right length (and any
  password) to get in, and it starts unlocked from then on. Deleting
  `app_lock.json` as well skips that last lock screen.

Deleting the app-data folder does **not** help: it wipes your chats but
leaves the credential-store entry, so the lock screen comes straight back.

Set a hint when you create a lock — it's stored alongside in plain text
for exactly this case.

### "Too many failed attempts" on the lock screen

**Problem.** After several wrong PINs, every unlock attempt is refused with
a red *Too many failed attempts. Try again in N seconds* message — at the
lock screen, or in a prompt that asks for your current credentials.

**Solution.** After 5 consecutive failed attempts, Loach starts an
escalating cool-down (30 s → 60 s → 2 min … up to 2 h). The lock screen and
every re-authentication prompt (changing or removing the lock, import,
erase) share one count. Wait for the window to expire. Restarting the app
doesn't help: the count is saved next to the database and only resets on a
successful credential check (or when the lock is changed or removed).

### Changing or removing the lock asks for my current password

**Problem.** Even though the app is unlocked, changing the lock or running
a destructive command prompts for the current credentials.

**Solution.** This is intentional. Re-authentication is required for
changing or removing the lock, deleting a profile, importing data, wiping
user data, and factory resetting, so that a compromised UI process can't quietly disable
the gate.

### Loach keeps locking itself

**Problem.** The lock screen appears mid-session, not just at launch.

**Solution.** One of the two auto-lock triggers is on. Both live in the
**Auto-lock** card in **Settings → Security**, which only appears once a
lock is configured:

- **Lock after inactivity** — set it to **Off**, or to a longer interval,
  if a 1- or 5-minute timeout is catching you while you read a long reply.
  Typing, clicking, scrolling, touch and moving the mouse over Loach count
  as activity; watching a reply stream does not.
- **Lock when minimized** — turn it off if you routinely minimize Loach
  while it works. Note that native save / open dialogs don't trigger it,
  so exporting or attaching a file is safe either way.

If neither is on, check you aren't hitting `Cmd/Ctrl + Shift + L`, which
locks immediately. On macOS, closing the window (red button, `⌘W`) hides
Loach rather than quitting it, and always locks it.

A reply already streaming keeps running behind the lock screen — unlocking
returns you to it with the tokens that arrived meanwhile. A Private Chat
doesn't survive a lock: locking wipes it, as closing it would.

### macOS asks for keychain access when I unlock

**Problem.** Unlocking Loach brings up a macOS prompt asking to let it use
its `dev.loach.app` keychain item — often right after an update.

**Solution.** Loach reads the lock from the keychain when you unlock (the
lock screen itself comes up without it), and macOS can ask again after
each update, since Loach isn't signed with an Apple Developer ID. Enter
your login password and choose **Always Allow**. If you deny it, Loach
can't check your PIN or password and stays locked — try again and allow
it.

### The lock fired later than the timeout I set

**Problem.** You picked 1 minute but it took closer to 75 seconds.

**Solution.** Expected. The idle deadline is re-checked periodically rather
than driven by one long timer, so the lock lands up to 15 seconds after
the interval. One long timer would run late in a background window and,
after the machine sleeps, still owe its full time; checking a deadline
avoids both. A machine that sleeps past the interval locks the moment it
wakes.

---

## 9. Models and Model settings

### "Save as new model" and "Duplicate" are gone

**Problem.** The Modelfile editor from Loach 1.8 isn't there any more.

**Solution.** Per-model customization is now **Model settings**: open any
model on the **Models** page (on any connection) to set its system prompt,
Thinking default and parameters, stored in Loach. Models you made with
**Save as** or **Duplicate** in 1.8 stay in Ollama, keep listing and
chatting, and their Modelfile values still apply as their defaults. To make
a new Modelfile-based model, use `ollama create` in a terminal.

### A model download is stuck

**Problem.** The progress chip is hanging at the same percentage.

**Solution.**

1. Pause the download and resume it, or cancel it and start it again:
   both the built-in engine and Ollama keep what they already fetched, so
   it resumes from there.
2. For Ollama, confirm it's still reachable — when it isn't, the model
   picker in the chat header shows an amber warning next to **Ollama**,
   "Not running" and a **Start Ollama** button.
3. Check disk space on the drive the models go to (the built-in engine's
   models folder is on its card in **Settings → Providers**).
4. A built-in download that was paused when Loach closed isn't listed
   after a restart, but its files stay: downloading the same model again
   resumes from them.

### A model disappeared while another downloads

**Problem.** A built-in model from a Hugging Face repository drops out of
the lists while you download another quantization of the same repository.

**Solution.** The engine counts that repository as incomplete while the
second download runs or sits paused. Finish the download, or remove it
(**Remove** on its row), and the model is back.

### Can't delete a model

**Problem.** Delete fails with a *Couldn't delete model* toast.

**Solution.** The toast quotes the provider's own error — Loach never blocks
a delete itself. For Ollama, check that it's still reachable and that the tag
matches what `ollama list` shows, then retry from the Models tab. For the
built-in engine, delete it from **Settings → Data → Storage** if the Models
page can't.

---

## 10. Updates

### No "Install update" button on Linux

**Problem.** You're on Linux and the Updates panel only shows a link to
GitHub releases.

**Solution.** All three Linux formats — AppImage, `.deb` and `.rpm` —
support in-app updates, so the panel should offer one. Two things hide it:

1. **You installed v1.2.3 or earlier from a `.deb` or `.rpm`.** That
   build's check looked for an AppImage-only environment variable, so it
   reported "unsupported" on packages. Download a newer `.deb` / `.rpm`
   once from the releases page; in-app updates work from then on.
2. **You're running a development build** (`npm run tauri dev` or
   `cargo run`). Package detection reads a marker the bundler writes at
   build time (an AppImage is recognised by its runtime's environment
   variable), which dev builds don't have. Install a packaged build.

Note that updates are in-app only — there's no apt or yum repository, so
`apt upgrade` won't pick up new versions either way.

### The update asks for my password on Linux

**Problem.** Installing an update on a `.deb` / `.rpm` install pops a
system authentication prompt.

**Solution.** Expected. Replacing a package-managed install means running
`dpkg -i` / `rpm -U` as root, which Loach requests through `pkexec`
(falling back to zenity or kdialog plus `sudo`). Going around the package
manager instead would leave its database describing a version that's no
longer on disk. AppImage installs replace themselves in place and never
prompt.

### "You're on the latest version" but I see a newer version on GitHub

**Problem.** The updater says there's nothing new even though a newer
release exists.

**Solution.** The updater only sees the newest **published stable**
release. Drafts aren't offered, and neither are pre-releases (versions with
a suffix such as `-beta-1` or `-rc-1`) — download those from GitHub.

### Update download or signature fails

**Problem.** The update starts but errors out before installing.

**Solution.**

1. Re-run the check — transient network failures are common.
2. If the error mentions signature verification, the downloaded file
   didn't match what the release signed — usually a corrupted or
   intercepted download (a proxy or antivirus rewriting it). Retry, and if
   it keeps failing, install from the releases page.
3. As a fallback, download the installer for your platform directly from
   the releases page.

---

## 11. Data, import, and export

### Import won't accept my JSON file

**Problem.** "Import" rejects the file you picked.

**Solution.** Import expects a **full Loach export** — the JSON produced
by **Settings → Data → Export data**. The per-chat **Export context**
Markdown is not an import source; paste it into another chat with
**Import context** instead.

On Linux, a backup that Loach 1.8 or older saved under a name without
`.json` isn't listed. Add `.json` to the file's name.

An "unsupported export schema" error means the backup was made by a newer
Loach than the one restoring it: `'loach/v4'` by 2.0 or later, which an
older version can't restore with its connections and routines,
`'loach/v3'` by 1.8 or later, which an
older version can't restore with its agents, and `'loach/v2'` by 1.6 or
later, which 1.5 and older can't restore with its Library. Update Loach
first; newer versions still restore older backups.

### "Remove my data" didn't remove my API keys

**Problem.** After erasing, your API keys are still configured.

**Solution.** By design. **Remove my data** (under **Settings → Data →
Erase & Reset**) removes chats (with the skills loaded in them), folders,
Spaces (with their sources and memories), your Library, global memories,
snippets, snippet variables, agents, routines and MCP servers, but keeps app settings and
your stored API keys. To clear settings, the keys and the app lock as well,
use **Factory reset** instead.

Neither removes skill folders, which live on disk outside the database
(delete Loach's own from **Open folder** in **Agents & Skills → Skills**), nor the
copies of canvas code **Open in VS Code** wrote to the `canvas` folder in
Loach's cache directory.

### My profiles are called "Recovered profile"

**Problem.** Loach opens on Default, and your other profiles have lost
their names.

**Solution.** The file with the list of profiles, `profiles.json` in Loach's
app-data folder, was missing or damaged, so Loach found the profiles by
their own folders. Everything in them is still there, their saved API keys
included; only the names were lost. Open each one to see which it is, and
rename it from the profile menu.

---

## 12. Appearance and window

### Aurora theme tears or stutters

**Problem.** The background or the translucent panels flicker or drop
frames while you scroll or resize.

**Solution.** Switch to the **Solid** theme in **Settings → Appearance**.
Aurora's background is a static gradient under a large blur, with
translucent panels that blur what's behind them — all GPU compositing that
integrated GPUs and remote desktop sessions don't always cope with.

### Font size change didn't fully apply

**Problem.** Some text scaled, some didn't.

**Solution.** Native dialogs (file pickers, the MCP consent prompt) follow
the OS font scale, not Loach's; everything Loach draws itself, including
the title bar, follows the in-app setting, apart from the "Aa" previews in
the font-size picker itself, which stay at the sizes they stand for.
Adjust your system
display scaling alongside the in-app setting if you need everything
uniform.

---

## 13. Search palette

### Cmd/Ctrl+K does nothing

**Problem.** The shortcut doesn't open the global search.

**Solution.** The palette is suppressed while the **onboarding wizard**,
the **lock screen** or **Private Chat** owns the window, and while another
dialog (Settings, a confirmation) is open. Finish onboarding, unlock the
app, close Private Chat or the dialog first.

### Search doesn't find a phrase I know I wrote

**Problem.** You remember the wording, but the palette returns nothing —
or only chat titles.

**Solution.** Message search covers live transcripts, and deliberately
skips several things:

- **Archived chats.** The archive has no search of its own — unarchive
  the chat from **Settings → Archive** to bring it back into scope.
- **Private Chat.** It never writes to the database, so nothing from it
  is searchable by design.
- **Text inside an attachment or a fetched page.** Those bodies are
  inlined into the message but not displayed in the bubble, so a hit there
  would jump nowhere. Open the attachment instead.
- **Imported turns you hid from the transcript.** Expanding the collapsed
  card shows them, but there's no un-hide — they stay out of both this
  search and the in-chat finder. Re-import without **Hide from
  transcript** if you need them findable.
- **System notices**, which aren't conversation.

Two more things to check: the query needs at least **two characters**, and
accents count — `zolw` doesn't find `żółw` — while upper and lower case
don't.

If titles crowd out what you want, narrow with the scope dropdown or type
`in:messages` in the query — scoped to messages, transcript hits get the
whole list instead of a reserved block at the bottom.

### I can't find a Library item

**Problem.** The Library page has no search box, and the palette doesn't
list an item you know is there.

**Solution.** The Library is searched from the palette (**Cmd/Ctrl+K**);
type `in:library` or pick *library* in the scope dropdown to see only
Library items and datasets. Items match by title, the opening of their
text (about 280 characters) and a link's address — not by words deeper in
the body. Datasets match by name and description.

---

## 14. Platform

### macOS: "Loach is damaged and can't be opened" on first launch

**Problem.** macOS refuses to open the app after install, showing either
*"Loach is damaged and can't be opened"* or *"Apple cannot verify Loach is
free of malware"*.

**Solution.** The macOS build is **not Apple-notarized** (we don't
subscribe to the Apple Developer Program), so Gatekeeper blocks it on
first launch. Bypass it once and the app runs normally afterwards:

- For *"Apple cannot verify…"*: on macOS 14 and earlier, **right-click**
  `Loach.app` in **Applications** → **Open** → click **Open** in the
  prompt; on macOS 15 and later, try to open it once, then click **Open
  Anyway** in **System Settings → Privacy & Security**. Or, for either
  message:
- Run `xattr -cr /Applications/Loach.app` in **Terminal** and launch
  normally.

Auto-updates flow through Loach's own Ed25519-signed updater (independent
of Apple), so this is a one-time install step. If a future update is
blocked the same way, the same workaround applies.

### macOS: Intel Mac

**Problem.** The downloaded `.dmg` won't install or run on an Intel Mac.

**Solution.** The macOS build is **Apple Silicon (M-series) only**.
Intel Macs aren't supported. Build from source if you need to run on
Intel — see the README "Build from source" section.

### Windows: saving a key or the app lock fails on a managed machine

**Problem.** Saving keys or app-lock credentials fails on a managed
Windows machine with a platform or storage error.

**Solution.** Some corporate group policies block apps from writing to
Credential Manager. Loach cannot store secrets without it. Ask your IT
admin to allow Credential Manager writes for the Loach process, or use
a personal machine.
