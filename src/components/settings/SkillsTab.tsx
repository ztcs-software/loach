import { useEffect, useState } from "react";
import { AlertTriangle, FolderOpen, Loader2, Plus, Puzzle, RefreshCw, Terminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { importSkill, openExternal, openSkillsFolder } from "@/lib/tauri";
import { cn } from "@/lib/utils";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSkillStore } from "@/stores/skillStore";
import { useToastStore } from "@/stores/toastStore";

function toastError(title: string, e: unknown) {
  useToastStore.getState().push({
    kind: "error",
    title,
    body: e instanceof Error ? e.message : String(e),
  });
}

/**
 * Agents & Skills → Skills: Agent Skills (agentskills.io) — folders with a
 * `SKILL.md` that teach the model a kind of task. The switches here decide
 * whether models are offered them at all, whether their scripts may run
 * (each run still asks), and which installed skills are offered.
 */
export function SkillsTab() {
  const enabled = useSettingsStore((s) => s.skills_enabled);
  const scripts = useSettingsStore((s) => s.skill_scripts_enabled);
  const update = useSettingsStore((s) => s.update);
  const catalog = useSkillStore((s) => s.catalog);
  const loadCatalog = useSkillStore((s) => s.loadCatalog);
  const setEnabled = useSkillStore((s) => s.setEnabled);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);

  const reload = async () => {
    setLoading(true);
    try {
      await loadCatalog();
    } catch (e) {
      toastError("Couldn't read the skills folders", e);
    } finally {
      setLoading(false);
    }
  };

  // Read the folders each time the tab opens: skills are added and removed
  // outside Loach, in a file manager or by another agent.
  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const doImport = async () => {
    setImporting(true);
    try {
      const name = await importSkill();
      if (name === null) return;
      await loadCatalog();
      useToastStore.getState().push({ kind: "info", title: "Skill imported", body: name });
    } catch (e) {
      toastError("Couldn't import the skill", e);
    } finally {
      setImporting(false);
    }
  };

  const toggle = async (name: string, next: boolean) => {
    try {
      await setEnabled(name, next);
    } catch (e) {
      toastError(`Couldn't ${next ? "enable" : "disable"} ${name}`, e);
    }
  };

  return (
    <>
      <p className="text-[13px] text-foreground/55">
        A skill is a folder with a <span className="font-mono">SKILL.md</span> that teaches the model
        how to do a particular task, sometimes with extra files and scripts. Loach uses the open
        Agent Skills format from{" "}
        <button
          type="button"
          onClick={() => void openExternal("https://agentskills.io")}
          className="underline underline-offset-2 hover:text-foreground"
        >
          agentskills.io
        </button>
        , so skills made for other agents work here too.
      </p>

      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <Label htmlFor="setting-skills-enabled" className="flex items-center gap-1.5">
            <Puzzle className="h-3.5 w-3.5 text-foreground/60" />
            Use skills
          </Label>
          <p className="mt-1 text-xs text-foreground/50">
            The model picks a skill when your request fits it, or you can load one with{" "}
            <span className="font-mono">/skill</span>. It stays for the rest of the chat; remove its
            chip above the message box to drop it. Every enabled skill's name and description go
            with each message, so turn off the ones you don't use. Not in Private Chat.
          </p>
        </div>
        <Switch id="setting-skills-enabled"
          checked={enabled}
          onCheckedChange={(next) => void update("skills_enabled", next)}
          className="shrink-0"
          aria-label={enabled ? "Stop using skills" : "Use skills"}
        />
      </div>

      <div
        className={cn(
          "ml-5 flex items-start justify-between gap-4 border-l border-foreground/10 pl-3",
          !enabled && "opacity-60",
        )}
      >
        <div className="min-w-0">
          <Label htmlFor="setting-skill-scripts" className="flex items-center gap-1.5">
            <Terminal className="h-3.5 w-3.5 text-foreground/60" />
            Let skills run scripts
          </Label>
          <p className="mt-1 text-xs text-foreground/50">
            Lets the model run the Python, bash, Node.js or PowerShell scripts a skill comes with,
            using what's installed on this computer. Every run asks you first and shows the command.
            A script runs as you, so it can reach any file and the network: only allow skills you
            trust. Runs stop after 5 minutes.
          </p>
        </div>
        <Switch id="setting-skill-scripts"
          checked={scripts}
          disabled={!enabled}
          onCheckedChange={(next) => void update("skill_scripts_enabled", next)}
          className="shrink-0"
          aria-label={scripts ? "Stop letting skills run scripts" : "Let skills run scripts"}
        />
      </div>

      <div className="space-y-3">
        {/* Laid out like the switch rows above — the text under its label,
            the buttons beside both — so the label sits as close to its
            text as theirs do. Narrow, the buttons go below. */}
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="min-w-64 flex-1">
            <Label className="block">Installed skills</Label>
            <p className="mt-1 text-xs text-foreground/50">
              Read from Loach's skills folder and from <span className="font-mono">~/.agents/skills</span>,
              the folder other agents share. When both have a skill of the same name, Loach's is used.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5 rounded-lg"
              disabled={importing}
              onClick={() => void doImport()}
            >
              {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
              Import folder…
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="gap-1.5 rounded-lg text-foreground/65"
              onClick={() => void openSkillsFolder().catch((e) => toastError("Couldn't open the skills folder", e))}
            >
              <FolderOpen className="h-3.5 w-3.5" />
              Open folder
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="gap-1.5 rounded-lg text-foreground/65"
              disabled={loading}
              onClick={() => void reload()}
              aria-label="Read the skills folders again"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
              Refresh
            </Button>
          </div>
        </div>

        {catalog && catalog.skills.length === 0 && catalog.problems.length === 0 && (
          <div className="rounded-xl border border-dashed border-foreground/15 px-4 py-6 text-center text-xs text-foreground/50">
            No skills installed yet. Import a skill's folder, or put one in the skills folder.
          </div>
        )}

        {catalog && catalog.skills.length > 0 && !enabled && (
          <p className="text-xs text-foreground/50">
            Skills are off, so none of these is offered — whatever its switch says.
          </p>
        )}

        {catalog && catalog.skills.length > 0 && (
          <ul
            className={cn("divide-y divide-foreground/10 rounded-xl border border-foreground/10", !enabled && "opacity-60")}
          >
            {catalog.skills.map((skill) => (
              <li key={skill.name} className="flex items-start justify-between gap-4 px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  {/* A switched-off skill dims its name and description;
                      the path, already faint, would turn unreadable. */}
                  <div className={cn("flex flex-wrap items-center gap-1.5", !skill.enabled && "opacity-60")}>
                    <span className="font-mono text-xs font-medium text-foreground/85">{skill.name}</span>
                    <span className="rounded bg-foreground/[0.06] px-1.5 py-px text-2xs text-foreground/55">
                      {skill.source === "loach" ? "Loach" : "~/.agents"}
                    </span>
                  </div>
                  <p className={cn("mt-0.5 text-xs text-foreground/55", !skill.enabled && "opacity-60")}>
                    {skill.description}
                  </p>
                  {/* No width of its own (`w-0 min-w-full`): in the page's
                      scroll area a long path otherwise widened the whole
                      page instead of being cut short. Cut at the start, so
                      the skill's own folder stays in view. */}
                  <p
                    className="mt-0.5 w-0 min-w-full truncate text-left font-mono text-2xs text-foreground/40 [direction:rtl]"
                    title={skill.path}
                  >
                    <bdi>{skill.path}</bdi>
                  </p>
                  {skill.warnings.map((w) => (
                    <p key={w} className="mt-0.5 flex items-start gap-1 text-xs text-amber-700 dark:text-amber-300">
                      <AlertTriangle className="mt-px h-3 w-3 shrink-0" />
                      {w}
                    </p>
                  ))}
                </div>
                <Switch
                  checked={skill.enabled}
                  onCheckedChange={(next) => void toggle(skill.name, next)}
                  className="mt-0.5 shrink-0"
                  aria-label={skill.name}
                />
              </li>
            ))}
          </ul>
        )}

        {catalog && catalog.problems.length > 0 && (
          <div className="space-y-1.5 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2.5">
            <div className="flex items-center gap-1.5 text-xs font-medium text-amber-800 dark:text-amber-200">
              <AlertTriangle className="h-3.5 w-3.5" />
              Not loaded
            </div>
            {catalog.problems.map((p) => (
              <div key={p.path + p.message} className="text-xs">
                <div className="font-mono text-foreground/60 [overflow-wrap:anywhere]">{p.path}</div>
                <div className="text-foreground/70">{p.message}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
