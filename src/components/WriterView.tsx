import { useEffect, useRef, useState } from "react";
import { isolateHistory } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";
import {
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronLeft,
  Code,
  Copy,
  Download,
  FileText,
  FileUp,
  History,
  Info,
  Loader2,
  MoreHorizontal,
  PenLine,
  Pencil,
  Plus,
  Search,
  SpellCheck,
  SquarePen,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  EmptyState,
  ErrorState,
  LoadingGrid,
  PAGE_GRID,
  Page,
  PageCount,
  PageHeader,
  PageMenu,
  PageToolbar,
} from "@/components/ui/page";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useConfirm } from "@/components/ConfirmDialog";
import { HtmlPreview, PreviewScripts } from "@/components/HtmlPreview";
import { Markdown } from "@/components/Markdown";
import { AboutDocument, AskBar, SelectionMenu, WriterModelPicker } from "@/components/WriterAsk";
import { WriterEditor } from "@/components/WriterEditor";
import { WriterToolbar } from "@/components/WriterToolbar";
import { dropChatTitle } from "@/lib/autoTitle";
import { saveCodeToFile } from "@/lib/codeExport";
import { decodeTextBytes, fileToAttachment, hasReadableText, withoutCutNote } from "@/lib/files";
import { getDocumentVersion, listDocumentVersions } from "@/lib/tauri";
import { cn, relativeTime } from "@/lib/utils";
import { CODE_LANGUAGES, documentName, exportName, languageLabel, MAX_DOCUMENT_CHARS, TEXT_LANGUAGE } from "@/lib/writer";
import { askWriter, titleDocument } from "@/lib/writerAi";
import { languageOfFile } from "@/lib/writerExtensions";
import { PROOFREAD } from "@/lib/writerPrompts";
import { useChatStore } from "@/stores/chatStore";
import { useLibraryStore } from "@/stores/libraryStore";
import { useToastStore } from "@/stores/toastStore";
import { useUIStore } from "@/stores/uiStore";
import { documentContents, openedDocument, saveWriter, useWriterStore } from "@/stores/writerStore";
import type { WriterDocumentMeta, WriterVersion } from "@/types";

function toastError(title: string, e: unknown) {
  useToastStore.getState().push({ kind: "error", title, body: e instanceof Error ? e.message : String(e) });
}

/** The names of files that are written text rather than code. */
const TEXT_FILE = /\.(md|markdown|mkd|txt|pdf|docx)$/i;

/** Make a document of a file, as attachments read one, and open it. */
async function openFile(file: File) {
  const read = await fileToAttachment(file);
  if (read.kind !== "text") throw new Error("Writer opens text, code, PDF and Word files.");
  if (!hasReadableText(read.data)) throw new Error("There's no text in it.");
  let content = read.data;
  // An attachment is cut sooner than a document has to be. The text of a PDF
  // or a Word file (`bytes`) comes only that long.
  if (read.truncated) {
    content = read.bytes
      ? withoutCutNote(content)
      : decodeTextBytes(new Uint8Array(await file.arrayBuffer()), navigator.language);
  }
  content = content.replace(/\r\n?/g, "\n");
  if (content.length > MAX_DOCUMENT_CHARS) throw new Error("It's longer than 500,000 characters, the most a document holds.");
  const isText = TEXT_FILE.test(file.name);
  await useWriterStore.getState().create({
    title: isText ? file.name.replace(TEXT_FILE, "") : file.name,
    content,
    language: isText ? TEXT_LANGUAGE : (languageOfFile(file.name) ?? "text"),
  });
  if (read.truncated && read.bytes) {
    useToastStore.getState().push({
      kind: "info",
      title: `Only the start of ${file.name} was opened`,
      body: `It's longer than Loach reads of such a file: ${content.length.toLocaleString()} characters.`,
    });
  }
}

