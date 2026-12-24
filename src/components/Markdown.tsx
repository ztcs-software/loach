import { Component, memo, useEffect, useId, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import "highlight.js/styles/github-dark.css";
import { CodeBlock } from "./CodeBlock";
import { cn, prefersReducedMotion } from "@/lib/utils";
import { openExternal } from "@/lib/tauri";
import { useToastStore } from "@/stores/toastStore";
import { closesFence, openingFence, type Fence } from "@/lib/codeBlocks";
import {
  getMathPlugins,
  hasMath,
  loadMath,
  normalizeMath,
  subscribeMath,
  type MathPlugins,
} from "@/lib/math";

interface MarkdownProps {
  content: string;
  className?: string;
  /** Opt this render site into KaTeX. Defaults to OFF so app-authored markdown
   *  — release notes in the Updates panel — can't drag in the engine to render
   *  a changelog. The two chat transcripts pass it. */
  math?: boolean;
}

// ---------------------------------------------------------------------------
// LaTeX-style symbol fallback
//
// Models routinely emit small bits of TeX like `$\rightarrow$` or `$\to$` even
// when the user hasn't asked for math. Loading KaTeX for that would be ~300 KB
// of JS plus a stylesheet and 20-odd web fonts, so this cheap rewrite is the
// always-on baseline: the most common single-token TeX commands become their
// Unicode equivalents, and anything unrecognised is left alone.
//
// Real math — fractions, integrals, matrices, anything with structure — needs
// a real engine, which is what the `math_rendering` setting turns on (see
// `@/lib/math`). The two coexist: KaTeX handles whatever sits inside math
// delimiters, and this fallback keeps tidying up the loose `\to` in prose that
// never gets wrapped in `$…$` at all.
// ---------------------------------------------------------------------------

const TEX_SYMBOLS: Record<string, string> = {
  // arrows
  rightarrow: "→",
  leftarrow: "←",
  Rightarrow: "⇒",
  Leftarrow: "⇐",
  leftrightarrow: "↔",
  Leftrightarrow: "⇔",
  uparrow: "↑",
  downarrow: "↓",
  to: "→",
  gets: "←",
  mapsto: "↦",
  longrightarrow: "⟶",
  longleftarrow: "⟵",
  // logic / set theory
  forall: "∀",
  exists: "∃",
  nexists: "∄",
  in: "∈",
  notin: "∉",
  ni: "∋",
  subset: "⊂",
  supset: "⊃",
  subseteq: "⊆",
  supseteq: "⊇",
  cup: "∪",
  cap: "∩",
  emptyset: "∅",
  varnothing: "∅",
  land: "∧",
  lor: "∨",
  lnot: "¬",
  neg: "¬",
  // relations / operators
  leq: "≤",
  geq: "≥",
  neq: "≠",
  approx: "≈",
  equiv: "≡",
  sim: "∼",
  simeq: "≃",
  cong: "≅",
  propto: "∝",
  pm: "±",
  mp: "∓",
  times: "×",
  div: "÷",
  cdot: "·",
  cdots: "⋯",
  ldots: "…",
  dots: "…",
  ast: "∗",
  star: "⋆",
  circ: "∘",
  bullet: "•",
  // calculus
  partial: "∂",
  nabla: "∇",
  infty: "∞",
  sum: "∑",
  prod: "∏",
  int: "∫",
  iint: "∬",
  iiint: "∭",
  oint: "∮",
  sqrt: "√",
  // common Greek (lowercase)
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  varepsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  vartheta: "ϑ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  pi: "π",
  varpi: "ϖ",
  rho: "ρ",
  varrho: "ϱ",
  sigma: "σ",
  varsigma: "ς",
  tau: "τ",
  upsilon: "υ",
  phi: "φ",
  varphi: "ϕ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  // common Greek (uppercase)
  Gamma: "Γ",
  Delta: "Δ",
  Theta: "Θ",
  Lambda: "Λ",
  Xi: "Ξ",
  Pi: "Π",
  Sigma: "Σ",
  Phi: "Φ",
  Psi: "Ψ",
  Omega: "Ω",
};

// Match `$\name$` / `$\name $` / a bare `\name` — only when followed by a
// non-letter (so `\theta_1` still rewrites the `\theta`, but `\rightarrowfoo`
// is left alone). We deliberately do not touch `$$ ... $$` display blocks or
// multi-token expressions like `\frac{a}{b}`.
const TEX_INLINE_RE = /\$\\([a-zA-Z]+)\s*\$/g;
const TEX_BARE_RE = /\\([a-zA-Z]+)(?![a-zA-Z])/g;

function texReplace(input: string): string {
  return input
    .replace(TEX_INLINE_RE, (whole, name: string) => {
      const sym = TEX_SYMBOLS[name];
      return sym ?? whole;
    })
    .replace(TEX_BARE_RE, (whole, name: string) => {
      const sym = TEX_SYMBOLS[name];
      return sym ?? whole;
    });
}

// Apply the TeX→Unicode fallback as a rehype pass over text nodes ONLY,
// skipping anything inside `<code>` / `<pre>`. The previous version rewrote
// the whole message string *before* parsing, which mangled code: `cd path\to`
// became `cd path→`, and `\alpha` / `\sum` inside a fenced block were rewritten
// too — and because `CodeBlock`'s `raw` is read back out of the parsed tree,
// the corruption leaked into Copy / Export / the canvas, not just the on-screen
// render. Operating on the hast tree leaves every code node's text intact.
//
// The same skip is what keeps this pass off real math when KaTeX is enabled:
// `remark-math` lands inline math in `<code class="math-inline">` and display
// math in `<pre><code class="math-display">`, so `\sqrt{c}` reaches KaTeX
// intact instead of arriving as a bare `√{c}`.
function rehypeTexFallback() {
  return (tree: unknown) => {
    const visit = (node: unknown, inCode: boolean): void => {
      if (!node || typeof node !== "object") return;
      const n = node as {
        type?: string;
        tagName?: string;
        value?: string;
        children?: unknown[];
      };
      if (n.type === "text" && !inCode && typeof n.value === "string") {
        n.value = texReplace(n.value);
        return;
      }
      const entersCode =
        n.type === "element" && (n.tagName === "code" || n.tagName === "pre");
      if (Array.isArray(n.children)) {
        for (const child of n.children) visit(child, inCode || entersCode);
      }
    };
    visit(tree, false);
  };
}

/** This render's prefix for the ids remark-gfm writes (footnotes and their
 *  back-links). The default, `user-content-`, was the same in every reply, so
 *  the transcript repeated ids and a footnote link had no one target. */
function useIdPrefix(): string {
  return `md${useId().replace(/[^\w-]/g, "")}-`;
}

/** remark-gfm names the footnotes heading `footnote-label` whatever the
 *  prefix, and every reference is described by that id: prefixed here too. */
function rehypeFootnoteLabel(prefix: string) {
  const label = `${prefix}footnote-label`;
  return () => (tree: unknown) => {
    const visit = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      const n = node as { type?: string; properties?: Record<string, unknown>; children?: unknown[] };
      const p = n.type === "element" ? n.properties : undefined;
      if (p) {
        if (p.id === "footnote-label") p.id = label;
        if (Array.isArray(p.ariaDescribedBy)) {
          p.ariaDescribedBy = p.ariaDescribedBy.map((v) => (v === "footnote-label" ? label : v));
        }
      }
      if (Array.isArray(n.children)) for (const child of n.children) visit(child);
    };
    visit(tree);
  };
}

