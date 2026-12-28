import { useLayoutEffect, useRef } from "react";
import { EditorView } from "@codemirror/view";
import { EditorHost } from "@/components/EditorHost";
import { TEXT_LANGUAGE } from "@/lib/writer";
import { applyLanguage, createEditorState } from "@/lib/writerExtensions";
import { cn } from "@/lib/utils";
import { noteEditorState, openedDocument } from "@/stores/writerStore";

/** The editor of document `id`, which must be open (`writerStore.open`). It
 *  carries on from the state the last one of this document left. */
export function WriterEditor({
  id,
  language,
  viewRef,
  className,
}: {
  id: string;
  language: string;
  viewRef: React.RefObject<EditorView | null>;
  className?: string;
}) {
  const host = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const opened = openedDocument(id);
    if (!opened || !host.current) return;
    const view = new EditorView({
      state: opened.state ?? createEditorState(id, opened.text),
      parent: host.current,
      scrollTo: opened.scroll,
    });
    noteEditorState(id, view.state);
    viewRef.current = view;
    opened.view = view;
    view.focus();
    return () => {
      opened.scroll = view.scrollSnapshot();
      viewRef.current = null;
      opened.view = undefined;
      view.destroy();
    };
  }, [id, viewRef]);

  useLayoutEffect(() => {
    if (viewRef.current) return applyLanguage(viewRef.current, language);
  }, [id, language, viewRef]);

  return (
    <EditorHost
      ref={host}
      viewRef={viewRef}
      className={cn(
        "min-h-0 flex-1 overflow-hidden",
        language === TEXT_LANGUAGE ? "text-base" : "[&_.cm-scroller]:font-mono [&_.cm-scroller]:text-[0.8125rem]",
        className,
      )}
    />
  );
}
