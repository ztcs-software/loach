import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookmarkPlus,
  Eye,
  FileText,
  Image as ImageIcon,
  Library,
  MoreHorizontal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { FilePreview } from "@/components/FilePreview";
import { ImagePreview } from "@/components/ImagePreview";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { findAgent } from "@/lib/agents";
import { formatTokens } from "@/lib/contextUsage";
import { endsWithCutNote, SPACE_BYTES_CAP } from "@/lib/files";

/** The cap as the copy says it, from the constant the check uses. */
const CAP_LABEL = `${SPACE_BYTES_CAP / (1024 * 1024)} MB`;
import { FULL_TEXT_SHARE, retrievalBudgetTokens, sourcesVerdict, sourceTokens, spaceSourceCount } from "@/lib/sources";
import { cn, formatBytes } from "@/lib/utils";
import { expandSources, useLibraryStore } from "@/stores/libraryStore";
import { useModelsStore } from "@/stores/modelsStore";
import { useAgentStore } from "@/stores/agentStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useUIStore } from "@/stores/uiStore";
import {
  type LibraryItemMeta,
  type LibrarySource,
  type RetrievalMode,
  type Space,
  type SpaceFile,
} from "@/types";
import { chatNumCtx, MODE_LABELS, useNewChatModelCtx } from "./ChatSources";
import { LibraryPicker } from "./LibraryPicker";
import { DatasetIcon, ItemIcon, itemTokens, mixLabel, TruncatedBadge, typeLabel } from "./libraryUi";

/** Stable stand-in while a Space's links load: a fresh `[]` each render made
 *  the source estimate below recompute on every render. */
const NO_LINKS: LibrarySource[] = [];

/**
 * The Sources tab of a Space: its own uploads plus Library items and
 * datasets linked to it, each switchable on and off, and how all of them
 * reach the model. Uploads live in the Space; Library sources are links —
 * edited in the Library, seen here on the next message.
 */
