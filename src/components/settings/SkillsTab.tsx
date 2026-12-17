import { useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, FolderOpen, Loader2, Puzzle, RefreshCw, Terminal, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState, PAGE_GRID, SectionHeading } from "@/components/ui/page";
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

/** The Skills tab's buttons, on the page header's title row where the
 *  Agents tab has its own. */
export function SkillsActions() {
  const loadCatalog = useSkillStore((s) => s.loadCatalog);
  const [importing, setImporting] = useState(false);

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

  return (
    <>
      <Button
        variant="outline"
        onClick={() => void openSkillsFolder().catch((e) => toastError("Couldn't open the skills folder", e))}
        title="Skills are read from Loach's skills folder, which this opens, and from ~/.agents/skills, the folder other agents share. When both have a skill of the same name, Loach's is used."
      >
        <FolderOpen />
        Open folder
      </Button>
      <Button disabled={importing} onClick={() => void doImport()}>
        {importing ? <Loader2 className="animate-spin" /> : <Upload />}
        Import skill
      </Button>
    </>
  );
}

/**
 * Agents & Skills → Skills: Agent Skills (agentskills.io) — folders with a
 * `SKILL.md` that teach the model a kind of task. The switches here decide
 * whether models are offered them at all, whether their scripts may run
 * (each run still asks), and which installed skills are offered. One line
 * of text each; the rest is in their hover text and the docs, so the
 * skills, not the explanations, fill the tab.
 */