/** What both the list and an open document can do with a document. */
function useDocumentActions(doc: WriterDocumentMeta) {
  const { confirm, prompt } = useConfirm();
  const name = documentName(doc);
  return {
    rename: async () => {
      const title = await prompt({ title: "Rename document", defaultValue: doc.title, placeholder: name, maxLength: 200 });
      if (title !== null) useWriterStore.getState().rename(doc.id, title);
    },
    duplicate: async () => {
      try {
        const { text, about } = await documentContents(doc.id);
        await useWriterStore.getState().create({ title: `${name} (copy)`, content: text, language: doc.language, about });
      } catch (e) {
        toastError("Couldn't duplicate the document", e);
      }
    },
    exportFile: async () => {
      try {
        await saveCodeToFile((await documentContents(doc.id)).text, doc.language, exportName(doc));
      } catch (e) {
        toastError("Couldn't export the document", e);
      }
    },
    remove: async () => {
      const ok = await confirm({
        title: `Delete “${name}”?`,
        body: "The document and its version history are removed permanently.",
        confirmLabel: "Delete document",
        destructive: true,
      });
      if (!ok) return;
      try {
        await useWriterStore.getState().remove(doc.id);
      } catch (e) {
        toastError("Couldn't delete the document", e);
      }
    },
  };
}

/**
 * Writer: documents to write in, saved as they're typed (`writerStore`). The
 * list, or the one that's open.
 */
