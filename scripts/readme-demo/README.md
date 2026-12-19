# README demo recorder

Records `docs/images/loach-demo.webp`, the animation at the top of the README,
from the real Loach frontend: five new chats (explain a concept, the calculate
tool, TypeScript code, an attached PDF, and a Researcher agent with a plan and
a Fact-checker sub-agent), 1680×960, about 65 s, looping.

## Run it

Once, in this folder (the root `npm install` must have run too: Vite and the
React plugin come from the repo):

```powershell
npm install
npx playwright-core install chromium-headless-shell
```

Python 3 with Pillow and numpy does the encoding (`pip install pillow numpy`).

Then, from this folder:

```powershell
npm run demo
```

This takes about 15 minutes. It overwrites `docs/images/loach-demo.webp`, then
checks every frame of the new file against the recording. `npm run preview` is
a quicker pass that keeps every 10th frame and writes `preview.webp` to the temp
folder instead, so you can check a change of script before the full run. The
frames and the generated PDF live in `<temp>/loach-readme-demo`.

Environment variables:

- `LOACH_DEMO_VERSION`: the version the title bar shows. Defaults to
  `package.json`'s; set it to label a recording made before the version bump.
- `LOACH_DEMO_CHROME`: a Chromium or headless-shell executable to use instead
  of Playwright's.
- `PYTHON`: the Python to run (default `python` on Windows, `python3` elsewhere).

The app doesn't bundle its UI font: install Inter, or the frames fall back to
the system font.

## How it works

- `vite.config.mjs` serves the repo's frontend on port 1430 with a plugin that,
  as modules are served, makes a few `src/lib/tauri.ts` exports defer to the
  scripted backend, picks the greeting per scene and always uses the first set
  of suggestion pills. It throws when the code it rewrites has moved; update its
  patterns rather than the app.
- `backend.js` is that backend: settings, the built-in engine running with one
  model, two saved agents, and the reply for each scene as stream events
  (text, tool calls, plan, sub-agent text, metrics). The scene is picked from
  the last user message (`sceneOf`).
- `record.mjs` drives headless Chromium on Playwright's fake clock and pins
  CSS animations to it, so every 40 ms frame is exact. No cursor is drawn: hover
  and press states show where it is. Identical frames are merged.
- `encode.py` assembles the WebP itself, one changed rectangle per frame (see
  its docstring for why), and `verify.py` decodes the result and compares it
  with the recording.

To change what the demo shows, edit the timeline at the end of `record.mjs`
and the matching replies in `backend.js` together.
