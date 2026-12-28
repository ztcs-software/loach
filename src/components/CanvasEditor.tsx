import { useLayoutEffect, useRef } from "react";
import { EditorView } from "@codemirror/view";
import { EditorHost } from "@/components/EditorHost";
import { applyLanguage, createCodeState, languageOfBlock } from "@/lib/writerExtensions";
import { canvasDraft } from "@/stores/canvasStore";

/** The code canvas's editor, for the block `original` (`canvasStore`). A block
 *  changed before carries on from there. */
export function CanvasEditor({
  original,
  language,
  viewRef,
}: {
  original: string;
  language: string | null;
  viewRef: React.RefObject<EditorView | null>;
}) {
  const host = useRef<HTMLDivElement>(null);

  // Not focused: the canvas is opened to read code as often as to change it,
  // and the message being written keeps the cursor.
  useLayoutEffect(() => {
    if (!host.current) return;
    const opened = canvasDraft(original);
    const view = new EditorView({
      state: opened?.state ?? createCodeState(original),
      parent: host.current,
      scrollTo: opened?.scroll,
    });
    viewRef.current = view;
    return () => {
      const draft = canvasDraft(original);
      if (draft) {
        draft.state = view.state;
        draft.scroll = view.scrollSnapshot();
      }
      viewRef.current = null;
      view.destroy();
    };
  }, [original, viewRef]);

  // Markdown too is code here.
  useLayoutEffect(() => {
    if (viewRef.current) return applyLanguage(viewRef.current, languageOfBlock(language) ?? "text", false);
  }, [original, language, viewRef]);

  return (
    <EditorHost
      ref={host}
      viewRef={viewRef}
      className="code-canvas min-h-0 flex-1 overflow-hidden [&_.cm-scroller]:font-mono [&_.cm-scroller]:text-[0.8125rem]"
    />
  );
}
