// The engine session's socket on Herdr's `websocket` module (docs/PLATFORM-PROPOSAL.md item H-03). The session
// (`client/session.ts`) takes it through `SessionOptions.socket`: it keeps its own reconnect, outbox and replay, and
// nothing here repeats them.
//
// Herdr's `websocket` is not the browser API (herdr-app 0.1.21, herdr-shell/src/engine/quickjs/standard/
// websocket.rs):
//   - `WebSocket.connect(url)` answers a Promise, or throws at once when the host is not granted. There is no
//     constructor, no readyState and no events.
//   - `socket.read()` waits for the next message. One read at a time; a second throws.
//   - `socket.write(data)` answers a Promise. Read, write and close share a queue of 8 commands; a ninth is refused.
//   - With no read pending, at most 8 messages are kept; a ninth closes the socket without a word to the script,
//     which hears of it from its next read.
//   - `socket.close()` takes no code and no reason.
// So one read is always pending (the next is requested before each message is handed over) and one write is in
// flight; the rest waits here. A link that is dropped, refused, fails or overflows ends exactly once with one
// onclose: the session reconnects and resends what was not acknowledged, in order and with the original ids.
import type { HerdrText } from "./herdr-text.ts";

/**
 * The part of the WebSocket API the session uses: `SocketLike` in the engine's client/session.ts. It is spelled out
 * here, and this file imports nothing from the engine, because the mod's type-check (src/canvas-mod/tsconfig.json)
 * has no browser or Node globals and so cannot load the engine's session sources: they name `WebSocket`, `setTimeout`
 * and `TextEncoder`. The session is given what this returns where it is built, under the type it declares
 * (test/herdr-session.test.ts, which needs the engine package that has the session).
 */
export interface SessionSocket {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** `socket` as the module hands it out. */
export interface HerdrSocket {
  read(): Promise<string | Uint8Array>;
  write(data: string | Uint8Array): Promise<void>;
  close(): Promise<void>;
}

/** The module's `WebSocket` object: capability-gated client sockets, not the browser constructor. */
export interface HerdrWebSocket {
  connect(url: string): Promise<HerdrSocket>;
}

export interface HerdrSocketOptions {
  /** A binary frame as text: `herdrText(Buffer).decode` (herdr-text.ts). Text frames, which the engine sends, pass as they are. */
  readonly decode: HerdrText["decode"];
  /**
   * Messages allowed to wait for their write. A send past it is not taken: the backlog is written, then the link
   * ends and the session resends everything not acknowledged. 1024 by default, so an ordinary replay (the outbox
   * holds 5000 ops) never pays for that reconnect, and a caller that floods does not grow the heap.
   */
  readonly backlog?: number;
  /** Worth a log line that changes nothing: why a link ended, what a callback threw. */
  readonly log?: (message: string) => void;
}

interface ResolvedOptions {
  readonly decode: HerdrText["decode"];
  readonly backlog: number;
  readonly log: (message: string) => void;
}

interface CloseEvent {
  readonly code: number;
  readonly reason: string;
}

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;
/** The link ended under the session: dropped, refused or failed. */
const DROPPED = 1006;
/** The write backlog overflowed: try again, which is what the session does. */
const BACKLOG_FULL = 1013;
const DEFAULT_BACKLOG = 1024;

const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const silent = (): void => {};

/** Closes a host socket, once, whatever its promise does: a close that fails or never settles hangs nothing. */
function closeSocket(sock: HerdrSocket, log: (message: string) => void): void {
  try {
    sock.close().catch((e: unknown) => log(`close failed: ${text(e)}`));
  } catch (e) {
    log(`close failed: ${text(e)}`);
  }
}

/**
 * `socket` for SessionOptions, on Herdr's `websocket` module.
 *
 * The factory lets a `WebSocket.connect` that throws go on to the session: it catches it and retries, whereas an
 * onclose fired here would be lost, because the session attaches its handlers only once the factory has returned.
 */
export function herdrSocket(webSocket: HerdrWebSocket, opts: HerdrSocketOptions): (url: string) => SessionSocket {
  const resolved: ResolvedOptions = {
    decode: opts.decode,
    backlog: Math.max(1, Math.floor(opts.backlog ?? DEFAULT_BACKLOG)),
    log: opts.log ?? silent,
  };
  return (url) => {
    const link = new Link(webSocket, resolved);
    link.connect(url);
    return link;
  };
}

class Link implements SessionSocket {
  readyState = CONNECTING;
  onopen: SessionSocket["onopen"] = null;
  onmessage: SessionSocket["onmessage"] = null;
  onclose: SessionSocket["onclose"] = null;
  onerror: SessionSocket["onerror"] = null;

  private readonly webSocket: HerdrWebSocket;
  private readonly opts: ResolvedOptions;
  /** The host socket, from the moment it connects until the link ends. */
  private sock: HerdrSocket | null = null;
  /** onclose was called. Nothing else will be, and nothing more is taken. */
  private ended = false;
  /** The session asked for the close: its code and reason are what onclose reports. */
  private requested: CloseEvent | null = null;
  private closeSent = false;
  /** A send past the backlog: nothing more is taken, and the link ends once the backlog is written. */
  private saturated = false;
  private writing = false;
  /** Waiting for their write, in order. What is in flight has left it. */
  private readonly backlog: string[] = [];

