import {
  Archive,
  Cpu,
  Database,
  Info,
  Library,
  Lock,
  MessagesSquare,
  Plug,
  Server,
  User,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  leaveField,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useUIStore, type SettingsTab } from "@/stores/uiStore";
import { isUpdateInstalling } from "@/lib/updater";
import { McpPanel } from "@/components/McpPanel";
import { SecurityPanel } from "@/components/SecurityPanel";
import { AboutTab } from "@/components/settings/AboutTab";
import { ArchivePanel } from "@/components/settings/ArchivePanel";
import { ChatsTab } from "@/components/settings/ChatsTab";
import { GeneralTab } from "@/components/settings/GeneralTab";
import { LibraryTab } from "@/components/settings/LibraryTab";
import { LocalModelsTab } from "@/components/settings/LocalModelsTab";
import { ProvidersTab } from "@/components/settings/ProvidersTab";
import { SectionTitle, SettingsCard } from "@/components/settings/shared";
import {
  ExactAnswers,
  InstructionsFallbackToggle,
  TOOL_GROUPS,
  ToolToggleRow,
  WebSearchKeyField,
} from "@/components/settings/ToolToggles";
import { DataPanel } from "@/components/settings/DataPanel";

/** In groups: the app and its chats, what models run on and can use, what's
 *  kept and who can open it, and About. `first` starts a group, set off by a
 *  gap. */
const NAV: { value: SettingsTab; label: string; icon: LucideIcon; first?: boolean }[] = [
  { value: "general", label: "General", icon: User },
  { value: "chats", label: "Chats", icon: MessagesSquare },
  { value: "providers", label: "Providers", icon: Server, first: true },
  { value: "local-models", label: "Local models", icon: Cpu },
  { value: "tools", label: "Tools", icon: Wrench },
  { value: "mcp", label: "MCP", icon: Plug },
  { value: "library", label: "Library", icon: Library },
  { value: "archive", label: "Archive", icon: Archive, first: true },
  { value: "data", label: "Data", icon: Database },
  { value: "security", label: "Security", icon: Lock },
  { value: "about", label: "About", icon: Info, first: true },
];

