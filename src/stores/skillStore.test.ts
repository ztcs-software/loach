// Two quick skill switches each load the list again, and the older list could
// come back last, showing a switch in the position it had before.

import { describe, it, expect, vi } from "vitest";

const pending: ((v: unknown) => void)[] = [];
const later = vi.fn(() => new Promise((resolve) => void pending.push(resolve)));
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  listSkills: () => later(),
  sessionSkills: () => later(),
}));

import { useSkillStore } from "./skillStore";

describe("skills loaded twice at once", () => {
  it("shows the later catalogue, whichever comes back last", async () => {
    const { loadCatalog } = useSkillStore.getState();
    const both = [loadCatalog(), loadCatalog()];
    const [older, newer] = [{ skills: ["older"] }, { skills: ["newer"] }];
    pending.splice(0).forEach((resolve, i) => setTimeout(() => resolve([older, newer][i]), 10 - 5 * i));
    await Promise.all(both);
    expect(useSkillStore.getState().catalog).toBe(newer);
  });

  it("does so for each chat's skills by itself", async () => {
    const { loadSession } = useSkillStore.getState();
    const all = [loadSession("a"), loadSession("a"), loadSession("b")];
    const [older, newer, other] = pending.splice(0);
    other(["other"]);
    newer(["newer"]);
    await Promise.resolve();
    older(["older"]);
    await Promise.all(all);
    expect(useSkillStore.getState().bySession).toEqual({ a: ["newer"], b: ["other"] });
  });
});
