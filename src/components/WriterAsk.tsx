import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { EditorView } from "@codemirror/view";
import { ArrowDown, ArrowUp, ChevronDown, Copy, PenLine, Pilcrow, Square, TextCursorInput, TextSelect } from "lucide-react";
import { DefaultModelPicker } from "@/components/DefaultModelPicker";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { dialogEnter, formatShortcut, SHORTCUTS } from "@/lib/shortcuts";
import { TEXT_LANGUAGE } from "@/lib/writer";
import { askWriter, retryProposal, stopWriter, warmWriterModel, writerModel } from "@/lib/writerAi";
import { CODE_ACTIONS, continueAsk, TEXT_ACTIONS, TONES, TRANSLATIONS, type WriterAction, type WriterAsk } from "@/lib/writerPrompts";
import { acceptProposals, dropProposals, goToProposal, type Unplaced } from "@/lib/writerProposals";
import { useChatStore } from "@/stores/chatStore";
import { useModelsStore } from "@/stores/modelsStore";
import { useProvidersStore } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { notifyOnFail, useToastStore } from "@/stores/toastStore";
import { openedDocument, useWriterStore } from "@/stores/writerStore";
import type { WriterDocumentMeta } from "@/types";

/** Sent by Ctrl+J (`KeyboardShortcuts`). */
export const ASK_WRITER_EVENT = "loach:ask-writer";
const ASK_KEYS = formatShortcut(SHORTCUTS.find((s) => s.action === "ask-writer")!);

/** `writerModel`, kept up to date with what it's worked out from. */
function useWriterModel() {
  useSettingsStore((s) => `${s.writer_model} ${s.default_model_choice} ${s.default_provider} ${s.default_model}`);
  useChatStore((s) => s.sessions);
  useModelsStore((s) => s.models);
  useProvidersStore((s) => s.connections);
  return writerModel();
}

/** The model for all of Writer. */
export function WriterModelPicker() {
  const { provider, model } = useWriterModel();
  return (
    <DefaultModelPicker
      provider={provider}
      model={model || null}
      onChange={(p, m) => void useSettingsStore.getState().update("writer_model", `model:${p}:${m}`)}
      allowUnpinned={false}
      unpinnedLabel="Pick a model"
      className="h-8 w-auto min-w-0 max-w-[240px] rounded-lg px-3 text-xs"
    />
  );
}

/** What can be done with the selected text, beside it. */
export function SelectionMenu({ doc, view }: { doc: WriterDocumentMeta; view: React.RefObject<EditorView | null> }) {
  const host = useWriterStore((s) => s.menuHost);
  const asking = useWriterStore((s) => s.asking);
  if (!host || asking) return null;
  const isText = doc.language === TEXT_LANGUAGE;
  const run = (ask: WriterAsk) => {
    askWriter(doc.id, ask);
    view.current?.focus();
  };
  return createPortal(
    <div
      role="toolbar"
      aria-label="Change the selected text"
      // The editor keeps the keyboard, and what's selected in it.
      onMouseDown={(e) => e.preventDefault()}
      onPointerEnter={() => void warmWriterModel()}
      className="glass-menu flex items-center rounded-xl p-1 font-sans text-xs text-foreground/90"
    >
      {(isText ? TEXT_ACTIONS : CODE_ACTIONS).map((a) => (
        <button key={a.label} type="button" onClick={() => run(a)} className={MENU_BUTTON}>
          {a.label}
        </button>
      ))}
      {isText && <ActionMenu label="Tone" actions={TONES} onPick={run} view={view} />}
      {isText && <ActionMenu label="Translate" actions={TRANSLATIONS} onPick={run} view={view} />}
      <button
        type="button"
        onClick={() => window.dispatchEvent(new CustomEvent(ASK_WRITER_EVENT))}
        className={MENU_BUTTON}
      >
        Ask… <span className="opacity-60">{ASK_KEYS}</span>
      </button>
    </div>,
    host,
  );
}