export function WriterView() {
  const open = useWriterStore((s) => s.documents.find((d) => d.id === s.openId));
  return open ? <DocumentPage key={open.id} doc={open} /> : <DocumentList />;
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

function DocumentList() {
  const documents = useWriterStore((s) => s.documents);
  const loaded = useWriterStore((s) => s.loaded);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const load = () => {
    setLoadError(null);
    useWriterStore
      .getState()
      .load()
      .catch((e) => setLoadError(e instanceof Error ? e.message : String(e)));
  };
  useEffect(load, []);

  const words = query.trim().toLowerCase();
  const shown = documents.filter((d) => documentName(d).toLowerCase().includes(words));

  return (
    <Page>
      <PageHeader
        icon={PenLine}
        title="Writer"
        description="Write text or code, with a model to help when you ask it to. Documents are saved as you type, on this computer, with earlier versions to go back to."
        actions={<NewDocumentMenu />}
      />
      {loadError ? (
        <ErrorState title="Couldn't load your documents" message={loadError} onRetry={load} />
      ) : !loaded ? (
        <LoadingGrid />
      ) : documents.length === 0 ? (
        <EmptyState
          icon={<PenLine className="h-7 w-7 text-foreground/45" />}
          title="No documents yet"
          description="Start with an empty page, or open a file: text, code, PDF or Word."
          action={<NewDocumentMenu />}
        />
      ) : (
        <>
          <PageToolbar>
            <PageCount count={documents.length} one="document" many="documents" />
            <div className="relative w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 z-10 h-3.5 w-3.5 -translate-y-1/2 text-foreground/40" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Search documents by title"
                placeholder="Search by title…"
                className="h-9 rounded-xl border-foreground/10 bg-foreground/[0.03] pl-9"
              />
            </div>
          </PageToolbar>
          {shown.length === 0 ? (
            <p className="text-sm text-foreground/55">No document is called “{query.trim()}”.</p>
          ) : (
            <div className={PAGE_GRID}>
              {shown.map((d) => (
                <DocumentCard key={d.id} doc={d} />
              ))}
            </div>
          )}
        </>
      )}
    </Page>
  );
}

function NewDocumentMenu() {
  const fileInput = useRef<HTMLInputElement>(null);
  const create = (language: string) =>
    void useWriterStore
      .getState()
      .create({ language })
      .catch((e) => toastError("Couldn't make the document", e));
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button>
            <Plus />
            New document
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        {/* The new document's editor takes the keyboard; the menu's button,
            which the page changes under, mustn't take it back. */}
        <DropdownMenuContent align="end" className="min-w-[180px]" onCloseAutoFocus={(e) => e.preventDefault()}>
          <DropdownMenuItem onSelect={() => create(TEXT_LANGUAGE)}>
            <FileText className="h-4 w-4" /> Text
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Code className="h-4 w-4" /> Code
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {CODE_LANGUAGES.map((l) => (
                <DropdownMenuItem key={l.id} onSelect={() => create(l.id)}>
                  {l.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => fileInput.current?.click()}>
            <FileUp className="h-4 w-4" /> From a file…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <input
        ref={fileInput}
        type="file"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void openFile(file).catch((err) => toastError(`Couldn't open ${file.name}`, err));
        }}
      />
    </>
  );
}

function DocumentCard({ doc }: { doc: WriterDocumentMeta }) {
  const actions = useDocumentActions(doc);
  const isText = doc.language === TEXT_LANGUAGE;
  const name = documentName(doc);
  // A name taken from the first line isn't said twice.
  const rest = doc.title.trim() ? doc.excerpt : doc.excerpt.trimStart().split("\n").slice(1).join("\n");
  // From its first line with something on it, and in text without the gaps.
  const excerpt = (isText ? rest.replace(/\n\s*\n/g, "\n") : rest).replace(/^\s*\n/, "").trimEnd();
  const open = () =>
    void useWriterStore
      .getState()
      .open(doc.id)
      .catch((e) => toastError("Couldn't open the document", e));

  return (
    <article className="group relative flex h-full flex-col rounded-2xl border border-foreground/10 bg-foreground/[0.025] p-5 transition-colors hover:border-foreground/20 hover:bg-foreground/[0.04]">
      <button
        type="button"
        onClick={open}
        aria-label={`Open document: ${name}`}
        className="absolute inset-0 cursor-pointer rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      <h3 className="line-clamp-1 break-all text-md font-semibold text-foreground/90">{name}</h3>
      <p
        className={cn(
          "mt-2 line-clamp-3 whitespace-pre-wrap break-words leading-relaxed text-foreground/60",
          isText ? "text-[13px]" : "font-mono text-xs",
        )}
      >
        {excerpt}
      </p>
      <div className="flex-1" />
      <footer className="mt-4 flex items-center gap-2 border-t border-foreground/[0.06] pt-3 text-2xs text-foreground/50">
        <span className="min-w-0 flex-1 truncate">
          {isText ? count(doc.words, "word") : `${languageLabel(doc.language)} · ${count(doc.lines, "line")}`}
          {" · "}
          <span title={new Date(doc.updated_at).toLocaleString()}>{relativeTime(doc.updated_at)}</span>
        </span>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Document actions"
              className="relative -m-1 rounded-md p-1 text-foreground/45 transition-colors hover:bg-foreground/10 hover:text-foreground"
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => void actions.rename()}>
              <Pencil className="h-4 w-4" /> Rename
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void actions.duplicate()}>
              <Copy className="h-4 w-4" /> Duplicate
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void actions.exportFile()}>
              <Download className="h-4 w-4" /> Export…
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void actions.remove()} className="text-destructive focus:text-destructive">
              <Trash2 className="h-4 w-4" /> Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </footer>
    </article>
  );
}

