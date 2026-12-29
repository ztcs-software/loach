// The window CSP's `frame-src` is the one thing that stops the HTML preview
// (src-tauri/src/sandbox.rs) from navigating its frame to an outside URL —
// wry's navigation hook only watches the main frame — and the preview frame
// is the only frame the app has. Widening it (`https:`, `*`, `'self'`) would
// quietly let preview content load, or leak to, anything. Pin it here, along
// with the rest of the policy the app relies on.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const conf = JSON.parse(
  readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"),
) as { app: { security: { csp: string }; windows: { additionalBrowserArgs: string }[] } };

const parsed = conf.app.security.csp
  .split(";")
  .map((d) => d.trim().split(/\s+/))
  .filter((parts) => parts[0]);
const directives = new Map(parsed.map(([name, ...sources]) => [name, sources] as const));

describe("window CSP", () => {
  // The checks below read one value per directive. A repeated one would be
  // read last here but enforced first by the webview; an `-elem`/`-attr`
  // variant (or worker-src) overrides the directive pinned below for its
  // case. Either way the test would pass over a wider policy.
  it("names each directive once, with no element or attribute overrides", () => {
    const names = parsed.map(([name]) => name);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
    for (const name of ["script-src-elem", "script-src-attr", "style-src-elem", "style-src-attr", "worker-src"]) {
      expect(directives.has(name), name).toBe(false);
    }
  });

  it("frames only the loach-sandbox protocol", () => {
    expect(directives.get("frame-src")).toEqual([
      "loach-sandbox:",
      "http://loach-sandbox.localhost",
    ]);
    // child-src would be consulted before default-src for frames too.
    expect(directives.has("child-src")).toBe(false);
  });

  it("keeps the app's own scripts to 'self'", () => {
    expect(directives.get("script-src")).toEqual(["'self'"]);
  });

  // All HTTP goes through Rust (CLAUDE.md, "Network and CSP"): the renderer
  // reaches nothing but the IPC bridge, and loads nothing from elsewhere.
  it("connects only to the IPC bridge", () => {
    expect(directives.get("connect-src")).toEqual(["ipc:", "http://ipc.localhost"]);
  });

  it("defaults to 'self' and keeps images local", () => {
    expect(directives.get("default-src")).toEqual(["'self'"]);
    expect(directives.get("img-src")).toEqual(["'self'", "data:", "blob:"]);
  });

  // These don't fall back to default-src (object-src would, but only to
  // 'self'): unset, an injected <base href> or <form action> could send the
  // window to another origin. The app uses neither, and no plugin objects.
  it("shuts what default-src doesn't cover", () => {
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["'none'"]);
    expect(directives.get("form-action")).toEqual(["'none'"]);
  });
});

// The CSP doesn't cover `<link rel="preconnect">` and its like, which reach any
// server from the HTML preview. On Windows this flag does. The Microsoft
// domains are for WebView2's speech service, which voice dictation uses.
describe("WebView2 arguments", () => {
  it("resolve no host but localhost and Microsoft's", () => {
    const rules = conf.app.windows[0].additionalBrowserArgs.match(/--host-resolver-rules="([^"]*)"/)?.[1];
    expect(rules?.split(", ")).toEqual([
      "MAP * ~NOTFOUND",
      "EXCLUDE localhost",
      "EXCLUDE *.microsoft.com",
      "EXCLUDE *.bing.com",
      "EXCLUDE *.msedgeservices.com",
    ]);
  });

  // One on localhost is reached, and looks up any host itself.
  it("use no proxy, which the host rules don't bind", () => {
    expect(conf.app.windows[0].additionalBrowserArgs).toContain(" --no-proxy-server ");
  });

  // Both went out with nobody using the app, Internet cutoff on or off.
  it("keep WebView2 from updating its components and signing in to Microsoft", () => {
    const args = conf.app.windows[0].additionalBrowserArgs;
    expect(args).toContain(" --disable-component-update ");
    expect(args.match(/--disable-features=(\S+)/)?.[1].split(",")).toEqual(
      expect.arrayContaining([
        "msOneAuthWAM",
        "msLazyLoadOneAuthInWebView",
        "msLoadOneAuthInBackground",
        "msForceOneAuthWAM",
      ]),
    );
  });
});

// An inline <style> in index.html makes Tauri add a style nonce to the CSP at
// build time, and with a nonce present CSP3 ignores `'unsafe-inline'` — so the
// <style> tags Radix and react-remove-scroll-bar inject are blocked, in release
// builds only.
describe("index.html", () => {
  it("has no inline <style> to earn a style nonce", () => {
    const html = readFileSync(path.join(root, "index.html"), "utf8")
      // Comments may talk about <style>; only real elements count.
      .replace(/<!--[\s\S]*?-->/g, "");
    expect(html).not.toMatch(/<style[\s>]/i);
  });
});

// The renderer holds only the permission sets it uses (see the comment in
// the file). `core:default` would bring back image, menu and tray, and
// `core:image:default` alone reads any PNG on disk via Image.fromPath.
describe("main window capabilities", () => {
  const caps = JSON.parse(
    readFileSync(path.join(root, "src-tauri", "capabilities", "default.json"), "utf8"),
  ) as { permissions: (string | { identifier: string })[] };
  const ids = caps.permissions.map((p) => (typeof p === "string" ? p : p.identifier));

  it("grants no core:default, image, menu or tray set", () => {
    expect(ids).toContain("core:window:default"); // parse guard
    const banned = ids.filter(
      (id) => id === "core:default" || /^core:(image|menu|tray):/.test(id),
    );
    expect(banned).toEqual([]);
  });

  // They go online past Internet cutoff; `commands::update_*` don't.
  it("doesn't grant the updater's own commands", () => {
    expect(ids.filter((id) => id.startsWith("updater:"))).toEqual([]);
  });
});
