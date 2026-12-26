// Every installer carries THIRD-PARTY-NOTICES.md, the notices the licenses
// of Loach's dependencies ask for. It's written by a script and checked in, so
// a dependency changed without running it again ships the wrong notices.

import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));

it("THIRD-PARTY-NOTICES.md was written for the current dependencies", () => {
  const { stderr } = spawnSync(process.execPath, ["scripts/third-party-licenses.mjs", "--check"], {
    cwd: root,
    encoding: "utf8",
  });
  expect(stderr).toBe("");
});

it("every installer carries it", () => {
  const { bundle } = JSON.parse(readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8")) as {
    bundle: { resources?: Record<string, string> };
  };
  const [source] = Object.entries(bundle.resources ?? {}).find(([, to]) => to === "THIRD-PARTY-NOTICES.md") ?? [];
  expect(source && existsSync(path.join(root, "src-tauri", source))).toBe(true);
});