// ---------------------------------------------------------------------------
// CodeBlock helper — pull the raw text out of the React tree so the "Copy"
// button gets the un-highlighted source, not a soup of <span>s.
// ---------------------------------------------------------------------------

function hasProps(
  node: unknown,
): node is { props?: { children?: ReactNode; className?: string } } {
  return typeof node === "object" && node !== null && "props" in node;
}

function extractRaw(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractRaw).join("");
  if (hasProps(node)) return extractRaw(node.props?.children);
  return "";
}

// Above this many characters a code block renders unhighlighted, like
// CodeView's MAX_HIGHLIGHT_CHARS: highlight.js over a block that size holds
// the main thread for seconds.
const MAX_HIGHLIGHT_CHARS = 50_000;

interface HastNode {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: { className?: unknown };
  children?: HastNode[];
}

function textLength(node: HastNode): number {
  if (node.type === "text") return node.value?.length ?? 0;
  return (node.children ?? []).reduce((n, child) => n + textLength(child), 0);
}

// `rehypeHighlight` with that cap. It passes over a block whose classes
// include `no-highlight`, so an oversized block gets that class for the
// duration of the pass, and loses it again after.
function rehypeHighlightCapped() {
  const highlight = rehypeHighlight();
  return (tree: Parameters<typeof highlight>[0], file: Parameters<typeof highlight>[1]) => {
    const marked: unknown[][] = [];
    const visit = (node: HastNode, parent: HastNode | null): void => {
      const cls = node.properties?.className;
      if (
        node.tagName === "code" &&
        parent?.tagName === "pre" &&
        Array.isArray(cls) &&
        textLength(node) > MAX_HIGHLIGHT_CHARS
      ) {
        cls.push("no-highlight");
        marked.push(cls);
      }
      for (const child of node.children ?? []) visit(child, node);
    };
    visit(tree as HastNode, null);
    highlight(tree, file);
    for (const cls of marked) cls.splice(cls.lastIndexOf("no-highlight"), 1);
  };
}

