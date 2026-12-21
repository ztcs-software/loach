// Records docs/images/loach-demo.webp, the README's animation, from the real
// Loach frontend. Starts Vite with vite.config.mjs (scripted backend in
// backend.js), drives five chats in headless Chromium frame by frame on a fake
// clock, then hands the frames to encode.py and checks the result with
// verify.py. See README.md.
//
//   node record.mjs              full recording, writes docs/images/loach-demo.webp
//   node record.mjs --every 10   quick look: every 10th frame, to a preview file in the temp folder
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const HERE = import.meta.dirname;
const REPO = path.resolve(HERE, "../..");
const args = process.argv.slice(2);
const everyIdx = args.indexOf("--every");
const EVERY = everyIdx >= 0 ? Math.max(1, Number(args[everyIdx + 1]) || 1) : 1;
const WORK = path.join(os.tmpdir(), "loach-readme-demo");
const FRAMES = path.join(WORK, "frames");
const PDF = path.join(WORK, "q3-planning.pdf");
const OUT_WEBP = EVERY > 1 ? path.join(WORK, "preview.webp") : path.join(REPO, "docs/images/loach-demo.webp");
const PYTHON = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
const FRAME_MS = 40; // 25 fps

fs.rmSync(FRAMES, { recursive: true, force: true });
fs.mkdirSync(FRAMES, { recursive: true });

// Deterministic jitter for typing, so two recordings come out the same.
let seed = 4242;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const jitter = (min, max) => min + rand() * (max - min);

// Tailwind reads its config, and that config's content globs, from the working
// directory: from this folder it finds neither and the page comes out unstyled.
process.chdir(REPO);
const server = await createServer({ configFile: path.join(HERE, "vite.config.mjs") });
await server.listen();
const URL = server.resolvedUrls.local[0];
const browser = await chromium.launch({
  // Playwright's own chromium-headless-shell unless pointed at another build.
  executablePath: process.env.LOACH_DEMO_CHROME || undefined,
  headless: true,
  // Scrollbars show in the app, so they show here.
  ignoreDefaultArgs: ["--hide-scrollbars"],
});

let frames;
try {
  frames = await record();
} finally {
  await browser.close();
  await server.close();
}
fs.writeFileSync(path.join(FRAMES, "frames.json"), JSON.stringify(frames, null, 1));
const total = frames.reduce((s, f) => s + f.ms, 0);
console.log(`recorded ${frames.length} unique frames, ${(total / 1000).toFixed(1)} s, in ${FRAMES}`);

for (const script of [
  ["encode.py", FRAMES, OUT_WEBP, "90"],
  ["verify.py", FRAMES, OUT_WEBP],
]) {
  const r = spawnSync(PYTHON, [path.join(HERE, script[0]), ...script.slice(1)], { stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`${script[0]} failed${r.error ? `: ${r.error.message}` : ""}`);
    process.exit(1);
  }
}

