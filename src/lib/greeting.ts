/** The new-chat greeting for someone whose name is set, by the hour (0–23). */
export function timeGreeting(hour: number): string {
  if (hour >= 5 && hour < 12) return "Good morning";
  if (hour >= 12 && hour < 18) return "Good afternoon";
  return "Good evening";
}

let greetedChat: string | null = null;

/** Whether this new chat greets the user by name: only the first one shown
 *  since the app started does, and it keeps doing so when come back to. */
export function greetsByName(chatId: string): boolean {
  greetedChat ??= chatId;
  return greetedChat === chatId;
}