function count(n: number, one: string): string {
  return `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;
}

// ---------------------------------------------------------------------------
// An open document
// ---------------------------------------------------------------------------

/** An open document without a title gets one from the model once its text has
 *  been left alone this long and there's this much of it; a shorter one when
 *  the user leaves it. */
const TITLE_AFTER_MS = 5_000;
const TITLE_FROM_CHARS = 200;

function DocumentPage({ doc }: { doc: WriterDocumentMeta }) {
  const actions = useDocumentActions(doc);
  const view = useRef<EditorView | null>(null);
  const titleField = useRef<HTMLInputElement>(null);
  const [previewing, setPreviewing] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const asking = useWriterStore((s) => s.asking);
  // The page whose scripts may run: another text has them off again.
  const [scriptsFor, setScriptsFor] = useState<string | null>(null);

  // `doc` is a new object after every save.
  useEffect(() => {
    if (doc.title.trim() || doc.chars < TITLE_FROM_CHARS) return;
    const timer = setTimeout(() => {
      // Not while the user is about to type one.
      if (document.activeElement !== titleField.current) titleDocument(doc.id);
    }, TITLE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [doc]);
  useEffect(
    () => () => {
      // Once its editor is really gone: in development React also runs this as
      // the page opens.
      setTimeout(() => {
        if (!openedDocument(doc.id)?.view) titleDocument(doc.id);
      });
    },
    [doc.id],
  );

  const isText = doc.language === TEXT_LANGUAGE;
  const isHtml = doc.language === "html";
  const preview = previewing && (isText || isHtml);
  const text = preview ? (view.current?.state.doc.toString() ?? "") : "";

  const copy = async () => {
    try {
      await navigator.clipboard.writeText((await documentContents(doc.id)).text);
      useToastStore.getState().push({ kind: "info", title: "Copied the document" });
    } catch (e) {
      toastError("Couldn't copy", e);
    }
  };

  /** Attach the document, as it is now, to a new chat. */
  const discuss = async () => {
    try {
      const { text } = await documentContents(doc.id);
      // As a file dropped there: a long one is cut the same way, and says so.
      const attachment = await fileToAttachment(new File([text], exportName(doc), { type: "text/plain" }));
      useUIStore.getState().setSidebarTab("chats");
      await useChatStore.getState().newSession({ spaceId: null });
      useUIStore.getState().primeComposer("", [attachment]);
    } catch (e) {
      toastError("Couldn't start the chat", e);
    }
  };

  /** Code goes in as a file: a text is shown as Markdown there. */
  const saveToLibrary = async () => {
    const { text } = await documentContents(doc.id);
    const item = await useLibraryStore.getState().saveToLibrary({
      kind: isText ? "text" : "file",
      title: isText ? documentName(doc) : exportName(doc),
      mime: isText ? "text/markdown" : "text/plain",
      media: "text",
      content: text,
      size: new TextEncoder().encode(text).length,
    });
    if (item?.truncated) {
      useToastStore.getState().push({
        kind: "info",
        title: "Only the start was saved to Library",
        body: "The document is longer than the 200,000 characters it holds of one text.",
      });
    }
  };

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-2 px-3">
        <Button
          variant="ghost"
          size="icon"
          onClick={() => useWriterStore.getState().close()}
          aria-label="All documents"
          title="All documents"
          className="h-8 w-8 shrink-0 text-foreground/55 hover:text-foreground"
        >
          <ChevronLeft />
        </Button>
        <input
          ref={titleField}
          value={doc.title}
          onFocus={() => dropChatTitle(doc.id)}
          onChange={(e) => useWriterStore.getState().rename(doc.id, e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            // Or the same press goes on to type a line break there.
            e.preventDefault();
            view.current?.focus();
          }}
          maxLength={200}
          aria-label="Title"
          placeholder={documentName(doc)}
          className="h-8 min-w-0 flex-1 truncate rounded-lg bg-transparent px-2 text-md font-semibold text-foreground/90 placeholder:text-foreground/50 hover:bg-foreground/[0.04] focus:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <SaveStatus />
        {preview && isHtml && (
          <PreviewScripts running={scriptsFor === text} onToggle={() => setScriptsFor(scriptsFor === text ? null : text)} />
        )}
        {(isText || isHtml) && (
          <Tabs value={preview ? "preview" : "write"} onValueChange={(v) => setPreviewing(v === "preview")}>
            <TabsList className="h-8 rounded-lg p-0.5">
              <TabsTrigger value="write" className="rounded-md px-2.5 py-1 text-xs">
                Write
              </TabsTrigger>
              <TabsTrigger value="preview" className="rounded-md px-2.5 py-1 text-xs">
                Preview
              </TabsTrigger>
            </TabsList>
          </Tabs>
        )}
        <WriterModelPicker />
        <PageMenu label="Document actions">
          <DropdownMenuItem onSelect={() => setAboutOpen(true)}>
            <Info className="h-4 w-4" /> About this document
          </DropdownMenuItem>
          {isText && (
            <DropdownMenuItem
              disabled={!!asking}
              onSelect={() => {
                setPreviewing(false);
                askWriter(doc.id, PROOFREAD, "document");
              }}
            >
              <SpellCheck className="h-4 w-4" /> Proofread
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => setVersionsOpen(true)}>
            <History className="h-4 w-4" /> Version history
          </DropdownMenuItem>
          <DropdownMenuItem disabled={doc.chars === 0} onSelect={() => void discuss()}>
            <SquarePen className="h-4 w-4" /> Discuss in chat
          </DropdownMenuItem>
          <DropdownMenuItem disabled={doc.chars === 0} onSelect={() => void saveToLibrary()}>
            <BookmarkPlus className="h-4 w-4" /> Save to Library
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void copy()}>
            <Copy className="h-4 w-4" /> Copy text
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void actions.exportFile()}>
            <Download className="h-4 w-4" /> Export…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void actions.duplicate()}>
            <FileText className="h-4 w-4" /> Duplicate
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void actions.remove()} className="text-destructive focus:text-destructive">
            <Trash2 className="h-4 w-4" /> Delete
          </DropdownMenuItem>
        </PageMenu>
      </header>

      {!preview && <WriterToolbar isText={isText} view={view} />}
      {/* Hidden rather than gone under the preview, which reads its text. */}
      <WriterEditor id={doc.id} language={doc.language} viewRef={view} className={preview ? "hidden" : undefined} />
      {preview && isText && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-[46rem] px-6 pb-16 pt-4">
            <Markdown content={text} math className="text-md" />
          </div>
        </div>
      )}
      {preview && isHtml && <HtmlPreview html={text} scripts={scriptsFor === text} />}

      {!preview && <SelectionMenu doc={doc} view={view} />}
      {!preview && <AskBar doc={doc} view={view} />}

      <footer className="flex h-9 shrink-0 items-center justify-between gap-3 px-4 text-2xs tabular-nums text-foreground/50">
        <span>
          {isText ? count(doc.words, "word") : count(doc.lines, "line")} · {count(doc.chars, "character")}
        </span>
        <LanguageMenu doc={doc} />
      </footer>

      {aboutOpen && <AboutDocument doc={doc} onClose={() => setAboutOpen(false)} />}
      {versionsOpen && <VersionHistory doc={doc} view={view} onClose={() => setVersionsOpen(false)} />}
    </main>
  );
}

function SaveStatus() {
  const state = useWriterStore((s) => s.saveState);
  if (state === "failed") {
    return (
      <button
        type="button"
        onClick={() => void saveWriter()}
        className="shrink-0 rounded-md px-1.5 py-0.5 text-xs font-medium text-destructive hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        Not saved · Try again
      </button>
    );
  }
  return (
    <span className="flex shrink-0 items-center gap-1 text-xs text-foreground/45">
      {state === "saved" ? (
        <>
          <Check className="h-3 w-3" /> Saved
        </>
      ) : (
        "Saving…"
      )}
    </span>
  );
}

function LanguageMenu({ doc }: { doc: WriterDocumentMeta }) {
  const pick = (language: string) => useWriterStore.getState().setLanguage(doc.id, language);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Language: ${languageLabel(doc.language)}`}
          className="flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {languageLabel(doc.language)}
          <ChevronDown className="h-3 w-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top">
        {[{ id: TEXT_LANGUAGE, label: "Text" }, ...CODE_LANGUAGES].map((l) => (
          <DropdownMenuItem key={l.id} onSelect={() => pick(l.id)}>
            <Check className={cn("h-3.5 w-3.5", l.id !== doc.language && "invisible")} /> {l.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ---------------------------------------------------------------------------
// Version history
// ---------------------------------------------------------------------------

/** What a version was kept before, where that's worth saying. */
const VERSION_REASONS: Record<WriterVersion["reason"], string | null> = {
  ai: "Before an AI edit",
  restore: "Before another version was restored",
  time: null,
};

function VersionHistory({
  doc,
  view,
  onClose,
}: {
  doc: WriterDocumentMeta;
  view: React.RefObject<EditorView | null>;
  onClose: () => void;
}) {
  const [versions, setVersions] = useState<WriterVersion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  /** The selected version's text, once read. */
  const [text, setText] = useState<string | null>(null);

  useEffect(() => {
    let gone = false;
    // What's being typed first: saving it can keep one more version.
    void saveWriter()
      .then(() => listDocumentVersions(doc.id))
      .then((list) => {
        if (gone) return;
        setVersions(list);
        setSelected(list[0]?.id ?? null);
      })
      .catch((e) => !gone && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      gone = true;
    };
  }, [doc.id]);

  useEffect(() => {
    if (!selected) return;
    let gone = false;
    setText(null);
    getDocumentVersion(selected)
      .then((t) => !gone && setText(t))
      .catch((e) => !gone && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      gone = true;
    };
  }, [selected]);

  const restore = async () => {
    const opened = openedDocument(doc.id);
    if (text === null || !view.current || !opened) return;
    // The text on the page is what this replaces: it's kept as a version,
    // which the database takes from what it has.
    if (!(await saveWriter())) {
      setError("The document as it is now couldn't be saved, so nothing was restored.");
      return;
    }
    opened.keep = "restore";
    view.current.dispatch({
      changes: { from: 0, to: view.current.state.doc.length, insert: text },
      selection: { anchor: 0 },
      scrollIntoView: true,
      annotations: isolateHistory.of("full"),
      // All of it, also a passage a change is proposed for.
      filter: false,
    });
    onClose();
    if (await saveWriter()) {
      useToastStore.getState().push({
        kind: "info",
        title: "Version restored",
        body: "The text it replaced is in the version history too.",
      });
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex h-[80vh] max-w-4xl flex-col gap-0 p-0">
        <DialogHeader className="border-b border-foreground/[0.07] px-6 pb-4 pt-6 pr-14">
          <DialogTitle>Version history</DialogTitle>
          <DialogDescription>
            Loach keeps the text every ten minutes while you write, before an AI edit and before a version is restored:
            the newest 50 of each document.
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="px-6 pt-4 text-[13px] text-destructive">
            {error}
          </p>
        )}
        {!versions ? (
          !error && <Loader2 className="m-auto h-5 w-5 animate-spin text-foreground/45" />
        ) : versions.length === 0 ? (
          <p className="m-auto px-6 text-sm text-foreground/55">No earlier versions yet.</p>
        ) : (
          <div className="flex min-h-0 flex-1">
            <ul className="w-60 shrink-0 space-y-0.5 overflow-y-auto border-r border-foreground/[0.07] p-3">
              {versions.map((v) => (
                <li key={v.id}>
                  <button
                    type="button"
                    onClick={() => setSelected(v.id)}
                    aria-current={v.id === selected || undefined}
                    className={cn(
                      "w-full rounded-xl px-3 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      v.id === selected ? "bg-foreground/10" : "hover:bg-foreground/[0.05]",
                    )}
                  >
                    <span className="block text-[13px] text-foreground/85">
                      {new Date(v.saved_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                    </span>
                    <span className="block text-2xs text-foreground/50">
                      {count(v.words, "word")}
                      {VERSION_REASONS[v.reason] && ` · ${VERSION_REASONS[v.reason]}`}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="flex min-w-0 flex-1 flex-col">
              <pre
                className={cn(
                  "min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words px-6 py-4 leading-relaxed text-foreground/80",
                  doc.language === TEXT_LANGUAGE ? "font-sans text-sm" : "font-mono text-xs",
                )}
              >
                {text}
              </pre>
              <div className="flex justify-end border-t border-foreground/[0.07] px-6 py-3.5">
                <Button onClick={() => void restore()} disabled={text === null}>
                  Restore this version
                </Button>
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
