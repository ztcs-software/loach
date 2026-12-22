import type { Attachment } from "@/types";
import { fileToAttachment, FileTooLargeError } from "./files";
import { logger } from "./logger";

/** A file a composer is still reading: a long PDF or Word document takes
 *  seconds, and a message sent meanwhile went without it. */
export interface PendingFile {
  id: number;
  name: string;
}

/** Neither when the user skipped the file. */
export interface FileReadResult {
  attachment?: Attachment;
  error?: string;
}

let lastId = 0;
/** How to skip each file being read, or waiting for its turn, by id. */
const skips = new Map<number, () => void>();

/** Read `files` one after another. `started` gets them all before the first
 *  is opened; `finished` is called once for each. */
export async function readFiles(
  files: File[],
  started: (files: PendingFile[]) => void,
  finished: (id: number, result: FileReadResult) => void,
): Promise<void> {
  const queue = files.map((file) => {
    const id = ++lastId;
    const skipped = new Promise<undefined>((resolve) => {
      skips.set(id, () => {
        finished(id, {});
        resolve(undefined);
      });
    });
    return { id, file, skipped };
  });
  started(queue.map(({ id, file }) => ({ id, name: file.name })));
  for (const { id, file, skipped } of queue) {
    if (!skips.has(id)) continue;
    let result: FileReadResult;
    try {
      // Raced, so a file that never finishes can still be given up on.
      result = { attachment: await Promise.race([fileToAttachment(file), skipped]) };
    } catch (e) {
      result = { error: readError(file, e) };
    }
    if (skips.delete(id)) finished(id, result);
  }
}

/** Go on without a file `readFiles` hasn't finished. */
export function skipFile(id: number) {
  const skip = skips.get(id);
  skips.delete(id);
  skip?.();
}

function readError(file: File, e: unknown): string {
  if (e instanceof FileTooLargeError) return `${e.name} is larger than 20 MB.`;
  // Name the file and surface the underlying reason. A bare "Failed
  // to read file" hid genuine faults — most importantly a TypeError
  // from pdfjs touching an API the webview lacks, which reads
  // identically to a corrupt upload but needs a different fix.
  logger.error("attachment read failed", file.name, e);
  return `Couldn't read ${file.name}: ${e instanceof Error ? e.message : String(e)}`;
}
