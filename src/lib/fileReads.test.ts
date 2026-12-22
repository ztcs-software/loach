import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Attachment } from "@/types";
import { fileToAttachment, FileTooLargeError } from "./files";
import { readFiles, skipFile, type FileReadResult, type PendingFile } from "./fileReads";

vi.mock("./files", async (original) => ({
  ...(await original<typeof import("./files")>()),
  fileToAttachment: vi.fn(),
}));

const attachment = (name: string): Attachment => ({ kind: "text", name, mime: "text/plain", data: name });

describe("readFiles", () => {
  let reading: PendingFile[];
  let results: Record<string, FileReadResult>;
  /** Start reading files of these names; resolves once all are done. */
  const read = (...names: string[]) =>
    readFiles(
      names.map((n) => new File([n], n)),
      (files) => (reading = files),
      (id, result) => (results[reading.find((f) => f.id === id)!.name] = result),
    );

  beforeEach(() => {
    reading = [];
    results = {};
    vi.mocked(fileToAttachment).mockReset().mockImplementation(async (f) => attachment(f.name));
  });

  it("lists every file before the first is read", async () => {
    const done = read("a", "b");
    expect(reading.map((f) => f.name)).toEqual(["a", "b"]);
    expect(results).toEqual({});
    await done;
    expect(results).toEqual({ a: { attachment: attachment("a") }, b: { attachment: attachment("b") } });
  });

  it("reports a file it can't read and goes on to the next", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(fileToAttachment)
      .mockRejectedValueOnce(new FileTooLargeError("a", 1))
      .mockRejectedValueOnce(new Error("bad xref"));
    await read("a", "b", "c");
    expect(results).toEqual({
      a: { error: "a is larger than 20 MB." },
      b: { error: "Couldn't read b: bad xref" },
      c: { attachment: attachment("c") },
    });
  });

  it("goes on without a skipped file, being read or still waiting", async () => {
    vi.mocked(fileToAttachment).mockImplementationOnce(() => new Promise(() => {}));
    const done = read("stuck", "waiting", "last");
    skipFile(reading[1].id);
    skipFile(reading[0].id);
    skipFile(reading[0].id);
    await done;
    expect(results).toEqual({ stuck: {}, waiting: {}, last: { attachment: attachment("last") } });
    expect(vi.mocked(fileToAttachment)).toHaveBeenCalledTimes(2);
  });
});
