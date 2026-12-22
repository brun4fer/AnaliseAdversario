/** Run independent operations with a small bound to avoid flooding the database. */
export async function mapInBatches<T, R>(items: readonly T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (!Number.isInteger(size) || size < 1) throw new Error("Invalid batch size.");
  const results: R[] = [];
  for (let offset = 0; offset < items.length; offset += size) results.push(...await Promise.all(items.slice(offset, offset + size).map(fn)));
  return results;
}

type ShortcutIdentity = { actionType: string; targetType: string; targetId: string | null };
const shortcutKey = (shortcut: ShortcutIdentity) => JSON.stringify([shortcut.actionType, shortcut.targetType, shortcut.targetId]);
/** Keep existing shortcuts, including user-customized keys. */
export function missingDefaultShortcuts<T extends ShortcutIdentity>(defaults: readonly T[], existing: readonly ShortcutIdentity[]): T[] {
  const keys = new Set(existing.map(shortcutKey));
  return defaults.filter((shortcut) => !keys.has(shortcutKey(shortcut)));
}

/** Coalesce concurrent initialization requests; failures can be retried. */
export function runSingleFlight(pending: Map<string, Promise<void>>, key: string, work: () => Promise<void>): Promise<void> {
  const running = pending.get(key);
  if (running) return running;
  const promise = Promise.resolve().then(work).finally(() => { if (pending.get(key) === promise) pending.delete(key); });
  pending.set(key, promise);
  return promise;
}
