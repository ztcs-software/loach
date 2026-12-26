//! Settings -> Data: a read-only breakdown of what Loach is storing.
//!
//! Sits above the export / import / erase rows so "how big is this?" is
//! answered before the user reaches for a destructive control.

import type { BuiltinStorage, StorageStats } from "@/types";
import { BUILTIN_ID, OLLAMA_ID } from "@/types";
import { Cpu, Database, HardDrive, Loader2, Trash2 } from "lucide-react";
import { formatBytes as formatModelBytes } from "@/lib/engineSetup";
import { formatBytes } from "@/lib/utils";
import { builtinModelsStorage, engineUninstall, storageStats } from "@/lib/tauri";
import { useEffect, useState, type ReactNode } from "react";
import { SettingsCard, SettingsRow } from "@/components/settings/shared";
import { useConfirm } from "@/components/ConfirmDialog";
import { useEngineStore } from "@/stores/engineStore";
import { useModelsStore } from "@/stores/modelsStore";
import { useProvidersStore } from "@/stores/providersStore";
import { useToastStore } from "@/stores/toastStore";

export function StorageTile() {
  const { confirm } = useConfirm();
  const [stats, setStats] = useState<StorageStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [builtinDisk, setBuiltinDisk] = useState<BuiltinStorage | null>(null);

  // Model sizes are already in the store — `App` hydrates them at boot, so
  // by the time Settings opens this is a plain read with no extra IPC.
  const models = useModelsStore((s) => s.models);
  const local = models.filter((m) => m.provider === OLLAMA_ID);
  const localBytes = local.reduce((sum, m) => sum + (m.size ?? 0), 0);
  // The built-in engine's models are Loach's own: sized from their folder
  // (partial downloads included). Deleting one is on the Models page.
  const connection = useProvidersStore((s) => s.connections.find((c) => c.id === BUILTIN_ID));
  const listed = useModelsStore((s) => s.reachable[BUILTIN_ID]);
  const engine = useEngineStore((s) => s.status);
  const builtin = models.filter((m) => m.provider === BUILTIN_ID);
  // Models an uninstall left behind: no engine lists them, so they're shown,
  // and deleted, as one.
  const kept = engine?.version === null && !!builtinDisk && builtinDisk.bytes > 0;

  // Measured again whenever the list of built-in models changes (a delete,
  // a download finishing), or the engine is installed or uninstalled.
  const builtinKey = builtin.map((m) => m.id).join("\n");
  useEffect(() => {
    let cancelled = false;
    builtinModelsStorage()
      .then((s) => !cancelled && setBuiltinDisk(s))
      .catch(() => {
        /* Not measured: the tile shows the listed sizes alone. */
      });
    return () => {
      cancelled = true;
    };
  }, [engine?.version, builtinKey]);

  const deleteKept = async () => {
    const ok = await confirm({
      title: "Delete the built-in engine's models?",
      body: "This removes every model file the engine left on disk and cannot be undone.",
      confirmLabel: "Delete models",
      destructive: true,
    });
    if (!ok) return;
    try {
      await engineUninstall(true);
    } catch (e) {
      useToastStore.getState().push({
        kind: "error",
        title: "Couldn't delete the models",
        body: e instanceof Error ? e.message : String(e),
      });
    }
    // Also after a failure, which may have deleted some.
    setBuiltinDisk(await builtinModelsStorage().catch(() => null));
  };

  // The Data tab unmounts this on any tab switch and on Escape, both of
  // which are reachable while the scan is still running on a large
  // database — hence the cancelled flag rather than a bare setState.
  useEffect(() => {
    let cancelled = false;
    storageStats()
      .then((s) => {
        if (!cancelled) setStats(s);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <SettingsCard>
      <SettingsRow
        icon={Database}
        title="Database"
        control={stats && <Size>{formatBytes(stats.db_bytes + stats.wal_bytes)} on disk</Size>}
      >
        {loading && (
          <p className="mt-1 flex items-center gap-1.5 text-xs text-foreground/55">
            <Loader2 className="h-3 w-3 animate-spin" />
            Measuring…
          </p>
        )}

        {error && <p className="mt-1 text-xs text-destructive">{error}</p>}

        {!loading && !error && !stats && (
          <p className="mt-1 text-xs text-foreground/55">Storage details are only available in the desktop app.</p>
        )}

        {stats && (
          <>
            <p className="mt-1 truncate font-mono text-xs text-foreground/50" title={stats.db_path}>
              {stats.db_path}
            </p>

            <dl className="mt-3 space-y-1.5">
              <StorageLine
                label="Chats"
                detail={`${count(stats.messages)} message${stats.messages === 1 ? "" : "s"} across ${count(stats.sessions)} chat${stats.sessions === 1 ? "" : "s"}`}
                bytes={stats.message_bytes}
              />
              <StorageLine
                label="Attachments"
                detail="Inlined into messages and snippets"
                bytes={stats.attachment_bytes}
              />
              <StorageLine
                label="Spaces"
                detail={`${count(stats.spaces)} space${stats.spaces === 1 ? "" : "s"} · ${count(stats.space_files)} source${stats.space_files === 1 ? "" : "s"}`}
                bytes={stats.space_bytes}
              />
              <StorageLine
                label="Library"
                detail={`${count(stats.library_items)} item${stats.library_items === 1 ? "" : "s"} · search index`}
                bytes={stats.library_bytes}
              />
              <StorageLine
                label="Writer"
                detail={`${count(stats.documents)} document${stats.documents === 1 ? "" : "s"} · earlier versions`}
                bytes={stats.document_bytes}
              />
              <StorageLine
                label="Other"
                detail={`${count(stats.snippets)} snippet${stats.snippets === 1 ? "" : "s"} · ${count(stats.mcp_servers)} MCP server${stats.mcp_servers === 1 ? "" : "s"} · settings`}
                bytes={stats.other_bytes}
              />
            </dl>
          </>
        )}
      </SettingsRow>

      {(connection || kept) && (
        <SettingsRow
          icon={Cpu}
          title="Built-in engine models"
          description={
            kept
              ? "Left from the engine you uninstalled. Reinstall it to use them again."
              : connection?.enabled === false
                ? `${connection.name} is switched off in Settings → Providers, so its models aren't listed.`
                : builtin.length > 0
                  ? `${count(builtin.length)} model${builtin.length === 1 ? "" : "s"}, unfinished downloads included in the size. Delete them on the Models page.`
                  : listed
                    ? "No models downloaded."
                    : listed === false
                      ? "Couldn't list them: the engine isn't running."
                      : "Checking…"
          }
          control={builtinDisk && <Size>{formatModelBytes(builtinDisk.bytes)} on disk</Size>}
        >
          {builtinDisk && (
            <p className="mt-1 truncate font-mono text-xs text-foreground/50" title={builtinDisk.path}>
              {builtinDisk.path}
            </p>
          )}
          {kept && engine.state !== "installing" && (
            <button
              type="button"
              onClick={() => void deleteKept()}
              className="mt-2 inline-flex items-center gap-1.5 text-xs text-foreground/60 transition-colors hover:text-destructive"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete these models
            </button>
          )}
        </SettingsRow>
      )}

      <SettingsRow
        icon={HardDrive}
        title="Ollama models"
        description={
          local.length === 0
            ? "No Ollama models found. Ollama may not be running."
            : `${count(local.length)} model${local.length === 1 ? "" : "s"}, stored by Ollama rather than Loach.`
        }
        control={local.length > 0 && <Size>{formatModelBytes(localBytes)}</Size>}
      />
    </SettingsCard>
  );
}

function Size({ children }: { children: ReactNode }) {
  return <span className="shrink-0 text-xs leading-5 tabular-nums text-foreground/75">{children}</span>;
}

/** One label / detail / size line of the database breakdown. */
function StorageLine({
  label,
  detail,
  bytes,
}: {
  label: string;
  detail: string;
  bytes: number;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="min-w-0 text-xs text-foreground/60">
        <span className="text-foreground/80">{label}</span>
        <span className="ml-2 text-foreground/50">{detail}</span>
      </dt>
      <dd className="shrink-0 text-xs tabular-nums text-foreground/70">
        {formatBytes(bytes)}
      </dd>
    </div>
  );
}

const count = (n: number) => n.toLocaleString();
