/**
 * Concurrency cap for subagent processes launched by this pi process.
 *
 * Each subagent is a separate pi process in its own pane, and each sends model
 * requests in parallel. Past the inference server's parallel capacity, more
 * processes only add memory and queue at the server. So spawns and resumes
 * take a slot; when all slots are taken, they wait in a FIFO queue and start
 * as soon as a running subagent finishes.
 *
 * The cap is per pi process: a worker that spawns its own children has its
 * own slots. Set PI_SUBAGENT_MAX_CONCURRENT to change it (default 10).
 */

export const DEFAULT_MAX_CONCURRENT_SUBAGENTS = 10;

/** Parse PI_SUBAGENT_MAX_CONCURRENT. Anything but a positive integer means the default. */
export function resolveMaxConcurrentSubagents(raw: string | undefined = process.env.PI_SUBAGENT_MAX_CONCURRENT): number {
  const value = raw?.trim();
  if (value && /^\d+$/.test(value)) {
    const n = Number.parseInt(value, 10);
    if (n >= 1) return n;
  }
  return DEFAULT_MAX_CONCURRENT_SUBAGENTS;
}

/** Give a slot back. Safe to call more than once: only the first call counts. */
export type ReleaseSlot = () => void;

export interface QueuedLaunch {
  /** Display name the launch will use (already reserved). */
  name: string;
  agent?: string;
  kind: "spawn" | "resume";
  queuedAt: number;
  /**
   * Called when a slot is free. Must call `release` exactly when the
   * subagent is finished — or right away if the launch fails.
   */
  start: (release: ReleaseSlot) => Promise<void> | void;
}

export class LaunchScheduler {
  private active = 0;
  private readonly waiting: QueuedLaunch[] = [];
  private readonly maxConcurrent: () => number;
  private readonly onChange: () => void;

  constructor(
    maxConcurrent: () => number = () => resolveMaxConcurrentSubagents(),
    onChange: () => void = () => {},
  ) {
    this.maxConcurrent = maxConcurrent;
    this.onChange = onChange;
  }

  /** Slots currently held (launching or running). */
  get activeCount(): number {
    return this.active;
  }

  get queuedCount(): number {
    return this.waiting.length;
  }

  get max(): number {
    return this.maxConcurrent();
  }

  queued(): readonly QueuedLaunch[] {
    return this.waiting;
  }

  /** 1-based position of a queued launch by name, or 0 when it is not queued. */
  positionOf(name: string): number {
    return this.waiting.findIndex((job) => job.name === name) + 1;
  }

  /**
   * Take a slot now if one is free and nobody is waiting (FIFO: a new launch
   * never jumps the queue). Returns its release function, or null.
   */
  tryAcquire(): ReleaseSlot | null {
    if (this.waiting.length > 0 || this.active >= this.maxConcurrent()) return null;
    return this.take();
  }

  /** Queue a launch; returns its 1-based position. */
  enqueue(job: QueuedLaunch): number {
    this.waiting.push(job);
    this.onChange();
    return this.waiting.length;
  }

  /** Drop every queued launch (e.g. the session is shutting down) and return them. */
  cancelAll(): QueuedLaunch[] {
    const dropped = this.waiting.splice(0);
    if (dropped.length) this.onChange();
    return dropped;
  }

  private take(): ReleaseSlot {
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.onChange();
      this.drain();
    };
  }

  private drain(): void {
    while (this.waiting.length > 0 && this.active < this.maxConcurrent()) {
      const job = this.waiting.shift()!;
      const release = this.take();
      this.onChange();
      // Start outside the caller's stack; a throwing job must not keep its slot.
      Promise.resolve()
        .then(() => job.start(release))
        .catch(() => release());
    }
  }
}
