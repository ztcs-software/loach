//! Settings -> About: the version in use, updates, where to read more, and
//! what the built-in engine is made of.

import type { ReactNode } from "react";
import { BookOpen, Heart } from "lucide-react";
import loachHead from "@/assets/loach-head.svg";
import { UpdatesPanel } from "@/components/UpdatesPanel";
import { openExternal, openThirdPartyLicenses } from "@/lib/tauri";
import { useToastStore } from "@/stores/toastStore";

const GITHUB_URL = "https://github.com/ztcs-software/loach";
const DOCS_URL = "https://docs.loach.dev";
const SPONSOR_URL = "https://github.com/sponsors/ztcs-software";

/* Brand mark. lucide dropped its brand icons in v1 — one glyph doesn't
 * justify a dependency, so the path lives here next to its button. */
const GITHUB_PATH =
  "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12";

/** The logo's loach, without its tile, on the gradient an active chat has:
 *  the same classes App puts behind the chat, so the two can't drift apart.
 *  Softened: at full strength it was too loud for a dialog. */
function Banner() {
  return (
    <div className="relative flex h-[140px] items-center overflow-hidden rounded-2xl border border-foreground/10">
      <div className="app-mesh absolute inset-0 opacity-60" data-settled aria-hidden>
        <div className="app-mesh-settled" />
      </div>
      {/* The sidebar shows the page's name; screen readers get it here. */}
      <h3 className="sr-only">About</h3>
      <img src={loachHead} alt="" width={140} height={140} draggable={false} className="relative shrink-0" />
      <div className="relative min-w-0 pl-5 pr-6">
        <div className="flex items-baseline gap-2.5">
          <h4 className="text-3xl font-semibold tracking-tight">Loach</h4>
          <span className="font-mono text-xs text-foreground/60">v{__APP_VERSION__}</span>
        </div>
        <p className="mt-1.5 text-sm text-foreground/75">A private, local-first AI workspace.</p>
      </div>
    </div>
  );
}

function LinkTile({
  icon,
  title,
  description,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-w-0 items-center gap-3 rounded-2xl border border-foreground/10 bg-foreground/[0.02] px-3.5 py-2.5 text-left transition-colors hover:border-foreground/20 hover:bg-foreground/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:h-4 [&_svg]:w-4 [&_svg]:shrink-0 [&_svg]:text-foreground/55"
    >
      {icon}
      <span className="min-w-0">
        <span className="block truncate text-sm font-medium text-foreground/85">{title}</span>
        <span className="block truncate text-xs text-foreground/55">{description}</span>
      </span>
    </button>
  );
}

function TextLink({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="underline underline-offset-2 hover:text-foreground">
      {children}
    </button>
  );
}

export function AboutTab() {
  return (
    <>
      <Banner />
      <UpdatesPanel />
      <div className="grid grid-cols-3 gap-2.5">
        <LinkTile
          icon={<BookOpen />}
          title="Docs"
          description="User guide"
          onClick={() => void openExternal(DOCS_URL)}
        />
        <LinkTile
          icon={
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              <path d={GITHUB_PATH} />
            </svg>
          }
          title="GitHub"
          description="Source code"
          onClick={() => void openExternal(GITHUB_URL)}
        />
        <LinkTile
          icon={<Heart />}
          title="Sponsor us"
          description="On GitHub"
          onClick={() => void openExternal(SPONSOR_URL)}
        />
      </div>
      <p className="text-xs leading-relaxed text-foreground/55">
        Loach is open source under the Apache License 2.0. The built-in engine is{" "}
        <TextLink onClick={() => void openExternal("https://github.com/lemonade-sdk/lemonade")}>Lemonade</TextLink>{" "}
        (Apache License 2.0) running{" "}
        <TextLink onClick={() => void openExternal("https://github.com/ggml-org/llama.cpp")}>llama.cpp</TextLink> (MIT
        License), both downloaded from GitHub when you install it. See all{" "}
        <TextLink
          onClick={() =>
            void openThirdPartyLicenses().catch((e) =>
              useToastStore
                .getState()
                .push({ kind: "error", title: "Couldn't open the licenses", body: String(e) }),
            )
          }
        >
          third-party licenses
        </TextLink>
        .
      </p>
    </>
  );
}
