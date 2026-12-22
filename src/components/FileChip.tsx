import { File, FileText, Image as ImageIcon, Loader2 } from "lucide-react";
import { AttachmentActions } from "./AttachmentActions";
import {
  ChipRemove,
  composerChipClass,
  composerChipIconClass,
} from "./ComposerChip";
import { skipFile, type PendingFile } from "@/lib/fileReads";
import { cn } from "@/lib/utils";
import type { Attachment } from "@/types";

function AttachmentIcon({ kind }: { kind: Attachment["kind"] }) {
  const cls = composerChipIconClass("attachment");
  if (kind === "image") return <ImageIcon className={cls} />;
  if (kind === "text") return <FileText className={cls} />;
  return <File className={cls} />;
}

/** A file still being read, where its chip will be. */
export function ReadingChip({ file }: { file: PendingFile }) {
  return (
    <div className={composerChipClass("attachment")} title={`Reading ${file.name}`}>
      <Loader2 className={cn(composerChipIconClass("attachment"), "animate-spin")} />
      <span>Reading</span>
      <span className="max-w-[140px] truncate">{file.name}</span>
      <ChipRemove label={`Don't attach ${file.name}`} onClick={() => skipFile(file.id)} />
    </div>
  );
}

export function FileChip({
  attachment,
  onRemove,
}: {
  attachment: Attachment;
  onRemove: () => void;
}) {
  return (
    <AttachmentActions
      attachment={attachment}
      className={composerChipClass("attachment")}
      after={<ChipRemove label={`Remove ${attachment.name}`} onClick={onRemove} />}
    >
      <AttachmentIcon kind={attachment.kind} />
      <span className="max-w-[140px] truncate">{attachment.name}</span>
      {attachment.truncated && (
        // Subdued amber pill — the document IS attached, the model WILL get
        // a leading slice of it, but the user should know what they uploaded
        // is larger than what reaches the model. Tooltip carries the detail.
        <span
          title="Document exceeded the per-attachment extraction limit; only a leading slice will be sent to the model."
          className="rounded-sm border border-amber-500/30 bg-amber-500/10 px-1 text-2xs font-medium uppercase tracking-wide text-amber-700 dark:text-amber-400"
        >
          truncated
        </span>
      )}
    </AttachmentActions>
  );
}