// How deep blocks and inline markup may nest: a list level takes two, so 50
// nested lists. Every level is an element inside the last, and the webview
// overflows its stack laying out some 1,700 of them: a line of that many `>`
// took the whole window down, not just the message.
const MAX_DEPTH = 100;

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

const NESTING_BLOCKS = new Set(["blockquote", "listItem", "footnoteDefinition"]);
const NESTING_INLINE = new Set(["paragraph", "heading", "emphasis", "strong", "delete", "link", "linkReference"]);

/** Leaves whatever nests deeper than `MAX_DEPTH` as the text it was written
 *  as. Walks the tree with a stack of its own: a recursive walk would
 *  overflow on the very trees this is for. */
function remarkMaxDepth() {
  return (tree: unknown, file: { value: unknown }) => {
    const source = String(file.value);
    const stack: { node: MdastNode; depth: number }[] = [{ node: tree as MdastNode, depth: 0 }];
    for (let at = stack.pop(); at; at = stack.pop()) {
      const { node, depth } = at;
      const children = node.children ?? [];
      const block = NESTING_BLOCKS.has(node.type);
      if (depth >= MAX_DEPTH && (block || NESTING_INLINE.has(node.type)) && children.some((c) => c.children)) {
        const text: MdastNode = {
          type: "text",
          value: source.slice(children[0].position?.start.offset, children[children.length - 1].position?.end.offset),
        };
        node.children = [block ? { type: "paragraph", children: [text] } : text];
      } else {
        for (const child of children) stack.push({ node: child, depth: depth + 1 });
      }
    }
  };
}

// Hoisted out of the render so react-markdown sees a stable `components`
// reference. Inline `{}` literals create a fresh object every render,
// which forces react-markdown to re-mount its component map even when
// nothing else changed — measurable per-token cost on the streaming
// bubble where this component re-renders thousands of times.
const MARKDOWN_PLUGINS_REMARK = [remarkGfm, remarkMaxDepth];
const MARKDOWN_PLUGINS_REHYPE = [rehypeTexFallback, rehypeHighlightCapped];
// Same pipeline minus syntax highlighting, used for the still-streaming tail
// of a message. Re-highlighting a growing block on every animation-frame flush
// is the dominant per-token render cost (worst case `highlightAuto` runs every
// grammar for an as-yet-unknown language); skipping it while the block is live
// — then re-rendering the whole message *with* highlighting once streaming
// stops — keeps streaming cheap without changing the settled view. The TeX
// fallback stays (cheap, and keeps inline symbols consistent across the split).
const MARKDOWN_PLUGINS_REHYPE_NOHL = [rehypeTexFallback];

