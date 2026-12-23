// Voice dictation on macOS needs three things in the bundle that nothing else
// checks: without the two usage texts WebKit refuses it before macOS asks the
// user, and without the entitlement the hardened runtime blocks the
// microphone. Nobody on the team can see it fail.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const tauriDir = path.join(fileURLToPath(new URL("..", import.meta.url)), "src-tauri");
const read = (file: string) => readFileSync(path.join(tauriDir, file), "utf8");

describe("macOS dictation", () => {
  it("says why it wants the microphone and speech recognition", () => {
    const plist = read("Info.plist");
    for (const key of ["NSMicrophoneUsageDescription", "NSSpeechRecognitionUsageDescription"]) {
      expect(plist).toMatch(new RegExp(`<key>${key}</key>\\s*<string>[^<]+</string>`));
    }
  });

  it("is signed with the microphone entitlement", () => {
    const { bundle } = JSON.parse(read("tauri.conf.json")) as { bundle: { macOS: { entitlements: string } } };
    const plist = read(bundle.macOS.entitlements);
    expect(plist).toMatch(/<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/);
    // Some macOS versions can't parse a comment in it, and won't start the app.
    expect(plist).not.toContain("<!--");
  });
});
