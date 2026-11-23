/**
 * Bounded drain of work already handed to a consumer (docs/tasks/m6.md M6.2).
 *
 * On SIGTERM a consumer must stop taking NEW deliveries and let the ones in
 * its hands finish: a handler cancelled mid-transaction loses the ack, the
 * message is redelivered and the work is repeated. The wait is bounded
 * because a handler stuck on a dead dependency must not hold the pod past its
 * termination grace period.
 */
export const DEFAULT_DRAIN_MS = 5_000;

export class InFlight {
  private readonly tasks = new Set<Promise<void>>();

  /** Number of handlers still running. */
  get size(): number {
    return this.tasks.size;
  }

  /** Tracks a handler from delivery to settlement; never rejects. */
  add(task: Promise<unknown>): void {
    const tracked = task
      .catch(() => undefined)
      .then(() => undefined);
    this.tasks.add(tracked);
    void tracked.then(
      () => this.tasks.delete(tracked),
      () => this.tasks.delete(tracked),
    );
  }

  /** Waits for every tracked handler, at most `timeoutMs`. */
  async drain(timeoutMs: number = DEFAULT_DRAIN_MS): Promise<void> {
    if (this.tasks.size === 0) {
      return;
    }
    await Promise.race([
      Promise.allSettled(this.tasks).then(() => undefined),
      new Promise<void>((resolve) => {
        setTimeout(resolve, timeoutMs).unref?.();
      }),
    ]);
  }
}
