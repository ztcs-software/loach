/**
 * pdf.js's character maps (CMaps), for PDFs whose Chinese, Japanese or
 * Korean fonts name one instead of embedding it: without them that text was
 * dropped, unread and undrawn, with no error.
 *
 * pdf.js would `fetch` them from a URL, which the window's CSP refuses
 * (`connect-src` is the IPC bridge only). So each is a script chunk of its
 * own, its bytes as base64, imported when a PDF asks for it.
 */
const CMAPS = import.meta.glob<string>("/node_modules/pdfjs-dist/cmaps/*.bcmap", {
  query: "?url&inline",
  import: "default",
});

/** pdf.js's `BinaryDataFactory`, serving the bundled CMaps. It also asks for
 *  standard fonts and wasm decoders, which Loach has never shipped: refused,
 *  as its own factory did without a URL for them. */
export class BundledCMaps {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const load = kind === "cMapUrl" ? CMAPS[`/node_modules/pdfjs-dist/cmaps/${filename}`] : undefined;
    if (!load) throw new Error(`Not bundled with Loach: ${filename}`);
    const dataUrl = await load();
    return Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(",") + 1)), (c) => c.charCodeAt(0));
  }
}
