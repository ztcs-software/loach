import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import {
  bracketMatching,
  HighlightStyle,
  indentOnInput,
  indentUnit,
  LanguageDescription,
  syntaxHighlighting,
  syntaxTree,
  type LanguageSupport,
} from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, RangeSetBuilder, type Extension } from "@codemirror/state";
import {
  Decoration,
  drawSelection,
  EditorView,
  keymap,
  lineNumbers,
  placeholder,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { defaultFilename } from "@/lib/codeExport";
import { MAX_DOCUMENT_CHARS, TEXT_LANGUAGE } from "@/lib/writer";
import { formatKeys, showFormat } from "@/lib/writerFormat";
import { finishOnTab, proposalExtensions, suggestWhileTyping } from "@/lib/writerProposals";
import { useCanvasStore } from "@/stores/canvasStore";
import { noteEditorState } from "@/stores/writerStore";
import { useToastStore } from "@/stores/toastStore";

/*
 * Writer's editor: CodeMirror over the document's own text. A text document
 * is Markdown styled as it's typed (large headings, real bold, dimmed marks);
 * a code one has line numbers and its language's colours and indentation. The
 * code canvas's editor is a code one too (`createCodeState`).
 */

/** Code takes highlight.js's classes, so it has the colours of the chat's
 *  code blocks on both themes (`globals.css`). */
const highlighting = HighlightStyle.define([
  { tag: t.heading, fontWeight: "700" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.monospace, class: "font-mono text-[0.92em]" },
  { tag: t.link, color: "hsl(var(--primary-text))" },
  { tag: t.quote, color: "hsl(var(--foreground) / 0.75)" },
  { tag: [t.processingInstruction, t.contentSeparator, t.url, t.labelName], color: "hsl(var(--foreground) / 0.5)" },
  { tag: [t.keyword, t.typeName], class: "hljs-keyword" },
  { tag: [t.className, t.function(t.variableName), t.function(t.propertyName), t.macroName], class: "hljs-title" },
  { tag: [t.string, t.attributeValue], class: "hljs-string" },
  { tag: t.regexp, class: "hljs-regexp" },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.color, t.propertyName, t.attributeName], class: "hljs-number" },
  { tag: t.comment, class: "hljs-comment" },
  { tag: t.tagName, class: "hljs-name" },
  { tag: t.meta, class: "hljs-meta" },
]);

/** Only in a text: Markdown shown as code keeps its lines one height. */
const headingSizes = HighlightStyle.define([
  { tag: t.heading1, fontSize: "1.65em", lineHeight: "1.35" },
  { tag: t.heading2, fontSize: "1.35em", lineHeight: "1.4" },
  { tag: t.heading3, fontSize: "1.15em" },
]);

const line = "hsl(var(--foreground) / 0.12)";

