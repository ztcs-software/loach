// Which chat is being opened, kept in localStorage until it has been on screen
// for a moment. One whose content takes the webview's renderer down leaves its
// mark behind, so launch doesn't open it again: Loach opens the newest chat by
// itself, and died the same way on every start, with no way in.

const KEY = "loach:opening-chat";

/** How long a chat has to be on screen to count as open. The renderer dies
 *  laying it out, right after it mounts. */
export const OPENED_AFTER_MS = 1000;

export function markChatOpening(id: string): void {
  try {
    localStorage.setItem(KEY, id);
  } catch {
    /* storage unavailable: launch opens the newest chat as before */
  }
}

export function clearChatOpening(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* as above */
  }
}

/** The chat Loach was opening when it last went down, if any. Asking clears
 *  it: opened by hand after that, it gets another try. */
export function takeChatLeftOpening(): string | null {
  try {
    const id = localStorage.getItem(KEY);
    localStorage.removeItem(KEY);
    return id;
  } catch {
    return null;
  }
}