async function record() {
  // ----- the PDF the fourth scene attaches -----------------------------------
  if (!fs.existsSync(PDF)) {
    const p = await browser.newPage();
    await p.setContent(`<!doctype html><html><head><title>Q3 planning</title><style>
      body{font-family:Segoe UI,Arial,sans-serif;margin:48px;color:#222;line-height:1.5}
      h1{font-size:22px} h2{font-size:15px;margin-top:22px}</style></head><body>
      <h1>Q3 planning notes</h1>
      <h2>Launch</h2><p>The public launch moves from 31 October to 14 November, to leave room for a two-week beta with ten design partners.</p>
      <h2>Hiring</h2><p>Two hires are approved for Q3: a product designer and a Rust engineer for the sync service.</p>
      <h2>Support</h2><p>Support tickets fell 18% in the six weeks after the docs refresh. Most of the drop is in setup questions.</p>
      <h2>Risks</h2><p>The payments provider contract renews in December. Pricing terms are not agreed yet.</p>
      <h2>Next steps</h2><p>Every owner confirms their dates in the planning sheet by Friday.</p>
      </body></html>`);
    await p.pdf({ path: PDF, format: "A4" });
    await p.close();
  }

  const context = await browser.newContext({
    viewport: { width: 1120, height: 640 },
    deviceScaleFactor: 1.5, // 1680×960 frames
    colorScheme: "dark",
    reducedMotion: "no-preference",
  });
  await context.clock.install({ time: new Date("2026-12-17T09:30:00Z") });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.error("[pageerror]", e.message));
  page.on("console", (m) => {
    if (m.type() === "error") console.error("[console]", m.text().slice(0, 300));
  });

  await page.goto(URL, { waitUntil: "load" });

  await page.evaluate(() => {
    // Pins every CSS animation and transition to the fake clock.
    window.__animSync = () => {
      const now = performance.now();
      for (const a of document.getAnimations()) {
        if (a.__fakeStart === undefined) {
          a.__fakeStart = now;
          a.pause();
        }
        const t = now - a.__fakeStart;
        const end = a.effect?.getComputedTiming().endTime;
        if (typeof end === "number" && Number.isFinite(end) && t >= end) a.finish();
        else a.currentTime = t;
      }
    };
    // A few real macrotask turns, so React (MessageChannel scheduler) commits.
    window.__settle = async (n = 4) => {
      for (let i = 0; i < n; i++) {
        await new Promise((r) => {
          const c = new MessageChannel();
          c.port1.onmessage = () => r();
          c.port2.postMessage(0);
        });
      }
    };
  });

  // ----- frame capture ---------------------------------------------------------
  const frames = []; // { file, ms, t }
  let frameNo = 0;
  let prev = null;
  async function frame() {
    await page.clock.runFor(FRAME_MS);
    await page.evaluate(async () => {
      await window.__settle();
      window.__animSync();
    });
    frameNo++;
    if (EVERY > 1 && frameNo % EVERY !== 0) {
      if (frames.length) frames[frames.length - 1].ms += FRAME_MS;
      return;
    }
    const buf = await page.screenshot({ type: "png" });
    if (prev && buf.equals(prev)) {
      frames[frames.length - 1].ms += FRAME_MS;
      return;
    }
    prev = buf;
    const file = `f${String(frames.length).padStart(5, "0")}.png`;
    fs.writeFileSync(path.join(FRAMES, file), buf);
    frames.push({ file, ms: FRAME_MS, t: frameNo * FRAME_MS });
  }
  async function hold(ms) {
    const n = Math.max(1, Math.round(ms / FRAME_MS));
    for (let i = 0; i < n; i++) await frame();
  }
  // Waits in real time, with the fake clock stopped, until `fn` holds in the page.
  async function until(fn, what) {
    for (let i = 0; i < 200; i++) {
      if (await page.evaluate(fn)) return;
      await page.evaluate(() => window.__settle(8));
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  // ----- pointer and keyboard (no cursor is drawn: hover and press states show it)
  const REST = { x: 1040, y: 600 }; // an empty corner that hovers nothing
  const rest = () => page.mouse.move(REST.x, REST.y);
  async function hover(locator, ms = 260) {
    const b = await locator.boundingBox();
    if (!b) throw new Error(`no box for ${locator}`);
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await hold(ms);
  }
  async function click(locator, { hoverMs = 260, pressMs = 120, after = 0 } = {}) {
    await hover(locator, hoverMs);
    await page.mouse.down();
    await hold(pressMs);
    await page.mouse.up();
    await page.evaluate(() => window.__settle(6));
    if (after) await hold(after);
  }
  async function type(text, cps = 22) {
    for (const ch of text) {
      await page.keyboard.type(ch);
      await hold((1000 / cps) * (ch === " " ? 0.55 : jitter(0.6, 1.4)));
    }
  }

  const composer = page.locator("textarea[data-composer]");
  const newChat = page.locator("aside nav").getByRole("button", { name: "New chat", exact: true });
  const sendBtn = page.locator('button[title="Send"]');
  const plusBtn = page.locator('button[aria-label="Add files, Library sources or a directory"]');
  const agentBtn = page.getByRole("button", { name: "Pick an agent", exact: true });
  const chip = (name) => page.getByRole("button", { name, exact: true });
  const streaming = () => !!document.querySelector('button[title="Stop generating"]');

  // Holds frames until the reply ends, then `ms` more.
  async function holdUntilReplyEnds(ms) {
    await until(streaming, "the reply to start");
    while (await page.evaluate(streaming)) await frame();
    await hold(ms);
  }
  async function startScene(n) {
    await page.evaluate((s) => (window.__demoScene = s), n);
    await click(newChat, { hoverMs: 280, pressMs: 100 });
    await rest();
    await until(() => !!document.querySelector("main h1"), "the new chat's greeting");
  }

  // ----- setup (not recorded) ----------------------------------------------------
  await until(() => !!document.querySelector("aside nav"), "the app shell");
  await page.waitForTimeout(300);
  await page.getByRole("button", { name: "Hide sidebar" }).click(); // icon rail only
  // Also proves the stylesheet loaded: unstyled, the sidebar spans the page.
  await until(() => document.querySelector("aside")?.getBoundingClientRect().width < 120, "the sidebar to collapse");
  await page.evaluate(() => (window.__demoScene = 0));
  await newChat.click();
  await rest();
  await until(() => !!document.querySelector("main h1"), "the first greeting");
  // Let every entrance animation run out, then stop time.
  await page.clock.runFor(3000);
  await page.evaluate(async () => {
    await window.__settle(8);
    for (const a of document.getAnimations()) if (Number.isFinite(a.effect?.getComputedTiming().endTime)) a.finish();
  });
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 50);

  // ----- the loop ----------------------------------------------------------------
  console.log("recording…");
  await hold(1300);

  // 1. Explain a concept, from a suggestion pill
  await click(chip("Explain a concept"), { after: 350 });
  await rest();
  await type("context windows");
  await hold(450);
  await click(sendBtn, { hoverMs: 220 });
  await rest();
  await holdUntilReplyEnds(3800);

  // 2. The calculate tool
  await startScene(1);
  await hold(700);
  await click(composer, { hoverMs: 120, pressMs: 60 });
  await rest();
  await type("Split a €2,450 invoice 18% / 82% between two clients.");
  await hold(450);
  await click(sendBtn, { hoverMs: 220 });
  await rest();
  await holdUntilReplyEnds(3800);

  // 3. Write code, from a suggestion pill
  await startScene(2);
  await hold(700);
  await click(chip("Write code"), { after: 350 });
  await rest();
  await type("turns a title into a URL slug, in TypeScript");
  await hold(450);
  await click(sendBtn, { hoverMs: 220 });
  await rest();
  await holdUntilReplyEnds(4200);

  // 4. Attach a PDF from the + menu and summarise it
  await startScene(3);
  await hold(700);
  await click(plusBtn, { after: 450 });
  const chooser = page.waitForEvent("filechooser");
  await click(page.getByRole("menuitem", { name: "Attach files" }), { hoverMs: 380 });
  await (await chooser).setFiles(PDF);
  await rest();
  await until(() => document.body.innerText.includes("q3-planning.pdf"), "the attachment chip");
  await hold(700);
  await click(composer, { hoverMs: 120, pressMs: 60 });
  await rest();
  await type("Summarize this in 5 bullet points, with the key takeaways.");
  await hold(450);
  await click(sendBtn, { hoverMs: 220 });
  await rest();
  await holdUntilReplyEnds(4000);

  // 5. An agent from the composer's agent picker, with a plan and a sub-agent
  await startScene(4);
  await hold(700);
  await click(agentBtn, { after: 700 });
  await click(page.getByRole("menuitem", { name: /Researcher/ }), { hoverMs: 420 });
  await rest();
  await hold(700);
  await click(composer, { hoverMs: 120, pressMs: 60 });
  await rest();
  await type("Compare SQLite and DuckDB for a local analytics app. Get the claims fact-checked.", 25);
  await hold(450);
  await click(sendBtn, { hoverMs: 220 });
  await rest();
  await holdUntilReplyEnds(4600);

  // Back to the first scene's greeting, where the loop starts again.
  await startScene(0);
  await hold(1200);
  return frames;
}