const theme = EditorView.theme({
  "&": { height: "100%", color: "hsl(var(--foreground))" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "inherit", lineHeight: "1.65" },
  ".cm-content": { caretColor: "hsl(var(--foreground))" },
  ".cm-cursor": { borderLeftColor: "hsl(var(--foreground))", borderLeftWidth: "1.5px" },
  ".cm-placeholder": { color: "hsl(var(--foreground) / 0.45)" },
  ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    background: "var(--selection-bg)",
  },
  ".cm-gutters": { backgroundColor: "transparent", color: "hsl(var(--foreground) / 0.5)", border: "none" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 12px 0 20px" },
  "&.cm-focused .cm-matchingBracket": { backgroundColor: "hsl(var(--foreground) / 0.14)" },
  "&.cm-focused .cm-nonmatchingBracket": { backgroundColor: "hsl(var(--destructive) / 0.25)" },
  ".cm-searchMatch": { backgroundColor: "hsl(var(--primary) / 0.25)" },
  ".cm-searchMatch-selected": { backgroundColor: "hsl(var(--primary) / 0.55)" },
  ".cm-panels": { backgroundColor: "transparent", color: "inherit" },
  ".cm-panels-top": { borderBottom: `1px solid ${line}` },
  ".cm-search.cm-panel": { padding: "8px 40px 8px 16px", fontSize: "0.8125rem" },
  ".cm-search.cm-panel input, .cm-search.cm-panel button": { margin: "3px 6px 3px 0" },
  ".cm-search.cm-panel label": { fontSize: "0.75rem", marginRight: "8px" },
  ".cm-search.cm-panel input[type=checkbox]": { margin: "0 4px 0 0", verticalAlign: "-2px", accentColor: "hsl(var(--primary))" },
  ".cm-textfield": {
    backgroundColor: "hsl(var(--foreground) / 0.05)",
    border: `1px solid ${line}`,
    borderRadius: "8px",
    fontSize: "inherit",
    padding: "4px 10px",
    width: "15rem",
  },
  ".cm-textfield::placeholder": { color: "hsl(var(--foreground) / 0.65)" },
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: "transparent",
    border: `1px solid ${line}`,
    borderRadius: "8px",
    fontSize: "0.75rem",
    padding: "4px 10px",
    "&:hover": { backgroundColor: "hsl(var(--foreground) / 0.06)" },
  },
  ".cm-textfield:focus-visible, .cm-button:focus-visible": {
    outline: "none",
    boxShadow: "0 0 0 2px hsl(var(--ring))",
  },
  ".cm-search.cm-panel button[name=close]": { top: "8px", right: "12px", margin: "0", fontSize: "1.1rem", color: "inherit" },
});

/** A page of text: one readable column, with room under its last line. */
const textTheme = EditorView.theme({
  ".cm-content": { maxWidth: "46rem", margin: "0 auto", padding: "16px 24px 40vh" },
});
const codeTheme = EditorView.theme({ ".cm-content": { padding: "8px 24px 40vh 0" } });

const codeLine = Decoration.line({ class: "font-mono text-[0.9em] bg-foreground/[0.04]" });

/** The lines of a text's code blocks that are on screen. */
function codeLinesOf(view: EditorView): DecorationSet {
  const lines = new RangeSetBuilder<Decoration>();
  let last = -1;
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter: (node) => {
        if (node.name !== "FencedCode" && node.name !== "CodeBlock") return;
        const end = Math.min(node.to, to);
        for (let at = Math.max(node.from, from); at <= end; ) {
          const row = view.state.doc.lineAt(at);
          if (row.from > last) lines.add(row.from, row.from, codeLine);
          last = Math.max(last, row.from);
          at = row.to + 1;
        }
        return false;
      },
    });
  }
  return lines.finish();
}

const codeLines = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = codeLinesOf(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.state) !== syntaxTree(u.startState)) {
        this.decorations = codeLinesOf(u.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

/** Languages usually indented by four spaces; Go by a tab, the rest by two. */
const FOUR_SPACES = new Set(["c", "c#", "c++", "java", "kotlin", "php", "powershell", "python", "rust", "swift"]);

/** What a code document is indented with: as its first indented line has it,
 *  else as its language usually is. */
function indentOf(state: EditorState, language: string): string {
  for (const row of state.doc.iterLines()) {
    const indent = /^(\t| {2,8}(?=\S))/.exec(row)?.[0];
    if (indent) return indent;
  }
  return language === "go" ? "\t" : " ".repeat(FOUR_SPACES.has(language) ? 4 : 2);
}

/** What differs between a text and a code document, and between languages. */
const mode = new Compartment();

function modeOf(state: EditorState, language: string, isText: boolean, support?: LanguageSupport): Extension {
  if (isText) {
    return [
      markdown({ base: markdownLanguage, codeLanguages: languages }),
      syntaxHighlighting(headingSizes),
      keymap.of([...formatKeys, { key: "Tab", run: finishOnTab }]),
      suggestWhileTyping,
      codeLines,
      placeholder("Start writing…"),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ spellcheck: "true" }),
      textTheme,
    ];
  }
  return [
    support ?? [],
    lineNumbers(),
    bracketMatching(),
    indentOnInput(),
    indentUnit.of(indentOf(state, language)),
    // `data-code`: Ctrl+/ is the editor's here (`KeyboardShortcuts`).
    EditorView.contentAttributes.of({ spellcheck: "false", "data-code": "" }),
    codeTheme,
  ];
}