// Pick the pipeline for this message and pull in the chunk if it's needed.
// `hasMath` gates only the lazy *load*, not correctness — once the engine is
// here every message goes through it, so the scan short-circuits away as soon
// as the session's first formula lands.
function useMathPipeline(
  content: string,
  allowed: boolean,
): {
  math: MathPlugins | null;
  source: string;
} {
  const loaded = useSyncExternalStore(
    subscribeMath,
    getMathPlugins,
    getMathPlugins,
  );
  const shouldLoad = allowed && loaded === null && hasMath(content);
  useEffect(() => {
    if (shouldLoad) loadMath();
  }, [shouldLoad]);

  const math = allowed ? loaded : null;
  // Re-check `hasMath` here rather than rewriting unconditionally: once the
  // engine is loaded this memo re-runs on every streaming flush, over the whole
  // accumulated reply, and `normalizeMath`'s own `includes("$")` short-circuit
  // doesn't fire for a reply that merely mentions `$HOME`.
  const source = useMemo(
    () => (math && hasMath(content) ? normalizeMath(content) : content),
    [math, content],
  );
  return { math, source };
}

// Decide whether a markdown link href is safe to hand to the OS handler. Model
// output is untrusted: allow only absolute http / https / mailto URLs — the
// schemes `shell:allow-open` grants — and reject javascript:, file:, data:,
// etc. Relative / fragment hrefs don't parse as absolute URLs and return false
// (a footnote's `#` link is handled before this, in the `a` component).
function shouldOpenExternally(href: string | undefined): href is string {
  if (!href) return false;
  let scheme: string;
  try {
    scheme = new URL(href).protocol;
  } catch {
    return false;
  }
  return scheme === "http:" || scheme === "https:" || scheme === "mailto:";
}

/** Endings that make bare link text read as a web address. A short list on
 *  purpose: `README.md`, `main.py` or `lib.rs` are file names in a reply far
 *  more often than Moldovan, Paraguayan or Serbian sites. */
const ADDRESS_TLDS = new Set(
  "com net org io dev app ai co gov edu info biz me xyz us uk de pl fr eu ca au in jp cn ru nl es it ch se br".split(" "),
);

/** The host a link really goes to, when its text is an address of another
 *  host — `[www.mybank.com](https://evil.example)` — else `null`. Text that
 *  isn't an address (`[the docs](…)`, `[README.md](…)`) proves nothing. */
function misleadingHost(text: string, href: string): string | null {
  const host = (u: string) => {
    try {
      return new URL(u).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      return null;
    }
  };
  const real = host(href);
  const label = text.trim();
  if (!real || /\s/.test(label)) return null;
  let shown: string | null = null;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(label)) {
    shown = host(label);
  } else if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#]\S*)?$/.test(label)) {
    const name = host(`https://${label}`);
    const tld = name?.split(".").pop() ?? "";
    if (/^www\./i.test(label) || ADDRESS_TLDS.has(tld)) shown = name;
  }
  return shown && shown !== real ? real : null;
}

