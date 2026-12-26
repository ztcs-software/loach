import { useMemo } from "react";

/**
 * The code of a block that's still being written — a left gutter of line
 * numbers next to plain text, with both axes of scrolling owned by the outer
 * container so the horizontal scrollbar lands at the bottom of the viewport.
 * Without colours: working them out again at every token was the canvas's main
 * streaming cost. `CanvasEditor`, which takes over once the block is complete,
 * has them, and its lines are laid out the same (in px, as CodeMirror's are).
 */
export function CodeView({ code }: { code: string }) {
  const lineCount = useMemo(() => {
    if (!code) return 1;
    // Trailing newlines would otherwise add a phantom blank line at the
    // bottom; trim them off the count specifically.
    return code.replace(/\n+$/, "").split("\n").length;
  }, [code]);

  return (
    <div className="flex-1 overflow-auto">
      <div className="flex w-max min-w-full font-mono text-[0.8125rem] leading-[1.65]">
        <pre
          aria-hidden
          className="code-gutter sticky left-0 z-10 select-none py-[8px] pl-[20px] pr-[12px] text-right tabular-nums text-foreground/50"
        >
          {Array.from({ length: lineCount }, (_, i) => i + 1).join("\n")}
        </pre>
        <pre className="py-[8px] pl-[6px] pr-[24px] text-foreground">
          <code>{code}</code>
        </pre>
      </div>
    </div>
  );
}
