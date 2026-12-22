// The open profile, for what this device keeps per profile outside the
// database, and the hand-over of an unlocked app across the reload a profile
// switch does. The profiles themselves are in `profileStore`.

export const DEFAULT_PROFILE_ID = "default";

let activeId = DEFAULT_PROFILE_ID;

/** Set by `profileStore.hydrate`. */
export function setActiveProfileId(id: string): void {
  activeId = id;
}

export function activeProfileId(): string {
  return activeId;
}

/** localStorage key `base` for the open profile: `base` itself for Default,
 *  which keeps the keys from before profiles, `base:<id>` for the others. */
export function profileStorageKey(base: string): string {
  return activeId === DEFAULT_PROFILE_ID ? base : `${base}:${activeId}`;
}

/** sessionStorage: it survives the reload, and nothing else. */
const UNLOCKED_KEY = "loach:profile-switch-unlocked";

/** Right before a switch's reload. The switcher is hidden behind the lock
 *  screen, so the app is unlocked, and the one app lock guards every
 *  profile alike: the page after the reload shouldn't ask for it again. */
export function keepUnlockedThroughReload(): void {
  try {
    sessionStorage.setItem(UNLOCKED_KEY, "1");
  } catch {
    /* storage unavailable: the lock asks once more */
  }
}

let resumed: boolean | undefined;

/** Whether this page is the reload of a profile switch made unlocked. Read
 *  once per page load (React runs effects twice in development) and taken
 *  out, so any later reload locks as usual. */
export function resumingUnlocked(): boolean {
  if (resumed === undefined) {
    try {
      resumed = sessionStorage.getItem(UNLOCKED_KEY) === "1";
      sessionStorage.removeItem(UNLOCKED_KEY);
    } catch {
      resumed = false;
    }
  }
  return resumed;
}