  constructor(webSocket: HerdrWebSocket, opts: ResolvedOptions) {
    this.webSocket = webSocket;
    this.opts = opts;
  }

  /** The session's factory call. A connect the host refuses throws from here, for the session to catch. */
  connect(url: string): void {
    this.readLoop(this.webSocket.connect(url)).catch((e: unknown) => this.opts.log(`read loop failed: ${text(e)}`));
  }

  send(data: string): void {
    if (this.ended || this.requested || this.saturated) return;
    if (this.backlog.length >= this.opts.backlog) {
      this.saturated = true;
      this.opts.log(`send backlog is full (${this.opts.backlog}): the link ends once it is written`);
      return;
    }
    this.backlog.push(data);
    if (this.sock) void this.writeBacklog();
  }

  /** Reports the close at once: the session decides with it, and the host socket is closed behind it. */
  close(code?: number, reason?: string): void {
    if (this.ended || this.requested) return;
    this.requested = { code: code ?? 1000, reason: reason ?? "closed" };
    this.finish(this.requested, true);
  }

  private async readLoop(connecting: Promise<HerdrSocket>): Promise<void> {
    let sock: HerdrSocket;
    try {
      sock = await connecting;
    } catch (e) {
      this.finish({ code: DROPPED, reason: `connection failed: ${text(e)}` }, false, e);
      return;
    }
    if (this.ended) {
      closeSocket(sock, this.opts.log); // closed while connecting: the late socket is not left to the host
      return;
    }
    this.sock = sock;
    this.readyState = OPEN;
    this.invoke(() => this.onopen?.(undefined));
    if (this.ended) return;
    void this.writeBacklog();
    let pending = this.arm(sock);
    while (pending) {
      let raw: string | Uint8Array;
      try {
        raw = await pending;
      } catch (e) {
        // The host lost the link (peer closed, read failed, or the incoming queue overflowed and closed it).
        this.finish({ code: DROPPED, reason: text(e) }, false, e);
        return;
      }
      if (this.ended) return; // a frame that landed after the close is not the session's
      pending = this.arm(sock); // pending before the frame is handled, so a slow handler stacks nothing up
      if (pending) this.handOver(raw);
    }
  }

  /** Asks for the next message. A read the host refuses to take ends the link; the socket is still open then. */
  private arm(sock: HerdrSocket): Promise<string | Uint8Array> | null {
    try {
      return sock.read();
    } catch (e) {
      this.finish({ code: DROPPED, reason: `read refused: ${text(e)}` }, true, e);
      return null;
    }
  }

  private handOver(raw: string | Uint8Array): void {
    let data: string;
    try {
      data = typeof raw === "string" ? raw : this.opts.decode(raw);
    } catch (e) {
      // Dropped: the session sees the gap in the next revision and subscribes again.
      this.report(e);
      return;
    }
    this.invoke(() => this.onmessage?.({ data }));
  }

  /** One write at a time: a burst never fills Herdr's command queue, and the order is the backlog's. */
  private async writeBacklog(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    const sock = this.sock;
    try {
      while (this.sock === sock && sock && !this.ended && !this.requested && this.backlog.length > 0) {
        const data = this.backlog.shift() as string;
        try {
          await sock.write(data);
        } catch (e) {
          this.finish({ code: DROPPED, reason: `write failed: ${text(e)}` }, false, e);
          return;
        }
      }
    } finally {
      this.writing = false;
    }
    if (this.saturated) {
      this.finish(
        { code: BACKLOG_FULL, reason: `send backlog full: more than ${this.opts.backlog} were waiting` },
        true,
      );
    }
  }

  /**
   * Ends the link: one onclose, carrying `event` (the session's own reason when it asked, else why the link ended).
   * `closeHost` when the host socket may still be open; after a failure it has closed itself, and asking again
   * would only be refused.
   */
  private finish(event: CloseEvent, closeHost: boolean, error?: unknown): void {
    if (this.ended) return;
    if (error !== undefined) this.report(error);
    this.ended = true;
    this.readyState = CLOSED;
    this.backlog.length = 0;
    const sock = this.sock;
    this.sock = null;
    if (sock && closeHost && !this.closeSent) {
      this.closeSent = true;
      closeSocket(sock, this.opts.log);
    }
    this.invoke(() => this.onclose?.(event));
  }

  /** An error event, as a browser socket fires one. The session takes no notice; the log does. */
  private report(error: unknown): void {
    this.opts.log(text(error));
    this.invoke(() => this.onerror?.(error));
  }

  /** Runs one of the session's callbacks. One that throws is logged, not let into the loops above. */
  private invoke(callback: () => void): void {
    try {
      callback();
    } catch (e) {
      this.opts.log(`a session callback threw: ${text(e)}`);
    }
  }
}
