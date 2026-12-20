// The engine session's timers on Herdr's `cx.timer` (docs/PLATFORM-PROPOSAL.md item H-03). The mod runtime has no
// setTimeout: calling it throws "use cx.timer.after". So the session, which defaults to setTimeout, must be given
// `SessionOptions.timers` (client/session.ts).

/** A scheduled callback, as `cx.timer.after` hands it back. */
export interface HerdrTimerHandle {
  cancel(): void;
}

/** What `cx.timer` is to the session: one callback after `ms`. (`Timer.after` also passes a `cx`; the session's
 * callbacks take none, and a handler with fewer parameters is accepted.) */
export interface HerdrTimer {
  after(ms: number, handler: () => void): HerdrTimerHandle;
}

/** The session's `Timers` (client/session.ts), spelled out as SessionSocket is in herdr-socket.ts. */
export interface SessionTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export function herdrTimers(timer: HerdrTimer): SessionTimers {
  return {
    set: (fn, ms) => timer.after(ms, fn),
    clear: (handle) => (handle as HerdrTimerHandle | null)?.cancel(),
  };
}
