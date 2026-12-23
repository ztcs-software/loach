import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { EditorView } from "@codemirror/view";
import { ArrowUp, ChevronDown, PenLine, Square, TextCursorInput, TextSelect } from "lucide-react";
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
import { askWriter, stopWriter, warmWriterModel, writerModel } from "@/lib/writerAi";
import { CODE_ACTIONS, continueAsk, TEXT_ACTIONS, TONES, TRANSLATIONS, type WriterAction, type WriterAsk } from "@/lib/writerPrompts";
import { useChatStore } from "@/stores/chatStore";
import { useModelsStore } from "@/stores/modelsStore";
import { useProvidersStore } from "@/stores/providersStore";
import { useSettingsStore } from "@/stores/settingsStore";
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
  const asking = useWriterStore((s) => s.asking);
  const { model } = useWriterModel();
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const focus = () => field.current?.focus();
    window.addEventListener(ASK_WRITER_EVENT, focus);
    return () => window.removeEventListener(ASK_WRITER_EVENT, focus);
  }, []);

  const ready = !asking && !!model && target !== "taken";
  const canContinue = target === "cursor" && !text.trim();
  const ask = (what: WriterAsk) => {
    if (!ready) return;
    askWriter(doc.id, what);
    setText("");
    // Where Accept and Discard have their keys.
    view.current?.focus();
  };
  const send = () => {
    if (text.trim()) ask({ instruction: text.trim() });
  };

  const [Icon, where] = target === "selection" ? [TextSelect, "Selection"] : [TextCursorInput, "At cursor"];
  return (
    <div className="mx-auto w-full max-w-[46rem] shrink-0 px-4 pt-2">
      <div className="flex items-end gap-2 rounded-2xl border border-foreground/10 bg-foreground/[0.05] p-1.5 focus-within:border-foreground/25 focus-within:ring-2 focus-within:ring-ring">
        <span
          title={target === "selection" ? "Works on the selected text" : "Writes where the cursor is"}
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-xl bg-foreground/[0.06] px-2.5 text-xs text-foreground/65"
        >
          <Icon className="h-3.5 w-3.5" /> {where}
        </span>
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
              : target === "taken"
                ? "Accept or discard the change at the cursor first"
                : target === "selection"
                  ? "Say what to change in the selected text…"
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
            disabled={!ready || !text.trim()}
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
