import { defaultFilename } from "@/lib/codeExport";
import type { WriterDocumentMeta } from "@/types";

/** Longest document, in characters: as the backend has it
 *  (`db/documents.rs`). */
export const MAX_DOCUMENT_CHARS = 500_000;

/** The language of a text document; every other one is code. */
export const TEXT_LANGUAGE = "markdown";

/** What a code document can be, by the name CodeMirror knows it by. A file
 *  opened from disk can be in others too. */
export const CODE_LANGUAGES: readonly { id: string; label: string }[] = [
  { id: "text", label: "Plain text" },
  { id: "c", label: "C" },
  { id: "c#", label: "C#" },
  { id: "c++", label: "C++" },
  { id: "css", label: "CSS" },
  { id: "dockerfile", label: "Dockerfile" },
  { id: "go", label: "Go" },
  { id: "html", label: "HTML" },
  { id: "java", label: "Java" },
  { id: "javascript", label: "JavaScript" },
  { id: "json", label: "JSON" },
  { id: "jsx", label: "JSX" },
  { id: "kotlin", label: "Kotlin" },
  { id: "lua", label: "Lua" },
  { id: "php", label: "PHP" },
  { id: "powershell", label: "PowerShell" },
  { id: "python", label: "Python" },
  { id: "ruby", label: "Ruby" },
  { id: "rust", label: "Rust" },
  { id: "scss", label: "SCSS" },
  { id: "shell", label: "Shell" },
  { id: "sql", label: "SQL" },
  { id: "swift", label: "Swift" },
  { id: "toml", label: "TOML" },
  { id: "tsx", label: "TSX" },
  { id: "typescript", label: "TypeScript" },
  { id: "xml", label: "XML" },
  { id: "yaml", label: "YAML" },
];

export function languageLabel(language: string): string {
  if (language === TEXT_LANGUAGE) return "Text";
  return CODE_LANGUAGES.find((l) => l.id === language)?.label ?? language;
}

/** What a document is called: its title, or its first line until it has one. */
export function documentName(doc: Pick<WriterDocumentMeta, "title" | "excerpt" | "language">): string {
  if (doc.title.trim()) return doc.title.trim();
  let line = doc.excerpt.trimStart().split("\n", 1)[0];
  // Without the marks of a heading, a quote or a list, and of bold and code.
  if (doc.language === TEXT_LANGUAGE) line = line.replace(/^(?:#{1,6}|>|[-*+]|\d+[.)])\s+/, "").replace(/\*\*|__|`/g, "");
  return line.trim().slice(0, 80).toWellFormed() || "Untitled";
}

/** Whether the first line is a good enough title: a text's main heading, or all
 *  there is. */
export function namesItself(text: string, language: string): boolean {
  const written = text.trim();
  if (language === TEXT_LANGUAGE && /^#[ \t]+\S/.test(written)) return true;
  return !written.includes("\n") && written.length <= 80;
}

/** The name an export suggests: the document's, with its extension. */
export function exportName(doc: Pick<WriterDocumentMeta, "title" | "excerpt" | "language">): string {
  // Not the characters a file name can't have on Windows.
  const name = documentName(doc).replace(/[\s\\/:*?"<>|\p{Cc}]+/gu, " ").replace(/[ .]+$/, "").trim() || "Untitled";
  const ext = /\.\w+$/.exec(defaultFilename(doc.language))?.[0] ?? "";
  // A code document named after its file has one already.
  const named = doc.language === TEXT_LANGUAGE ? /\.(md|markdown|txt)$/i : /\.\w{1,12}$/;
  return named.test(name) ? name : name + ext;
}
