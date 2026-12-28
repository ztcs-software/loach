import { isImportedFile } from "@/lib/builtinCatalog";

/** What to ask before deleting a local model: from the Models page and from
 *  its settings. An imported GGUF is only taken off the list. */
export function deleteModelPrompt(model: string, checkpoint: string | undefined) {
  return isImportedFile(checkpoint)
    ? {
        title: `Remove “${model}”?`,
        body: `It's taken off Loach's list; its file stays where it is: ${checkpoint}. Its settings in Loach are kept, for if you import it again.`,
        confirmLabel: "Remove model",
        destructive: true,
      }
    : {
        title: `Delete “${model}”?`,
        body: "This removes the model files from disk and cannot be undone. Its settings in Loach are kept, for if you download it again.",
        confirmLabel: "Delete model",
        destructive: true,
      };
}
