import { Injectable, type BeforeApplicationShutdown } from '@nestjs/common';

/**
 * Process-wide draining flag (docs/tasks/m6.md M6.2).
 *
 * Kubernetes removes a terminating pod from the Service endpoints when it
 * sends SIGTERM, but a probe that still reaches it must not report ready: the
 * pod is closing its broker channels and its database pool. The flag flips on
 * SIGTERM (before Nest's own close) and again from Nest's
 * `beforeApplicationShutdown`, and `/health/ready` answers 503 while it is
 * set.
 *
 * Module-level rather than per-app: a signal is process-wide, and a test that
 * boots several app instances must not register a listener per instance.
 *
 * The Nest close hook is kept per instance for the same reason in reverse: a
 * process can boot several apps (the e2e suite does), and closing one must
 * not make the next instance report "draining". Production boots one app per
 * process, where the two flags are equivalent.
 */
let stopping = false;
let hooked = false;

/** Marks the process as draining (SIGTERM, or the Nest shutdown hook). */
export function markShuttingDown(): void {
  stopping = true;
}

/** True once the process has started draining. */
export function isShuttingDown(): boolean {
  return stopping;
}

/** Test seam: forget a previous shutdown in the same process. */
export function resetShutdownState(): void {
  stopping = false;
}

/**
 * Injectable view of the flag. Constructing it installs the SIGTERM listener
 * once per process; Nest still owns the actual close.
 */
@Injectable()
export class ShutdownState implements BeforeApplicationShutdown {
  /** Set by this app instance's own close; see the note above. */
  private closing = false;

  constructor() {
    if (!hooked) {
      hooked = true;
      process.once('SIGTERM', markShuttingDown);
    }
  }

  /** True between SIGTERM and process exit, or while this app is closing. */
  get draining(): boolean {
    return stopping || this.closing;
  }

  beforeApplicationShutdown(): void {
    this.closing = true;
  }
}