export function SpaceSourcesTab({
  space,
  files,
  filesLoaded,
  filesError,
  onRetryFiles,
  onUpload,
  onRemoveFile,
}: {
  space: Space;
  files: SpaceFile[];
  /** False until the Space's uploads have been read: until then (or when the
   *  read failed, `filesError`) there's no knowing what's there or how much
   *  of the 200 MB it uses. */
  filesLoaded: boolean;
  filesError: string | null;
  onRetryFiles: () => void;
  onUpload: (files: FileList) => Promise<void>;
  onRemoveFile: (fileId: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [previewing, setPreviewing] = useState<SpaceFile | null>(null);

  const items = useLibraryStore((s) => s.items);
  const datasets = useLibraryStore((s) => s.datasets);
  const sources = useLibraryStore((s) => s.sources[`space:${space.id}`]);
  const ensureSources = useLibraryStore((s) => s.ensureSources);
  const addSources = useLibraryStore((s) => s.addSources);
  const removeSource = useLibraryStore((s) => s.removeSource);
  const setSourceEnabled = useLibraryStore((s) => s.setSourceEnabled);
  const openPreview = useLibraryStore((s) => s.openPreview);
  const setViewingDataset = useLibraryStore((s) => s.setViewingDataset);
  const saveToLibrary = useLibraryStore((s) => s.saveToLibrary);
  const setFileEnabled = useSpaceStore((s) => s.setFileEnabled);
  const setSpaceTab = useSpaceStore((s) => s.setSpaceTab);
  // The window of the model a new chat here starts on, which a chat's send
  // layers under the Space's — and the Space's default agent's over both.
  const savedAgents = useAgentStore((s) => s.agents);
  const agent = findAgent(space.default_agent_id, savedAgents);
  const modelNumCtx = useNewChatModelCtx(space, agent);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    setLoadError(null);
    ensureSources("space", space.id).catch((e) => setLoadError(e instanceof Error ? e.message : String(e)));
  }, [space.id, ensureSources]);

  const byId = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  const dsById = useMemo(() => new Map(datasets.map((d) => [d.id, d])), [datasets]);
  const links = sources ?? NO_LINKS;

  // What the model gets: enabled uploads + enabled links, each item once.
  // The count includes images (they reach the model too) so it matches the
  // page's and the composer's; only text adds tokens — priced as the send
  // prices them (chars/4 called CJK text "full text" that a send excerpted).
  const { tokens, count } = useMemo(() => {
    const docs = [
      ...files
        .filter((f) => f.enabled && f.kind === "text")
        .map((f) => ({ chars: f.data.length, text: f.data, title: f.name })),
      ...expandSources(links, datasets, items).filter((it) => it.media === "text"),
    ];
    return { tokens: sourceTokens(docs), count: spaceSourceCount(files, links, datasets, items) };
  }, [files, links, datasets, items]);

  const numCtx = chatNumCtx(agent?.params_json, space.default_params_json, modelNumCtx);
  const verdict = sourcesVerdict(space.retrieval_mode, tokens, numCtx);
  const threshold = Math.round(numCtx * FULL_TEXT_SHARE);
  const totalBytes = files.reduce((acc, f) => acc + f.size, 0);
  const atCap = totalBytes >= SPACE_BYTES_CAP;

  const handlePick = async (list: FileList) => {
    setBusy(true);
    try {
      await onUpload(list);
    } finally {
      setBusy(false);
    }
  };

  const openDataset = (id: string) => {
    setViewingDataset(id);
    useSpaceStore.getState().setViewingSpace(null);
    useModelsStore.getState().setViewingModel(null);
    useUIStore.getState().setSidebarTab("library");
  };

  // A failed link load isn't "no sources": the Space may well have some.
  const linksFailed = !sources && !!loadError;
  // Nor is a failed (or unfinished) read of the uploads.
  const empty = filesLoaded && files.length === 0 && links.length === 0 && !linksFailed;

  return (
    <div className="space-y-4">
      <p className="text-xs text-foreground/55">
        Reference material for every chat in this Space. Uploads belong to the Space; Library
        sources stay linked, so edits in the Library reach these chats too. Switch a source off to
        keep it here without using it.
      </p>

      {/* How sources reach the model — the mode is set on the Settings tab
          with the Space's other settings; here it's shown beside what it
          does to these sources, with a way back to change it. */}
      <div className="rounded-xl border border-foreground/10 bg-foreground/[0.02] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground/85">How sources reach the model</div>
            <p className="mt-0.5 text-xs text-foreground/50">{MODE_LABELS[space.retrieval_mode].hint}</p>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <span className="rounded-full bg-foreground/[0.06] px-2.5 py-0.5 font-medium text-foreground/75">
              {MODE_LABELS[space.retrieval_mode].label}
            </span>
            <button
              type="button"
              onClick={() => setSpaceTab(space.id, "settings")}
              className="text-foreground/55 underline underline-offset-2 transition-colors hover:text-foreground"
            >
              Change in Settings
            </button>
          </div>
        </div>
        {count > 0 && (
          <div className="mt-3">
            <div className="flex items-center justify-between text-xs text-foreground/50">
              <span>
                ~{formatTokens(tokens)} tokens in {count} source{count === 1 ? "" : "s"} ·{" "}
                <span className="font-medium text-foreground/70">
                  {verdict === "full"
                    ? "the model reads them in full"
                    : verdict === "cut"
                      ? "too big to read in full, so they're cut to fit"
                      : `the model gets ~${formatTokens(retrievalBudgetTokens(numCtx))} tokens of the most relevant excerpts per message`}
                </span>
              </span>
              <span className="tabular-nums">{formatTokens(numCtx)} window</span>
            </div>
            <div className="relative mt-1.5 h-1.5 overflow-hidden rounded-full bg-foreground/[0.07]">
              <div
                className={cn(
                  "h-full rounded-full transition-[width] duration-300",
                  tokens <= threshold ? "bg-primary/70" : "bg-amber-400/80",
                )}
                style={{ width: `${Math.min(100, Math.max(2, (tokens / numCtx) * 100))}%` }}
              />
              <div
                aria-hidden
                className="absolute inset-y-0 w-px bg-foreground/40"
                style={{ left: `${FULL_TEXT_SHARE * 100}%` }}
                title="Auto switches to excerpts past this point"
              />
            </div>
          </div>
        )}
      </div>

      {/* Add row */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-foreground/15 bg-foreground/[0.02] px-4 py-3">
        <div className="flex items-center gap-2.5 text-sm text-foreground/55">
          <Upload className="h-4 w-4" />
          <span>
            {!filesLoaded
              ? filesError
                ? "Uploads couldn't be loaded"
                : "Loading uploads…"
              : atCap
                ? `Reached the ${CAP_LABEL} upload limit`
                : `${formatBytes(totalBytes)} of ${CAP_LABEL} uploaded · ${links.length} from Library`}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => setPickerOpen(true)}
            className="gap-1.5 rounded-lg"
          >
            <Library className="h-3.5 w-3.5" />
            From Library
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => inputRef.current?.click()}
            disabled={!filesLoaded || atCap || busy}
            className="gap-1.5 rounded-lg"
          >
            <Upload className="h-3.5 w-3.5" />
            Upload
          </Button>
        </div>
      </div>

      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) void handlePick(e.target.files);
          e.target.value = "";
        }}
      />

      {filesError && (
        <p className="text-xs text-destructive">
          Couldn't load this Space's uploads: {filesError}{" "}
          <button type="button" onClick={onRetryFiles} className="underline underline-offset-2 hover:text-foreground">
            Retry
          </button>
        </p>
      )}
      {linksFailed && (
        <p className="text-xs text-destructive">
          Couldn't load the Library sources linked to this Space: {loadError}{" "}
          <button
            type="button"
            onClick={() => {
              setLoadError(null);
              ensureSources("space", space.id).catch((e) =>
                setLoadError(e instanceof Error ? e.message : String(e)),
              );
            }}
            className="underline underline-offset-2 hover:text-foreground"
          >
            Retry
          </button>
        </p>
      )}

      {!empty && (
        <ul className="divide-y divide-foreground/[0.06] overflow-hidden rounded-xl border border-foreground/10 bg-foreground/[0.02]">
          {links.map((l) => {
            const ds = l.dataset_id ? dsById.get(l.dataset_id) : undefined;
            const it = l.item_id ? byId.get(l.item_id) : undefined;
            if (!ds && !it) return null;
            const members = ds
              ? ds.item_ids.map((id) => byId.get(id)).filter((i): i is LibraryItemMeta => !!i)
              : [];
            const t = ds ? members.reduce((n, i) => n + itemTokens(i), 0) : itemTokens(it!);
            return (
              <SourceRow
                key={l.id}
                enabled={l.enabled}
                onToggle={(on) => void setSourceEnabled("space", space.id, l.id, on)}
                icon={ds ? <DatasetIcon size="sm" /> : <ItemIcon item={it!} size="sm" />}
                title={ds ? ds.name : it!.title}
                sub={ds ? `Dataset · ${mixLabel(members)}` : `Library · ${typeLabel(it!)}`}
                truncated={it?.truncated}
                tokens={t}
                onOpen={() => (ds ? openDataset(ds.id) : openPreview(it!.id))}
                actions={
                  <RowMenu label={ds ? ds.name : it!.title}>
                    <DropdownMenuItem onSelect={() => (ds ? openDataset(ds.id) : openPreview(it!.id))}>
                      {ds ? <Library className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      {ds ? "Open dataset" : "Preview"}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => void removeSource("space", space.id, l.id)}>
                      <X className="h-4 w-4" /> Remove from Space
                    </DropdownMenuItem>
                  </RowMenu>
                }
              />
            );
          })}
          {files.map((f) => (
            <SourceRow
              key={f.id}
              enabled={f.enabled}
              onToggle={(on) => void setFileEnabled(f.id, space.id, on)}
              icon={
                <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.06] text-foreground/55">
                  {f.kind === "image" ? <ImageIcon className="h-3.5 w-3.5" /> : <FileText className="h-3.5 w-3.5" />}
                </span>
              }
              title={f.name}
              sub={`Uploaded · ${formatBytes(f.size)}`}
              truncated={f.kind === "text" && endsWithCutNote(f.data)}
              tokens={
                f.kind === "text"
                  ? sourceTokens([{ chars: f.data.length, text: f.data }])
                  : f.kind === "image"
                    ? "image"
                    : "unreadable"
              }
              onOpen={() => setPreviewing(f)}
              actions={
                <RowMenu label={f.name}>
                  <DropdownMenuItem onSelect={() => setPreviewing(f)}>
                    <Eye className="h-4 w-4" /> Preview
                  </DropdownMenuItem>
                  {/* An unreadable upload is base64 — as a Library text it
                      would be indexed and sent to models as noise. */}
                  {f.kind !== "file" && (
                    <DropdownMenuItem
                      onSelect={() =>
                        void saveToLibrary({
                          kind: "file",
                          title: f.name,
                          mime: f.mime,
                          media: f.kind === "image" ? "image" : "text",
                          content: f.data,
                          size: f.size,
                          truncated: f.kind === "text" && endsWithCutNote(f.data),
                        })
                      }
                    >
                      <BookmarkPlus className="h-4 w-4" /> Save to Library
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onSelect={() => onRemoveFile(f.id)}
                    className="text-destructive focus:text-destructive"
                  >
                    <Trash2 className="h-4 w-4" /> Delete
                  </DropdownMenuItem>
                </RowMenu>
              }
            />
          ))}
        </ul>
      )}

      {empty && (
        <div className="flex flex-col items-center rounded-xl border border-foreground/10 bg-foreground/[0.015] px-6 py-10 text-center">
          <p className="text-sm font-medium text-foreground/85">No sources yet.</p>
          <p className="mt-1 max-w-sm text-[13px] text-foreground/55">
            Upload files just for this Space, or link datasets, texts, files and links from your
            Library.
          </p>
        </div>
      )}

      <LibraryPicker
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        title="Add from Library"
        description={`Link datasets, texts, files and links to “${space.name}”. Every chat in the Space can use them.`}
        confirmLabel="Add to Space"
        linkedItemIds={links.filter((l) => l.enabled && l.item_id).map((l) => l.item_id!)}
        linkedDatasetIds={links.filter((l) => l.enabled && l.dataset_id).map((l) => l.dataset_id!)}
        offItemIds={links.filter((l) => !l.enabled && l.item_id).map((l) => l.item_id!)}
        offDatasetIds={links.filter((l) => !l.enabled && l.dataset_id).map((l) => l.dataset_id!)}
        numCtx={numCtx}
        spaceId={space.id}
        mode={space.retrieval_mode}
        onConfirm={(sel) => addSources("space", space.id, sel)}
      />
      {previewing && <UploadPreview file={previewing} onClose={() => setPreviewing(null)} />}
    </div>
  );
}

