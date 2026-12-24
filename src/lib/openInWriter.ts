import { useModelsStore } from "@/stores/modelsStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useToastStore } from "@/stores/toastStore";
import { useUIStore } from "@/stores/uiStore";
import { useWriterStore } from "@/stores/writerStore";

/** One is being made: a second click mustn't make another. */
let opening = false;

/** Make a document of text from elsewhere in Loach and show it in Writer.
 *  `language` is what a code block calls it, "markdown" for text. */
export async function openInWriter(text: string, language: string | null | undefined, title?: string) {
  if (opening) return;
  opening = true;
  try {
    // Knows every language, and comes with the editor.
    const { languageOfBlock } = await import("@/lib/writerExtensions");
    await useWriterStore
      .getState()
      .create({ title, content: text.replace(/\r\n?/g, "\n"), language: languageOfBlock(language) ?? "text" });
    useSpaceStore.getState().setViewingSpace(null);
    useModelsStore.getState().setViewingModel(null);
    useUIStore.getState().setSidebarTab("writer");
  } catch (e) {
    useToastStore.getState().push({
      kind: "error",
      title: "Couldn't open it in Writer",
      body: e instanceof Error ? e.message : String(e),
    });
  } finally {
    opening = false;
  }
}
