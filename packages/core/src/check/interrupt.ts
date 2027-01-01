import { AbortedError } from "../errors.js";

/** The signals that stop a check early, with the exit code a shell expects for each. */
const INTERRUPT_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;
export type InterruptSignal = keyof typeof INTERRUPT_EXIT_CODES;

/**
 * Signals this soon after the first are the same key press: `npx` passes Ctrl+C on to the
 * program it started, which also gets it from the terminal.
 */
const SAME_INTERRUPT_MS = 1_000;

/** The parts of `process` that are needed. Injectable for tests. */
export interface InterruptTarget {
  on(signal: InterruptSignal, listener: () => void): unknown;
  removeListener(signal: InterruptSignal, listener: () => void): unknown;
  exit(code: number): unknown;
}

export interface Interrupts {
  /** Aborted by the first SIGINT or SIGTERM. Give it to `runCheck`. */
  signal: AbortSignal;
  /** 130 or 143 after an interrupt, for the exit once the cleanup is done. */
  exitCode(): number | undefined;
  /** Stops listening. */
  release(): void;
}

/**
 * Turns Ctrl+C and a cancelled workflow run into an `AbortSignal`, so that a check can remove
 * its container and volume before the process ends. Pressing Ctrl+C again exits at once.
 */
export function catchInterrupts(
  onInterrupt: (signal: InterruptSignal) => void = () => {},
  target: InterruptTarget = process,
  now: () => number = Date.now,
): Interrupts {
  const controller = new AbortController();
  let first: { name: InterruptSignal; code: number; at: number } | undefined;
  const handlers = (Object.keys(INTERRUPT_EXIT_CODES) as InterruptSignal[]).map((name) => {
    const code = INTERRUPT_EXIT_CODES[name];
    const handler = () => {
      if (!first) {
        first = { name, code, at: now() };
        onInterrupt(name);
        controller.abort(new AbortedError());
      } else if (
        now() - first.at >= SAME_INTERRUPT_MS &&
        // GitHub's runner sends SIGTERM 7.5 s after its SIGINT, and the cleanup may still run:
        // https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-cancellation
        !(name === "SIGTERM" && first.name === "SIGINT")
      ) {
        target.exit(code);
      }
    };
    target.on(name, handler);
    return { name, handler };
  });
  return {
    signal: controller.signal,
    exitCode: () => first?.code,
    release: () => {
      for (const { name, handler } of handlers) {
        target.removeListener(name, handler);
      }
    },
  };
}

/**
 * Waits for `work`, but no longer than until `signal` aborts; then it throws `AbortedError`.
 * For steps that leave nothing behind, such as a download: what they started is abandoned.
 */
export async function orAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return work;
  }
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new AbortedError());
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([aborted, work]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