const MARKDOWN_COMPONENTS: Components = {
  pre({ children }) {
    // Pull language from the inner <code class="language-xyz">
    const child = Array.isArray(children) ? children[0] : children;
    let language = "";
    if (hasProps(child)) {
      const cls = child.props?.className ?? "";
      // `c++` and `c#` whole, but only the `html` of `html:index.html`.
      const m = /language-(\w+(?:\+\+|#)?)/.exec(cls);
      if (m) language = m[1];
    }
    const raw = extractRaw(children);
    return (
      <CodeBlock raw={raw} language={language}>
        {children}
      </CodeBlock>
    );
  },
  a({ children, href, node: _node, ...props }) {
    // A footnote's reference and its back-link jump within the reply. By id:
    // each render prefixes its own (`useIdPrefix`), so it's this reply's.
    if (href?.startsWith("#") && ("data-footnote-ref" in props || "data-footnote-backref" in props)) {
      return (
        <a
          {...props}
          href={href}
          onClick={(e) => {
            e.preventDefault();
            document.getElementById(href.slice(1))?.scrollIntoView({
              behavior: prefersReducedMotion() ? "auto" : "smooth",
              block: "center",
            });
          }}
        >
          {children}
        </a>
      );
    }
    // Model output is untrusted — never let the webview navigate. A link
    // whose scheme the OS handler won't get (javascript:, file:, a relative
    // one) is plain text: drawn as a link, it did nothing when clicked.
    if (!shouldOpenExternally(href)) return <span>{children}</span>;
    return (
      <a
        href={href}
        rel="noreferrer noopener"
        // The webview has no status bar: without this, nothing ever showed
        // where a link goes before it opened.
        title={href}
        onClick={(e) => {
          e.preventDefault();
          // Text that names another address than the link's — a fetched page
          // can put one in a reply — opens only once the user has seen where.
          const real = misleadingHost(extractRaw(children), href);
          if (real) {
            useToastStore.getState().push({
              kind: "info",
              title: "This link goes somewhere else",
              body: `It shows one address but opens ${real}.`,
              action: { label: `Open ${real}`, onClick: () => void openExternal(href) },
              durationMs: 15_000,
            });
            return;
          }
          void openExternal(href);
        }}
        {...props}
      >
        {children}
      </a>
    );
  },
};

// `prose-sm` is our base — chat reads in chunks, not articles, so we want
// compact rhythm. The custom theme in tailwind.config.ts dials line-height
// back up and rewires colours / borders to fit the glass surface. The
// plugin's own `> :first-child` / `> :last-child` resets stop a leading or
// trailing block adding stray margin (the bubble already provides padding).
// A `first:` variant stacked under `prose-p:` was no substitute: Tailwind
// tests `:first-child` on this container, the only child of its parent, so
// it took every paragraph's margins and replies read as one block.
const PROSE_CLASS = "prose prose-sm prose-invert max-w-none";

// The bare react-markdown invocation, memoised so an unchanged `content` (+
// `highlight`) skips the whole remark/rehype re-parse when a parent re-renders.
// Renders no wrapper element, so several can sit inside one `prose` container
// and have block margins collapse normally across the boundary — that's what
// lets `StreamingMarkdown` split a message without a visible spacing seam.
const MarkdownBody = memo(function MarkdownBody({
  content,
  highlight,
  math,
  idPrefix,
}: {
  content: string;
  highlight: boolean;
  math: MathPlugins | null;
  /** See `useIdPrefix`. */
  idPrefix: string;
}) {
  // `math` is a stable reference (null, then the one loaded plugin pair), so
  // these memos settle immediately and react-markdown keeps seeing the same
  // arrays it did before math existed.
  const remarkPlugins = useMemo(
    () =>
      math ? [...MARKDOWN_PLUGINS_REMARK, ...math.remark] : MARKDOWN_PLUGINS_REMARK,
    [math],
  );
  const footnotes = content.includes("[^");
  const rehypePlugins = useMemo(() => {
    const base = (() => {
      if (!math) {
        return highlight ? MARKDOWN_PLUGINS_REHYPE : MARKDOWN_PLUGINS_REHYPE_NOHL;
      }
      // KaTeX has to run before `rehypeHighlight` *and* before the `pre` →
      // CodeBlock mapping: `remark-math` hands display math over as
      // `<pre><code class="language-math math-display">`, which both would
      // otherwise treat as a fenced code block, Copy button and all.
      // `rehype-katex` swaps the whole `<pre>` out before either gets a look.
      return highlight
        ? [rehypeTexFallback, ...math.rehype, rehypeHighlightCapped]
        : [rehypeTexFallback, ...math.rehype];
    })();
    return footnotes ? [rehypeFootnoteLabel(idPrefix), ...base] : base;
  }, [math, highlight, footnotes, idPrefix]);
  const remarkRehypeOptions = useMemo(() => ({ clobberPrefix: idPrefix }), [idPrefix]);

  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      remarkRehypeOptions={remarkRehypeOptions}
      components={MARKDOWN_COMPONENTS}
    >
      {content}
    </ReactMarkdown>
  );
});

/** Shows `content` as it was written when rendering it as Markdown throws, so
 *  one message can't take the chat down with it: some 10,000 `>` overflow the
 *  parser itself, before `remarkMaxDepth` sees a tree. Text that only grew
 *  since — a reply still streaming in — stays plain: it would throw again. */
class PlainTextOnError extends Component<
  { content: string; children: ReactNode },
  { failed: boolean; content: string }
> {
  override state = { failed: false, content: this.props.content };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: { content: string }, state: { failed: boolean; content: string }) {
    if (state.failed && props.content.startsWith(state.content)) return null;
    return { failed: false, content: props.content };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return <div className="whitespace-pre-wrap break-words">{this.props.content}</div>;
  }
}

