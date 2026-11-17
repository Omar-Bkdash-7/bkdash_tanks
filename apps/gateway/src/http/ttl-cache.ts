/**
 * The item list's short cache (M2.11: "a short cache for the item list").
 *
 * Deliberately in-process and tiny: the catalogue is read on almost every
 * screen and changes rarely, so a few seconds of staleness remove a burst of
 * identical RPCs without inventing a distributed cache for a list. Every
 * write route clears it, so the same process never serves its own stale row.
 */
export class TtlCache<T> {
  private readonly entries = new Map<string, { expiresAt: number; value: T }>();

  constructor(private readonly ttlMs: number) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T): void {
    this.entries.set(key, { expiresAt: Date.now() + this.ttlMs, value });
  }

  clear(): void {
    this.entries.clear();
  }
}
