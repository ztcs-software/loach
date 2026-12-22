import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { BundledCMaps } from "./pdfCMaps";

const dir = "node_modules/pdfjs-dist/cmaps";

// pdf.js only warns when a CMap can't be had, and the text goes missing: a
// pdfjs update that moves or renames them must fail here instead.
it("serves pdf.js its CMaps byte for byte", async () => {
  const maps = new BundledCMaps();
  const names = readdirSync(dir).filter((n) => n.endsWith(".bcmap"));
  expect(names).toContain("90ms-RKSJ-H.bcmap");
  for (const filename of names) {
    const bytes = await maps.fetch({ kind: "cMapUrl", filename });
    expect(Buffer.from(bytes).equals(readFileSync(`${dir}/${filename}`)), filename).toBe(true);
  }
});

it("refuses what isn't bundled", async () => {
  const maps = new BundledCMaps();
  await expect(maps.fetch({ kind: "cMapUrl", filename: "No-Such-Map.bcmap" })).rejects.toThrow("Not bundled");
  await expect(maps.fetch({ kind: "wasmUrl", filename: "openjpeg.wasm" })).rejects.toThrow("Not bundled");
});