// `memo` so non-streaming messages skip the entire react-markdown re-parse when
// their parent re-renders for unrelated reasons.
export const Markdown = memo(function Markdown({
  content,
  className,
  math: allowMath = false,
}: MarkdownProps) {
  const { math, source } = useMathPipeline(content, allowMath);
  const idPrefix = useIdPrefix();
  return (
    <div className={cn(PROSE_CLASS, className)}>
      <PlainTextOnError content={source}>
        <MarkdownBody content={source} highlight math={math} idPrefix={idPrefix} />
      </PlainTextOnError>
    </div>
  );
});

// Where to split a still-streaming message into a stable prefix (already-
// complete blocks) and the live tail (the block currently being typed). We cut
// at the last blank line sitting at the TOP level — not inside an open code
// fence — because a blank line there is always a CommonMark block boundary, so
// the prefix renders identically whether or not the tail is appended. Returns
// the prefix length; 0 when there's no safe split yet.
//
// Fence tracking matters two ways: a blank line *inside* a ``` block isn't a
// boundary, and a long code block streams as one growing tail — which the
// no-highlight tail renderer keeps cheap until its closing fence lands and it
// folds into the highlighted, memoised prefix.
//
// A `$$` display-math block is a fence in the same sense. Models do put a blank
// line between stacked equations, and cutting there leaves the prefix holding
// an unclosed `$$` (KaTeX renders the error) while the tail's closing `$$`
// opens a block of its own that typesets the prose after it.
//
// A fence closes only on a line `closesFence` accepts: a ```markdown block
// quoting "```js" used to end there, and the split landed inside the code.
export function stableSplit(content: string): number {
  return topLevelBoundaries(content).at(-1) ?? 0;
}

/** Offsets just past each top-level blank line in `content` — outside code
 *  fences and `$$` blocks — in order, its last line excepted. */
function topLevelBoundaries(content: string): number[] {
  const lines = content.split("\n");
  let fence: Fence | null = null;
  let inMath = false;
  let offset = 0;
  const boundaries: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      if (closesFence(line, fence)) fence = null;
    } else {
      fence = openingFence(line);
      if (!fence && /^[ \t]*\$\$[ \t]*$/.test(line)) inMath = !inMath;
    }
    offset += line.length + 1; // +1 for the "\n" that split() consumed
    // A top-level blank line closes the preceding block. Never treat the very
    // last line as a boundary — the tail must keep the trailing block so a
    // message ending in "\n\n" doesn't render an empty tail.
    if (!fence && !inMath && line.trim() === "" && i < lines.length - 1) {
      boundaries.push(offset);
    }
  }
  return boundaries;
}

/** The stable prefix cut into blocks that each render the same on their own
 *  as inside the whole, so each can be memoised by itself: a new paragraph
 *  boundary used to re-parse and re-highlight everything before it. Cut only
 *  where the next line starts flush left and doesn't start a list item — a
 *  loose list's items and an item's indented paragraphs sit on both sides of
 *  a blank line (or several) but belong together. */