export function SettingsDialog() {
  const open = useUIStore((s) => s.settingsOpen);
  const setOpen = useUIStore((s) => s.setSettingsOpen);
  const settingsTab = useUIStore((s) => s.settingsTab);
  const setSettingsTab = useUIStore((s) => s.setSettingsTab);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // Refuse to close mid-install. The download can't be stopped and the
        // app relaunches itself when it lands, so dismissing here would hide
        // the progress bar and then restart the app out from under someone
        // who thought they'd cancelled — the same reason the launch-time
        // update dialog blocks its own dismissal.
        if (!next && isUpdateInstalling()) return;
        if (!next) leaveField();
        setOpen(next);
      }}
    >
      <DialogContent className="max-w-3xl !rounded-3xl overflow-hidden p-0 gap-0">
        {/* Keep Radix a11y metadata — visually hidden since the sidebar owns the heading */}
        <DialogTitle className="sr-only">Settings</DialogTitle>
        <DialogDescription className="sr-only">
          Configure providers, system prompts, appearance, and more.
        </DialogDescription>

        <Tabs
          value={settingsTab}
          onValueChange={(v) => {
            // Switching tabs unmounts UpdatesPanel, which would strand an
            // in-flight install with no visible progress. Same guard as the
            // dialog's own close.
            if (isUpdateInstalling()) return;
            setSettingsTab(v as typeof settingsTab);
          }}
          orientation="vertical"
          // `min-w-0`: a line that can't wrap widened the page past the dialog.
          className="flex h-[540px] max-h-[85vh] min-w-0"
        >
          {/* ─────────── Left column: vertical nav ─────────── */}
          <div className="flex w-56 shrink-0 flex-col border-r border-foreground/[0.06] p-3">
            <div className="px-2 pb-4 pt-1.5">
              <h2 className="text-base font-semibold tracking-tight">Settings</h2>
            </div>
            <TabsList
              className={
                // `!` modifiers override the shared primitive's pill/card baseline
                "!flex !h-auto !flex-col !items-stretch !justify-start !gap-0.5 " +
                "!rounded-none !border-0 !bg-transparent !p-0 !backdrop-blur-none " +
                "text-foreground/70 shadow-none"
              }
            >
              {NAV.map(({ value, label, icon: Icon, first }) => (
                <TabsTrigger
                  key={value}
                  value={value}
                  className={
                    (first ? "mt-3 " : "") +
                    "group relative !justify-start gap-2.5 rounded-xl px-3 py-2 text-sm font-normal " +
                    "text-foreground/65 shadow-none transition-colors " +
                    "hover:bg-foreground/[0.06] hover:text-foreground " +
                    "data-[state=active]:!bg-foreground/10 data-[state=active]:text-foreground " +
                    "data-[state=active]:shadow-[0_1px_0_0_rgba(255,255,255,0.06)_inset]"
                  }
                >
                  <Icon className="h-4 w-4 shrink-0 text-foreground/55 transition-colors group-hover:text-foreground/85 group-data-[state=active]:text-primary" />
                  <span>{label}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </div>

          {/* ─────────── Right column: scrolling content ─────────── */}
          <div className="flex min-w-0 flex-1 flex-col">
            {/* Keyed by tab, so each one opens at its top rather than where
                the last was scrolled to. */}
            <div key={settingsTab} className="flex-1 overflow-y-auto px-8 pb-8 pt-6 pr-14 [scrollbar-gutter:stable]">
              {/* pr-14 keeps the scrolling content clear of the dialog's absolute close X */}

              <TabsContent value="providers" className="mt-0 space-y-6 focus-visible:ring-0 focus-visible:ring-offset-0">
                <ProvidersTab />
              </TabsContent>

              <TabsContent value="general" className="mt-0 space-y-6 focus-visible:ring-0 focus-visible:ring-offset-0">
                <GeneralTab open={open} />
              </TabsContent>

              <TabsContent value="chats" className="mt-0 space-y-6 focus-visible:ring-0 focus-visible:ring-offset-0">
                <ChatsTab open={open} />
              </TabsContent>

              <TabsContent value="local-models" className="mt-0 space-y-6 focus-visible:ring-0 focus-visible:ring-offset-0">
                <LocalModelsTab />
              </TabsContent>

              <TabsContent value="tools" className="mt-0 space-y-6 focus-visible:ring-0 focus-visible:ring-offset-0">
                <SectionTitle>Tools</SectionTitle>
                <p className="text-[13px] text-foreground/55">
                  Additional capabilities Loach can offer for the models.
                </p>

                {TOOL_GROUPS.map(({ title, tools }) => (
                  <section key={title} aria-label={title} className="space-y-3">
                    <h4 className="text-sm font-semibold text-foreground">{title}</h4>
                    <SettingsCard>
                      {tools.map((tool) => (
                        <ToolToggleRow key={tool.key} tool={tool}>
                          {tool.key === "web_search_enabled" && <WebSearchKeyField />}
                          {tool.key === "workspace_tool_enabled" && <InstructionsFallbackToggle />}
                        </ToolToggleRow>
                      ))}
                    </SettingsCard>
                  </section>
                ))}
                <section aria-label="Exact answers" className="space-y-3">
                  <ExactAnswers />
                </section>
              </TabsContent>

              <TabsContent value="library" className="mt-0 space-y-6 focus-visible:ring-0 focus-visible:ring-offset-0">
                <LibraryTab />
              </TabsContent>

              <TabsContent value="mcp" className="mt-0 focus-visible:ring-0 focus-visible:ring-offset-0">
                <McpPanel />
              </TabsContent>

              <TabsContent value="archive" className="mt-0 space-y-4 focus-visible:ring-0 focus-visible:ring-offset-0">
                <SectionTitle>Archive</SectionTitle>
                <p className="text-[13px] text-foreground/55">
                  Chats you've moved out of the main list. Unarchive to bring
                  them back, or delete permanently.
                </p>
                <ArchivePanel onOpenChat={() => setOpen(false)} />
              </TabsContent>

              <TabsContent value="data" className="mt-0 space-y-5 focus-visible:ring-0 focus-visible:ring-offset-0">
                <SectionTitle>Data</SectionTitle>
                <p className="text-[13px] text-foreground/55">
                  Back up, restore or clear what Loach has stored on this
                  computer. Backups leave out your API keys and the built-in
                  engine's models.
                </p>
                <DataPanel />
              </TabsContent>

              <TabsContent value="security" className="mt-0 focus-visible:ring-0 focus-visible:ring-offset-0">
                <SectionTitle>Security</SectionTitle>
                <div className="mt-5">
                  <SecurityPanel />
                </div>
              </TabsContent>

              <TabsContent value="about" className="mt-0 space-y-5 focus-visible:ring-0 focus-visible:ring-offset-0">
                <AboutTab />
              </TabsContent>
            </div>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