/** Auto / Full text / Excerpts, as a segmented switch — the Space's source
 *  mode on its Settings tab. */
export function SourceModeSwitch({
  value,
  onChange,
}: {
  value: RetrievalMode;
  onChange: (mode: RetrievalMode) => void;
}) {
  return (
    // Toggle buttons in a group, not a radiogroup: that owes arrow keys.
    <div
      role="group"
      aria-label="How sources reach the model"
      className="inline-flex rounded-xl border border-foreground/10 bg-foreground/[0.04] p-0.5"
    >
      {(["auto", "full", "retrieval"] as RetrievalMode[]).map((m) => (
        <button
          key={m}
          type="button"
          aria-pressed={value === m}
          onClick={() => onChange(m)}
          className={cn(
            "rounded-[10px] px-3 py-1 text-xs font-medium transition-colors",
            value === m ? "bg-foreground/[0.10] text-foreground" : "text-foreground/55 hover:text-foreground",
          )}
        >
          {MODE_LABELS[m].label}
        </button>
      ))}
    </div>
  );
}

/** The ⋯ menu every source row carries — a Library link and an upload alike,
 *  where links used to get a bare × and uploads a menu. */
function RowMenu({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Actions for ${label}`}
          className="rounded-md p-1 text-foreground/40 opacity-0 transition-all hover:bg-foreground/10 hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A Space upload, opened the way a Library item opens: images and
 *  unreadable files in the chat's own previews, text in a dialog laid out
 *  like the Library's item preview. Uploads used to have no preview at all. */
function UploadPreview({ file, onClose }: { file: SpaceFile; onClose: () => void }) {
  const onOpenChange = (open: boolean) => !open && onClose();
  if (file.kind === "image") {
    return <ImagePreview open onOpenChange={onOpenChange} data={file.data} mime={file.mime} name={file.name} />;
  }
  if (file.kind === "file") {
    return (
      <FilePreview
        open
        onOpenChange={onOpenChange}
        attachment={{ kind: "file", name: file.name, mime: file.mime, data: file.data }}
      />
    );
  }
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[86vh] max-w-3xl flex-col gap-0 p-0">
        <DialogHeader className="border-b border-foreground/[0.07] px-6 pb-4 pt-6 pr-14">
          <DialogTitle className="text-base leading-snug [overflow-wrap:anywhere]">{file.name}</DialogTitle>
          <DialogDescription className="mt-1 text-xs">
            Uploaded to this Space · {formatBytes(file.size)} · ~
            {formatTokens(sourceTokens([{ chars: file.data.length, text: file.data }]))} tokens{" "}
            {endsWithCutNote(file.data) && <TruncatedBadge />}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-[200px] flex-1 overflow-y-auto px-6 py-5">
          <pre className="whitespace-pre-wrap break-words font-sans text-[13px] leading-relaxed text-foreground/80">
            {file.data}
          </pre>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function SourceRow({
  enabled,
  onToggle,
  icon,
  title,
  sub,
  truncated,
  tokens,
  onOpen,
  actions,
}: {
  enabled: boolean;
  onToggle: (on: boolean) => void;
  icon: React.ReactNode;
  title: string;
  sub: string;
  truncated?: boolean;
  /** Estimated tokens, or a word for a source that isn't text. */
  tokens: number | string;
  onOpen?: () => void;
  actions: React.ReactNode;
}) {
  return (
    <li
      className={cn(
        "group flex items-center gap-3 px-4 py-2.5 text-sm transition-colors hover:bg-foreground/[0.04]",
        !enabled && "opacity-60",
      )}
    >
      <Switch
        checked={enabled}
        onCheckedChange={onToggle}
        aria-label={`Use ${title}`}
        className="scale-[0.8]"
      />
      {icon}
      <button
        type="button"
        onClick={onOpen}
        disabled={!onOpen}
        className="min-w-0 flex-1 text-left disabled:cursor-default"
      >
        <span className="block truncate text-foreground/85">{title}</span>
        <span className="block truncate text-xs text-foreground/45">{sub}</span>
      </button>
      {truncated && <TruncatedBadge />}
      <span className="shrink-0 text-xs tabular-nums text-foreground/40">
        {typeof tokens === "string" ? tokens : `~${formatTokens(tokens)}`}
      </span>
      {actions}
    </li>
  );
}