export function stableBlocks(prefix: string): string[] {
  const blocks: string[] = [];
  let start = 0;
  for (const at of topLevelBoundaries(prefix)) {
    const end = prefix.indexOf("\n", at);
    const next = prefix.slice(at, end === -1 ? undefined : end);
    if (!/^\S/.test(next) || /^([*+-]|\d{1,9}[.)])(\s|$)/.test(next)) continue;
    blocks.push(prefix.slice(start, at));
    start = at;
  }
  if (start < prefix.length) blocks.push(prefix.slice(start));
  return blocks;
}

// Streaming variant of `Markdown`: only the trailing, still-growing block is
// re-parsed per flush; completed blocks render once through the memoised
// `MarkdownBody`, and the live tail skips syntax highlighting. Both halves
// render inside ONE prose container so block spacing across the split matches a
// single document. Once streaming ends (`settled`) the tail gets its
// highlighting too and the blocks stay as they are, rather than the whole
// reply being parsed again — unless one block can refer to another
// (`refersAcrossBlocks`), which only `Markdown` renders right.
export const StreamingMarkdown = memo(function StreamingMarkdown({
  content,
  className,
  math: allowMath = false,
  settled = false,
}: MarkdownProps & { settled?: boolean }) {
  // Normalise before splitting, not per-half: `normalizeMath` promotes a
  // single-line `$$…$$` into a three-line block, which moves where the safe
  // split boundaries are.
  const { math, source } = useMathPipeline(content, allowMath);
  // Settled, the tail is the last whole block: a list item's last paragraph
  // on its own would be drawn outside its list.
  const splitAt = useMemo(
    () => (settled ? source.length - (stableBlocks(source).at(-1)?.length ?? 0) : stableSplit(source)),
    [source, settled],
  );
  const stable = source.slice(0, splitAt);
  const tail = useSteadyTail(source.slice(splitAt), settled);
  // Keyed by position: a completed block keeps its index and its text, so
  // its memoised body skips the re-parse when the prefix grows past it.
  const blocks = useMemo(() => stableBlocks(stable), [stable]);
  const idPrefix = useIdPrefix();
  return (
    <div className={cn(PROSE_CLASS, className)}>
      {blocks.map((block, i) => (
        <PlainTextOnError key={i} content={block}>
          <MarkdownBody content={block} highlight math={math} idPrefix={idPrefix} />
        </PlainTextOnError>
      ))}
      <PlainTextOnError content={tail}>
        <MarkdownBody content={tail} highlight={settled} math={math} idPrefix={idPrefix} />
      </PlainTextOnError>
    </div>
  );
});

/** A growing block longer than this is drawn a few times a second only: a
 *  long table or list is one block, parsed again whole each time. */
const LONG_TAIL_CHARS = 4000;
const LONG_TAIL_MS = 150;

/** `tail` as the live block shows it (see `LONG_TAIL_CHARS`). */
function useSteadyTail(tail: string, settled: boolean): string {
  const [shown, setShown] = useState({ text: tail, at: 0 });
  const behind = tail !== shown.text;
  const now = Date.now();
  if (behind && (settled || tail.length < LONG_TAIL_CHARS || !tail.startsWith(shown.text) || now - shown.at >= LONG_TAIL_MS)) {
    setShown({ text: tail, at: now });
  }
  // The last of it, when nothing more comes to draw it.
  useEffect(() => {
    if (!behind) return;
    const timer = setTimeout(() => setShown({ text: tail, at: Date.now() }), LONG_TAIL_MS);
    return () => clearTimeout(timer);
  }, [behind, tail]);
  return shown.text;
}

/** Whether `content` defines a link or a footnote, which a block other than
 *  its own may use. */
export function refersAcrossBlocks(content: string): boolean {
  return /^ {0,3}(?:> ?)*\[[^\]]+\]:/m.test(content);
}

// Exposed for unit tests only (`Markdown.test.ts`). These are the security-
// sensitive pure helpers behind H5 (TeX fallback must never touch code) and
// H8 (link scheme allow-list), plus the highlight size and nesting caps; not part of the
// public API.
export const __testing = {
  texReplace,
  rehypeTexFallback,
  shouldOpenExternally,
  misleadingHost,
  rehypeHighlightCapped,
  remarkMaxDepth,
  MAX_DEPTH,
};