const MENU_BUTTON =
  "flex items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1.5 hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-foreground/10";

function ActionMenu({
  label,
  actions,
  onPick,
  view,
}: {
  label: string;
  actions: readonly WriterAction[];
  onPick: (ask: WriterAsk) => void;
  view: React.RefObject<EditorView | null>;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={MENU_BUTTON}>
        {label} <ChevronDown className="h-3 w-3 opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          view.current?.focus();
        }}
      >
        {actions.map((a) => (
          <DropdownMenuItem key={a.label} onSelect={() => onPick(a)}>
            {a.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Where the user says in their own words what to change or to write. */
export function AskBar({ doc, view }: { doc: WriterDocumentMeta; view: React.RefObject<EditorView | null> }) {
  const target = useWriterStore((s) => s.target);
  const section = useWriterStore((s) => s.section);
  const asking = useWriterStore((s) => s.asking);
  const { model } = useWriterModel();
  // The user's pick, for when nothing is selected.
  const [atCursor, setAtCursor] = useState(false);
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const focus = () => field.current?.focus();
    window.addEventListener(ASK_WRITER_EVENT, focus);
    return () => window.removeEventListener(ASK_WRITER_EVENT, focus);
  }, []);

  const hasSection = target !== "selection" && doc.language === TEXT_LANGUAGE && section !== "none";
  const inSection = hasSection && !atCursor;
  const taken = inSection ? section === "taken" : target === "taken";
  const ready = !asking && !!model;
  const canContinue = target === "cursor" && !text.trim();
  const ask = (what: WriterAsk, where?: "section") => {
    askWriter(doc.id, what, where);
    setText("");
    // Where Accept and Discard have their keys.
    view.current?.focus();
  };
  const send = () => {
    if (ready && !taken && text.trim()) ask({ instruction: text.trim() }, inSection ? "section" : undefined);
  };

  return (
    <div className="mx-auto w-full max-w-[46rem] shrink-0 px-4 pt-2">
      <ChangesBar view={view} />
      <div className="flex items-end gap-2 rounded-2xl border border-foreground/10 bg-foreground/[0.05] p-1.5 focus-within:border-foreground/25 focus-within:ring-2 focus-within:ring-ring">
        {hasSection ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              title={inSection ? "Changes the section the cursor is in" : "Writes where the cursor is"}
              className={`${TARGET} hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
            >
              {inSection ? <Pilcrow /> : <TextCursorInput />} {inSection ? "This section" : "At cursor"}
              <ChevronDown className="opacity-60" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              onCloseAutoFocus={(e) => {
                e.preventDefault();
                field.current?.focus();
              }}
            >
              <DropdownMenuItem onSelect={() => setAtCursor(false)}>
                <Pilcrow className="h-4 w-4" /> This section: change what's there
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setAtCursor(true)}>
                <TextCursorInput className="h-4 w-4" /> At cursor: write something new
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : target === "selection" ? (
          <span title="Works on the selected text" className={TARGET}>
            <TextSelect /> Selection
          </span>
        ) : (
          <span title="Writes where the cursor is" className={TARGET}>
            <TextCursorInput /> At cursor
          </span>
        )}
        <textarea
          ref={field}
          rows={1}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onFocus={() => void warmWriterModel()}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              view.current?.focus();
            } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
              e.preventDefault();
              send();
            }
          }}
          maxLength={4000}
          aria-label="Ask the model"
          placeholder={
            !model
              ? "Pick a model at the top to get help with writing"
              : asking
                ? "Wait for the model to finish, or stop it"
                : taken
                  ? inSection
                    ? "Accept or discard the changes in this section first"
                    : "Accept or discard the change at the cursor first"
                  : target === "selection"
                    ? "Say what to change in the selected text…"
                    : inSection
                      ? "Say what to change in this section…"
                      : "Say what to write here…"
          }
          className="max-h-32 min-h-8 min-w-0 flex-1 resize-none bg-transparent px-1 py-1.5 text-sm text-foreground [field-sizing:content] placeholder:text-foreground/55 focus-visible:outline-none"
        />
        {asking ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              stopWriter();
              view.current?.focus();
            }}
            className="h-8 shrink-0 gap-1.5 rounded-xl text-xs"
          >
            <Square className="h-3 w-3 fill-current" /> {asking === doc.id ? "Stop" : "Stop writing in another document"}
          </Button>
        ) : canContinue ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => ask(continueAsk(doc.language))}
            onPointerEnter={() => void warmWriterModel()}
            disabled={!ready}
            className="h-8 shrink-0 gap-1.5 rounded-xl text-xs"
          >
            <PenLine className="h-3.5 w-3.5" /> Continue writing
          </Button>
        ) : (
          <Button
            size="icon"
            onClick={send}
            disabled={!ready || taken || !text.trim()}
            aria-label="Send"
            className="h-8 w-8 shrink-0 rounded-xl"
          >
            <ArrowUp />
          </Button>
        )}
      </div>
    </div>
  );
}

const TARGET =
  "flex h-8 shrink-0 items-center gap-1.5 rounded-xl bg-foreground/[0.06] px-2.5 text-xs text-foreground/65 [&_svg]:h-3.5 [&_svg]:w-3.5";

/** How a request over a longer text is going, and its changes to go through:
 *  they can be anywhere in the text. */
function ChangesBar({ view }: { view: React.RefObject<EditorView | null> }) {
  // A sentence's end is only for where the cursor is.
  const proposals = useWriterStore((s) => s.proposals).filter((p) => p.how !== "finish");
  const unplaced = useWriterStore((s) => s.unplaced);
  const here = useWriterStore((s) => s.proposalHere);
  const asking = useWriterStore((s) => s.asking);
  const [listOpen, setListOpen] = useState(false);

  const changes = proposals.filter((p) => p.phase === "ready" && p.changes.length > 0).sort((a, b) => a.from - b.from);
  const status = proposals.find((p) => p.how !== "rewrite" && p.changes.length === 0);
  // One on its own has all it needs beside it, where the cursor is. Elsewhere it
  // can be out of sight.
  const beside = (p: (typeof changes)[number]) => p.how === "rewrite" || (p.how === "edits" && !p.shared && p.id === here);
  if (!status && unplaced.length === 0 && changes.length < 2 && changes.every(beside)) return null;

  const at = changes.findIndex((p) => p.id === here);
  const waiting = [...changes, ...unplaced];
  const run = waiting.every((p) => p.run === waiting[0].run && (!("how" in p) || p.how === "edits")) ? waiting[0]?.id : undefined;
  const retry = status ? (status.phase === "working" ? undefined : status.id) : run;
  const drop = (ids: string[]) => view.current?.dispatch({ effects: dropProposals.of(ids) });
  const button = (label: string, run: () => void, variant: "outline" | "default" = "outline") => (
    <Button
      size="sm"
      variant={variant}
      // The editor keeps the keyboard, for its own keys.
      onMouseDown={(e) => e.preventDefault()}
      onClick={run}
      className="h-7 rounded-lg px-2.5"
    >
      {label}
    </Button>
  );
  const arrow = (label: string, step: 1 | -1) => (
    <Button
      size="icon"
      variant="ghost"
      aria-label={label}
      title={label}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => view.current && goToProposal(view.current, step)}
      className="h-7 w-7 rounded-lg"
    >
      {step > 0 ? <ArrowDown /> : <ArrowUp />}
    </Button>
  );
  return (
    <div className="mb-1.5 flex flex-wrap items-center gap-1.5 px-1.5 text-xs text-foreground/70">
      {status && (
        <span className={status.phase === "failed" ? "text-destructive dark:text-red-400" : status.phase === "working" ? "animate-pulse" : ""}>
          {status.note}
        </span>
      )}
      {changes.length > 0 && (
        <>
          <span className="tabular-nums">
            {status && "· "}
            {at >= 0 ? `Change ${at + 1} of ${changes.length}` : changes.length === 1 ? "1 change" : `${changes.length} changes`}
          </span>
          {arrow("Previous change", -1)}
          {arrow("Next change", 1)}
        </>
      )}
      {unplaced.length > 0 && (
        <button
          type="button"
          onClick={() => setListOpen(true)}
          className="rounded px-1 underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {unplaced.length} couldn't be placed
        </button>
      )}
      <span className="ml-auto flex items-center gap-1.5">
        {retry && !asking && button("Try again", () => retryProposal(retry))}
        {status && status.phase !== "working" && button("Close", () => drop([status.id]))}
        {waiting.length > 0 && button(waiting.length === 1 ? "Discard" : "Discard all", () => drop(waiting.map((p) => p.id)))}
        {changes.length > 0 &&
          button(
            changes.length === 1 ? "Accept" : "Accept all",
            () => acceptProposals(changes.map((p) => p.id)),
            "default",
          )}
      </span>
      {listOpen && unplaced.length > 0 && (
        <UnplacedChanges
          changes={unplaced}
          onClose={() => setListOpen(false)}
          onDismiss={() => {
            setListOpen(false);
            drop(unplaced.map((u) => u.id));
          }}
        />
      )}
    </div>
  );
}

/** Changes no single place was found for, to put in by hand. */
function UnplacedChanges({
  changes,
  onClose,
  onDismiss,
}: {
  changes: readonly Unplaced[];
  onClose: () => void;
  onDismiss: () => void;
}) {
  const copy = (text: string) =>
    notifyOnFail(
      navigator.clipboard.writeText(text).then(() => useToastStore.getState().push({ kind: "info", title: "Copied the new text" })),
      "copy",
    );
  const box = "max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-foreground/[0.05] px-3 py-2 text-sm";
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Changes that couldn't be placed</DialogTitle>
          <DialogDescription>
            The text the model wanted to replace isn't there word for word, or is there more than once. You can put these in
            yourself.
          </DialogDescription>
        </DialogHeader>
        <ul className="max-h-[50vh] space-y-4 overflow-y-auto">
          {changes.map((c) => (
            <li key={c.id} className="space-y-1.5">
              <p className="text-xs text-foreground/60">Replace</p>
              <p className={`${box} text-foreground/70`}>{c.find}</p>
              <p className="flex items-center justify-between text-xs text-foreground/60">
                {c.text ? "with" : "with nothing"}
                {c.text && (
                  <Button variant="ghost" size="sm" onClick={() => copy(c.text)} className="h-7 gap-1.5 rounded-lg px-2 text-xs">
                    <Copy className="h-3.5 w-3.5" /> Copy
                  </Button>
                )}
              </p>
              {c.text && <p className={box}>{c.text}</p>}
            </li>
          ))}
        </ul>
        <DialogFooter>
          <Button variant="ghost" onClick={onDismiss}>
            Dismiss
          </Button>
          <Button onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** About this document: the note that goes with every request. */
export function AboutDocument({ doc, onClose }: { doc: WriterDocumentMeta; onClose: () => void }) {
  const [text, setText] = useState(() => openedDocument(doc.id)?.about ?? "");
  const save = () => {
    useWriterStore.getState().setAbout(doc.id, text.trim());
    onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>About this document</DialogTitle>
          <DialogDescription>
            Who it's for and how it should read. The model gets this with everything you ask for in this document.
          </DialogDescription>
        </DialogHeader>
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => dialogEnter(e, save, { ready: true })}
          rows={5}
          maxLength={2000}
          aria-label="About this document"
          placeholder="An announcement for new customers. Friendly, British English, no exclamation marks."
        />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