/** The language of a file by its name, `null` for one CodeMirror doesn't know. */
export function languageOfFile(name: string): string | null {
  return LanguageDescription.matchFilename(languages, name)?.name.toLowerCase() ?? null;
}

/** The language a code block names, by the name CodeMirror knows it by. A
 *  short one it doesn't know ("py") has a file extension that it does, or is
 *  one ("svg", "hpp"). ".text" is LaTeX's, but a block's "text" is plain. */
export function languageOfBlock(name: string | null | undefined): string | null {
  const known = name && LanguageDescription.matchLanguageName(languages, name, false);
  if (known) return known.name.toLowerCase();
  return languageOfFile(defaultFilename(name)) ?? (name && name !== "text" ? languageOfFile(`x.${name}`) : null);
}

/** Set `view` up for `language`: at once, and again with its colours when
 *  they had to be loaded. Returns how to call the second part off. Markdown
 *  is a text to write, unless `isText` says it's shown as code. */
export function applyLanguage(view: EditorView, language: string, isText = language === TEXT_LANGUAGE): () => void {
  let gone = false;
  const known = isText ? null : LanguageDescription.matchLanguageName(languages, language, false);
  const apply = (support?: LanguageSupport) =>
    view.dispatch({ effects: mode.reconfigure(modeOf(view.state, language, isText, support)) });
  apply(known?.support);
  if (known && !known.support) {
    void known.load().then((support) => {
      if (!gone) apply(support);
    });
  }
  return () => {
    gone = true;
  };
}

/** The find bar's labels as the rest of Loach writes them. */
const searchLabels = {
  next: "Next",
  previous: "Previous",
  all: "Select all",
  "match case": "Match case",
  regexp: "Regular expression",
  "by word": "Whole words",
  replace: "Replace",
  "replace all": "Replace all",
};

/** What Writer's editor and the code canvas's have in common. */
const base: Extension = [
  mode.of([]),
  history(),
  drawSelection(),
  search({ top: true }),
  EditorState.phrases.of(searchLabels),
  syntaxHighlighting(highlighting),
  theme,
  keymap.of([...searchKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab]),
];

/** The first state of the code canvas's editor, for a block it shows. It
 *  outlives the editor as a document's does (`canvasStore`). */
export function createCodeState(code: string): EditorState {
  return EditorState.create({
    doc: code,
    extensions: [
      base,
      EditorView.contentAttributes.of({ "aria-label": "Code" }),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) useCanvasStore.getState().edit(u.state);
      }),
    ],
  });
}

/** The first state of document `id`'s editor. It outlives the editor
 *  (`writerStore`), so nothing in it may belong to a component. */
export function createEditorState(id: string, text: string): EditorState {
  return EditorState.create({
    doc: text,
    extensions: [
      base,
      proposalExtensions,
      EditorView.contentAttributes.of({ "aria-label": "Document text" }),
      // A longer one couldn't be saved.
      EditorState.changeFilter.of((tr) => {
        if (tr.newDoc.length <= Math.max(MAX_DOCUMENT_CHARS, tr.startState.doc.length)) return true;
        useToastStore.getState().push({
          kind: "error",
          title: "The document is full",
          body: "It can hold at most 500,000 characters.",
        });
        return false;
      }),
      EditorView.updateListener.of((u) => {
        noteEditorState(id, u.state);
        showFormat(u.state);
      }),
    ],
  });
}