export function SkillsTab() {
  const enabled = useSettingsStore((s) => s.skills_enabled);
  const scripts = useSettingsStore((s) => s.skill_scripts_enabled);
  const update = useSettingsStore((s) => s.update);
  const catalog = useSkillStore((s) => s.catalog);
  const loadCatalog = useSkillStore((s) => s.loadCatalog);
  const setEnabled = useSkillStore((s) => s.setEnabled);
  const [loading, setLoading] = useState(false);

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

  const toggle = async (name: string, next: boolean) => {
    try {
      await setEnabled(name, next);
    } catch (e) {
      toastError(`Couldn't ${next ? "enable" : "disable"} ${name}`, e);
    }
  };

  return (
    <div className="space-y-10">
      {/* Both switches in one card, as a Space's settings are. Scripts are
          indented under Use skills: they need it on. */}
      <div className="divide-y divide-foreground/10 rounded-2xl border border-foreground/10 bg-foreground/[0.02]">
        <SwitchRow
          id="setting-skills-enabled"
          icon={<Puzzle className="h-4 w-4 text-foreground/55" />}
          title="Use skills"
          description={
            <>
              The model loads one when your request fits, or type <span className="font-mono">/skill</span>.
            </>
          }
          details="A loaded skill stays for the rest of the chat; remove its chip above the message box to drop it. Every enabled skill's name and description go with each message, so turn off the ones you don't use. Not in Private Chat."
        >
          <Switch
            id="setting-skills-enabled"
            checked={enabled}
            onCheckedChange={(next) => void update("skills_enabled", next)}
            className="shrink-0"
            aria-label={enabled ? "Stop using skills" : "Use skills"}
          />
        </SwitchRow>
        <SwitchRow
          id="setting-skill-scripts"
          icon={<Terminal className="h-4 w-4 text-foreground/55" />}
          title="Let skills run scripts"
          description="Every run asks first. Scripts run as you — allow only skills you trust."
          details="Lets the model run the Python, bash, Node.js or PowerShell scripts a skill comes with, using what's installed on this computer. Every run shows the command. A script can reach any file and the network. Runs stop after 5 minutes."
          className={cn("pl-10", !enabled && "opacity-60")}
        >
          <Switch
            id="setting-skill-scripts"
            checked={scripts}
            disabled={!enabled}
            onCheckedChange={(next) => void update("skill_scripts_enabled", next)}
            className="shrink-0"
            aria-label={scripts ? "Stop letting skills run scripts" : "Let skills run scripts"}
          />
        </SwitchRow>
      </div>

      <section>
        <SectionHeading
          title="Installed"
          count={catalog?.skills.length}
          action={
            <Button
              size="icon"
              variant="ghost"
              className="h-8 w-8 text-foreground/55 hover:text-foreground"
              disabled={loading}
              onClick={() => void reload()}
              aria-label="Read the skills folders again"
              title="Read the skills folders again"
            >
              <RefreshCw className={cn(loading && "animate-spin")} />
            </Button>
          }
        />
        <div className="space-y-4">
          {catalog && catalog.skills.length === 0 && catalog.problems.length === 0 && (
            <EmptyState
              compact
              icon={<Puzzle className="h-5 w-5 text-foreground/45" />}
              title="No skills installed yet"
              description={
                <>
                  Skills use the open Agent Skills format from{" "}
                  <button
                    type="button"
                    onClick={() => void openExternal("https://agentskills.io")}
                    className="underline underline-offset-2 hover:text-foreground"
                  >
                    agentskills.io
                  </button>
                  , so ones made for other agents work here too. Import a skill's folder, or put one in the
                  skills folder.
                </>
              }
            />
          )}

          {catalog && catalog.skills.length > 0 && !enabled && (
            <p className="text-xs text-foreground/50">
              Skills are off, so none of these is offered — whatever its switch says.
            </p>
          )}

          {catalog && catalog.skills.length > 0 && (
            <div className={cn(PAGE_GRID, !enabled && "opacity-60")}>
              {catalog.skills.map((skill) => (
                <article
                  key={skill.name}
                  className="flex h-full flex-col rounded-2xl border border-foreground/10 bg-foreground/[0.025] p-5"
                >
                  <header className="flex items-center justify-between gap-3">
                    {/* A switched-off skill dims its name and description. */}
                    <div className={cn("flex min-w-0 items-center gap-1.5", !skill.enabled && "opacity-60")}>
                      <h3 className="truncate font-mono text-sm font-semibold text-foreground/90" title={skill.path}>
                        {skill.name}
                      </h3>
                      <span className="shrink-0 rounded bg-foreground/[0.06] px-1.5 py-px text-2xs text-foreground/55">
                        {skill.source === "loach" ? "Loach" : "~/.agents"}
                      </span>
                    </div>
                    <Switch
                      checked={skill.enabled}
                      onCheckedChange={(next) => void toggle(skill.name, next)}
                      className="shrink-0"
                      aria-label={skill.name}
                    />
                  </header>
                  <p
                    className={cn(
                      "mt-3 line-clamp-3 text-[13px] leading-relaxed text-foreground/60",
                      !skill.enabled && "opacity-60",
                    )}
                    title={skill.description}
                  >
                    {skill.description}
                  </p>
                  {skill.warnings.map((w) => (
                    <p key={w} className="mt-2 flex items-start gap-1 text-xs text-amber-700 dark:text-amber-300">
                      <AlertTriangle className="mt-px h-3 w-3 shrink-0" />
                      {w}
                    </p>
                  ))}
                </article>
              ))}
            </div>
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
      </section>
    </div>
  );
}

/** A switch's row in the settings card: its name and one line on what it
 *  does, with `details` as the text's hover text. */
function SwitchRow({
  id,
  icon,
  title,
  description,
  details,
  className,
  children,
}: {
  id: string;
  icon: ReactNode;
  title: string;
  description: ReactNode;
  details: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("flex items-start justify-between gap-4 px-4 py-3.5", className)}>
      <div className="min-w-0" title={details}>
        <label htmlFor={id} className="flex items-center gap-2 text-sm font-medium text-foreground/85">
          {icon}
          {title}
        </label>
        <p className="mt-1 text-xs text-foreground/55">{description}</p>
      </div>
      {children}
    </div>
  );
}
