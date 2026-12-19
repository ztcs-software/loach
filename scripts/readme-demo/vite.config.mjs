// Vite config for the README demo recording. Serves the real Loach frontend
// from the repo root with a few browser-preview mocks swapped for the scripted
// demo backend in backend.js. Nothing in src/ is changed on disk: the plugin
// rewrites three modules as they're served, and fails loudly if the code it
// expects has moved.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import react from "@vitejs/plugin-react";

const HERE = import.meta.dirname;
const REPO = path.resolve(HERE, "../..");
// The title bar's version: package.json's unless overridden, e.g. to label a
// recording made before the version bump.
const VERSION =
  process.env.LOACH_DEMO_VERSION ||
  JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")).version;

// Exports of src/lib/tauri.ts that defer to window.__demo when it defines them.
const WRAP = [
  "startChatStream",
  "getSettings",
  "providerModels",
  "modelDetails",
  "listAgents",
  "systemInfo",
  "providersList",
  "engineStatus",
];

function must(code, re, file) {
  if (!re.test(code)) throw new Error(`readme-demo: ${re} not found in ${file}`);
}

function demoPlugin() {
  return {
    name: "loach-readme-demo",
    enforce: "pre",
    transform(code, id) {
      const file = id.split("?")[0].replace(/\\/g, "/");
      if (file.endsWith("/src/lib/tauri.ts")) {
        for (const n of WRAP) {
          const re = new RegExp(`export (async )?function ${n}\\(`);
          must(code, re, file);
          code = code.replace(re, (_m, a) => `${a || ""}function __orig_${n}(`);
          code += `\nexport function ${n}(...a: any[]): any { const o = (globalThis as any).__demo?.${n}; return o ? o(...a) : (__orig_${n} as any)(...a); }\n`;
        }
        return code;
      }
      // The hero greeting: one per scene instead of a random pick.
      if (file.endsWith("/src/App.tsx")) {
        const re = /HERO_GREETINGS\[Math\.floor\(Math\.random\(\) \* HERO_GREETINGS\.length\)\]/;
        must(code, re, file);
        return code.replace(re, "HERO_GREETINGS[(globalThis as any).__demoGreeting?.() ?? 0]");
      }
      // The suggestion pills: always the first set.
      if (file.endsWith("/src/lib/homePills.ts")) {
        const re = /return Math\.min\(SUGGESTION_SETS\.length - 1, Math\.floor\(random\(\) \* SUGGESTION_SETS\.length\)\);/;
        must(code, re, file);
        return code.replace(re, "void random; return 0;");
      }
      return null;
    },
    transformIndexHtml(html) {
      const backend = fs.readFileSync(path.join(HERE, "backend.js"), "utf8");
      return html.replace("<head>", `<head>\n<script>\n${backend}\n</script>`);
    },
  };
}

export default {
  root: REPO,
  plugins: [demoPlugin(), react()],
  define: { __APP_VERSION__: JSON.stringify(VERSION) },
  resolve: { alias: { "@": path.join(REPO, "src") } },
  clearScreen: false,
  logLevel: "warn",
  server: {
    port: 1430,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  // Kept apart from the app's own dev-server cache.
  cacheDir: path.join(os.tmpdir(), "loach-readme-demo", "vite-cache"),
};
