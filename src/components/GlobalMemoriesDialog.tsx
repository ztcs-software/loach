import { useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  leaveField,
} from "@/components/ui/dialog";
import { MemoryList } from "@/components/MemoryList";
import { useChatStore } from "@/stores/chatStore";
import { useGlobalMemoryStore } from "@/stores/globalMemoryStore";
import { useModelsStore } from "@/stores/modelsStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSpaceStore } from "@/stores/spaceStore";
import { useToastStore } from "@/stores/toastStore";
import { useUIStore } from "@/stores/uiStore";

const EMPTY: never[] = [];

/** Editor for the global memory list, opened from Settings → Features. */
export function GlobalMemoriesDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const memories = useGlobalMemoryStore((s) => s.memories);
  const load = useGlobalMemoryStore((s) => s.load);
  const addMemory = useGlobalMemoryStore((s) => s.addMemory);
  const updateMemory = useGlobalMemoryStore((s) => s.updateMemory);
  const removeMemory = useGlobalMemoryStore((s) => s.removeMemory);
  const removeMemories = useGlobalMemoryStore((s) => s.removeMemories);
  const enabled = useSettingsStore((s) => s.global_memory_enabled);
  // Radix hears Escape on the document before the edit field does, so Esc
  // while editing a memory closed the whole dialog instead of the edit.
  const [editingMemory, setEditingMemory] = useState(false);

  useEffect(() => {
    if (open && memories === null) {
      void load().catch((e) => notify("load global memories", e));
    }
  }, [open, memories, load]);

  const openChat = (sessionId: string) => {
    // Leave both dialogs and any Space or model view behind so the chat is
    // actually visible when the selection lands.
    onOpenChange(false);
    useUIStore.getState().setSettingsOpen(false);
    useSpaceStore.getState().setViewingSpace(null);
    useModelsStore.getState().setViewingModel(null);
    useUIStore.getState().setSidebarTab("chats");
    void useChatStore.getState().selectSession(sessionId);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) leaveField();
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="max-w-2xl !rounded-3xl"
        onEscapeKeyDown={(e) => {
          if (editingMemory) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Global memories</DialogTitle>
          <DialogDescription>
            Facts the assistant remembers in every chat, inside or outside a
            Space. Never used in Private Chat.
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[60vh] overflow-y-auto pr-1">
          <MemoryList
            memories={memories ?? EMPTY}
            enabled={enabled}
            emptyText={
              enabled
                ? "No global memories yet — chat outside a Space and the extractor will start saving durable facts here."
                : "Global memory is off. Turn it on to start collecting facts."
            }
            onAdd={(content) =>
              addMemory({ content }).catch((e) => {
                notify("add memory", e);
                // Rethrow so MemoryList keeps the typed draft.
                throw e;
              })
            }
            onUpdate={(id, content) =>
              updateMemory(id, content).catch((e) => {
                notify("update memory", e);
                // Rethrow so MemoryList stays in edit mode.
                throw e;
              })
            }
            onRemove={(id) =>
              removeMemory(id).catch((e) => notify("remove memory", e))
            }
            onRemoveMany={(ids) =>
              removeMemories(ids).catch((e) => notify("remove memories", e))
            }
            onOpenChat={openChat}
            onEditingChange={setEditingMemory}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}

function notify(action: string, e: unknown) {
  useToastStore.getState().push({
    kind: "error",
    title: `Couldn't ${action}`,
    body: e instanceof Error ? e.message : String(e),
  });
}
