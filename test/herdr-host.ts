// Herdr's `websocket` host module as a model for the transport tests: the actor loop, the limits and the error
// texts of herdr-app 0.1.21 (herdr-shell/src/engine/quickjs/standard/websocket.rs, run_actor), in front of a peer
// the test scripts or a real engine. It drives the adapter the way the runtime would. It is a model, and says
// nothing about QuickJS itself: that is what `herdr-app check` and the live app are for.
import type { HerdrSocket, HerdrWebSocket } from "../src/canvas-mod/transport/herdr-socket.ts";

const COMMAND_QUEUE_LIMIT = 8;
const INCOMING_QUEUE_LIMIT = 8;
const MESSAGE_LIMIT = 8 * 1024 * 1024;
/**
 * With no read pending, the actor waits this long for a command and then as long for a message: one message moves
 * per pass. So while the script is busy with a frame, the ones after it queue up at that pace, and the ninth closes
 * the socket.
 */
const READ_SLICE_MS = 50;

/** A text or binary frame. */
export type Frame = string | Uint8Array;
/** What the peer sends into the socket: a frame, or the read failing from there on. */
export type FromPeer = Frame | { readonly error: string };
type Outcome = { readonly ok: true; readonly value?: Frame } | { readonly ok: false; readonly error: string };
type Settle = (outcome: Outcome) => void;
type Command =
  | { readonly kind: "read"; readonly settle: Settle }
  | { readonly kind: "write"; readonly data: Frame; readonly settle: Settle }
  | { readonly kind: "close"; readonly settle: Settle };
type Reply = { due: number; timer: ReturnType<typeof setTimeout>; settle: () => void };

/** The far end of the socket: what the actor's send and close reach. */
export interface Peer {
  send(frame: Frame): void;
  close(): void;
}

export interface HostStats {
  connects: number;
  /** Times the script called read(). */
  readCalls: number;
  /** Read commands the actor took. */
  reads: number;
  /** Messages the actor took off the socket: to a pending read, or into the queue of 8. */
  messages: number;
  /** Frames the actor sent. */
  writes: number;
  /** A ninth command. */
  refused: number;
  /** A ninth message: the actor closed the socket. */
  overflows: number;
  /** Times the script asked the host to close a socket. */
  closes: number;
  /** The most commands waiting at once (the limit is 8). */
  maxCommands: number;
  /** The most messages kept at once for a script that was not reading (the limit is 8). */
  maxIncoming: number;
  /** Every frame written to the peer, in order. */
  readonly sent: Frame[];
}

export interface HerdrHost {
  /** What `import { WebSocket } from "websocket"` gives a mod. */
  readonly WebSocket: HerdrWebSocket;
  readonly stats: HostStats;
  /** The peer sends a frame. */
  send(frame: Frame): void;
  /** The link dies where it stands, with no close handshake: the engine was killed, the machine slept. */
  drop(reason?: string): void;
  /**
   * For `ms` from now the script gets no read replies, whatever the actor has already settled: it is busy, as with
   * a large snapshot to apply.
   */
  stall(ms: number): void;
  /** From now on each ack reaches the script `ms` late. */
  holdAcks(ms: number): void;
  /** Whether the last socket connected is still open. */
  connected(): boolean;
}

const newStats = (): HostStats => ({
  connects: 0,
  readCalls: 0,
  reads: 0,
  messages: 0,
  writes: 0,
  refused: 0,
  overflows: 0,
  closes: 0,
  maxCommands: 0,
  maxIncoming: 0,
  sent: [],
});

const isFrame = (item: FromPeer): item is Frame => typeof item === "string" || item instanceof Uint8Array;

const isAck = (frame: string): boolean => {
  try {
    return (JSON.parse(frame) as { type?: string }).type === "ack";
  } catch {
    return false;
  }
};

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Settles the script's promise for one reply: read() with the frame, write() and close() with nothing. */
function settlePromise(outcome: Outcome, resolve: (value: never) => void, reject: (error: Error) => void): void {
  if (outcome.ok) (resolve as (value: Frame) => void)(outcome.value ?? "");
  else reject(new Error(outcome.error));
}

/**
 * Replies reach the script through a foreground poll, so they can arrive late: the poll is behind, or the script is
 * busy with the last frame and does not run what the poll settled. A test holds them back with HerdrHost.stall and
 * HerdrHost.holdAcks; the actor goes on meanwhile, as its own thread does.
 */
class Replies {
  private busyUntil = 0;
  private acksHeldMs = 0;
  private readonly inbox: Reply[] = [];

  /** Nothing already settled, nor anything the actor settles in the next `ms`, reaches the script before then. */
  stall(ms: number): void {
    this.busyUntil = Math.max(this.busyUntil, performance.now() + ms);
    for (const reply of this.inbox) this.hold(reply, this.busyUntil);
  }

  holdAcks(ms: number): void {
    this.acksHeldMs = ms;
  }

  deliver(outcome: Outcome, settle: () => void): void {
    const ack = outcome.ok && typeof outcome.value === "string" && isAck(outcome.value);
    const due = performance.now() + (ack ? this.acksHeldMs : 0);
    const reply: Reply = { due: Math.max(due, this.busyUntil), timer: setTimeout(() => {}, 0), settle };
    this.inbox.push(reply);
    reply.timer = setTimeout(() => this.take(reply), Math.max(0, reply.due - performance.now()));
  }

  /** A reply whose time came is taken, unless the script has become busy since it was posted. */
  private take(reply: Reply): void {
    const i = this.inbox.indexOf(reply);
    if (i < 0) return; // taken already
    if (reply.due < this.busyUntil) {
      this.hold(reply, this.busyUntil);
      return;
    }
    this.inbox.splice(i, 1);
    reply.settle();
  }

  /** Posts the reply again for `due`, when that is later than it was due. */
  private hold(reply: Reply, due: number): void {
    if (reply.due >= due) return;
    reply.due = due;
    clearTimeout(reply.timer);
    reply.timer = setTimeout(() => this.take(reply), Math.max(0, due - performance.now()));
  }
}

/** A socket that is still in its handshake: nothing can be written to it. */
const UNCONNECTED: Peer = {
  send() {
    throw new Error("WebSocket connection is closed");
  },
  close() {},
};

/** One socket as the module hands it out, with its actor. */
class SimSocket implements HerdrSocket {
  // run_actor's state.
  private alive = true;
  private readonly reads: Settle[] = [];
  private readonly incoming: Frame[] = [];
  private readonly commands: Command[] = [];
  private readonly wire: FromPeer[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private waiting: "command" | "frame" | null = null;
  private woke = false;
  private readOutstanding = false;
  private peer: Peer = UNCONNECTED;
  private readonly stats: HostStats;
  private readonly replies: Replies;

  constructor(stats: HostStats, replies: Replies) {
    this.stats = stats;
    this.replies = replies;
    this.head(); // Socket::new starts the actor thread, which loops until the socket is gone
  }

  attach(peer: Peer): void {
    this.peer = peer;
  }

  live(): boolean {
    return this.alive;
  }

  /** A connect that did not finish: the actor Socket::new started exits with the socket. */
  discard(): void {
    this.die();
  }

  /** The peer's next frame, or the end of its link. False once the socket is gone. */
  push(item: FromPeer): boolean {
    if (!this.alive) return false;
    this.wire.push(item);
    if (this.waiting === "frame") this.wake();
    return true;
  }

  read(): Promise<Frame> {
    if (this.readOutstanding) return Promise.reject(new TypeError("WebSocket.read() already has an outstanding read"));
    this.readOutstanding = true;
    this.stats.readCalls++;
    return new Promise<Frame>((resolve, reject) => {
      this.enqueue({
        kind: "read",
        settle: (outcome) => {
          this.readOutstanding = false; // PendingRead::settle
          this.replies.deliver(outcome, () => settlePromise(outcome, resolve, reject));
        },
      });
    });
  }

  write(data: Frame): Promise<void> {
    if (typeof data === "string" && data.length > MESSAGE_LIMIT)
      throw new RangeError(`WebSocket write exceeded the ${MESSAGE_LIMIT} byte limit`);
    return new Promise<void>((resolve, reject) =>
      this.enqueue({
        kind: "write",
        data,
        settle: (outcome) => this.replies.deliver(outcome, () => settlePromise(outcome, resolve, reject)),
      }),
    );
  }

  close(): Promise<void> {
    return new Promise<void>((resolve, reject) =>
      this.enqueue({
        kind: "close",
        settle: (outcome) => this.replies.deliver(outcome, () => settlePromise(outcome, resolve, reject)),
      }),
    );
  }

  /** enqueue(): a full or gone queue refuses the command, and its reply is settled like any other. */
  private enqueue(command: Command): void {
    let error = "";
    if (!this.alive) error = "WebSocket connection is closed";
    else if (this.commands.length >= COMMAND_QUEUE_LIMIT) {
      this.stats.refused++;
      error = "WebSocket command queue is full; wait for an outstanding operation";
    }
    if (error) {
      command.settle({ ok: false, error });
      return;
    }
    this.commands.push(command);
    this.stats.maxCommands = Math.max(this.stats.maxCommands, this.commands.length);
    if (this.waiting === "command") this.wake();
  }

  /** The actor thread notices on its own time, never inside the script's call. */
  private wake(): void {
    if (this.woke) return;
    this.woke = true;
    setImmediate(() => {
      this.woke = false;
      if (this.alive) this.head();
    });
  }

  private wait(what: "command" | "frame", onTimeout: () => void): void {
    this.waiting = what;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.waiting = null;
      if (this.alive) onTimeout();
    }, READ_SLICE_MS);
  }

  /** The top of run_actor's loop: with no read pending, wait for a command (recv_timeout). */
  private head = (): void => {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.waiting = null;
    if (!this.alive) return;
    if (this.reads.length === 0) {
      if (this.commands.length === 0) {
        this.wait("command", this.afterWait);
        return;
      }
      const first = this.commands.shift();
      if (first && !this.handle(first)) return;
    }
    this.afterWait();
  };

  /** The rest of one pass: drain the commands, then read one message. */
  private afterWait = (): void => {
    for (let c = this.commands.shift(); c && this.alive; c = this.commands.shift()) if (!this.handle(c)) return;
    if (!this.alive) return;
    const item = this.wire.shift();
    if (item === undefined) {
      this.wait("frame", this.head);
      return;
    }
    if (!isFrame(item)) {
      this.failReads(item.error);
      this.die();
      return;
    }
    this.stats.messages++;
    if (this.message(item)) this.head();
  };

  /** handle_command(): false when the actor exits. */
  private handle(command: Command): boolean {
    if (command.kind === "read") {
      this.stats.reads++;
      const first = this.incoming.shift();
      if (first !== undefined) command.settle({ ok: true, value: first });
      else this.reads.push(command.settle);
      return true;
    }
    if (command.kind === "write") {
      try {
        this.peer.send(command.data);
      } catch (e) {
        command.settle({ ok: false, error: `WebSocket write failed: ${message(e)}` });
        this.failReads("WebSocket connection is closed");
        return this.die();
      }
      this.stats.writes++;
      this.stats.sent.push(command.data);
      command.settle({ ok: true });
      return true;
    }
    this.stats.closes++;
    try {
      this.peer.close();
      command.settle({ ok: true });
    } catch (e) {
      command.settle({ ok: false, error: `WebSocket close failed: ${message(e)}` });
    }
    this.failReads("WebSocket closed by this endpoint");
    return this.die();
  }

  /** A message the actor read: to the pending read, or kept, or one too many. */
  private message(frame: Frame): boolean {
    const reply = this.reads.shift();
    if (reply) {
      reply({ ok: true, value: frame });
      return true;
    }
    if (this.incoming.length < INCOMING_QUEUE_LIMIT) {
      this.incoming.push(frame);
      this.stats.maxIncoming = Math.max(this.stats.maxIncoming, this.incoming.length);
      return true;
    }
    // "let _ = socket.close(None); return;" Nothing is told to the script.
    this.stats.overflows++;
    this.peer.close();
    this.die();
    return false;
  }

  private failReads(error: string): void {
    for (const reply of this.reads.splice(0)) reply({ ok: false, error });
  }

  /** The actor exits: its receiver is dropped, and with it every command still queued. */
  private die(): false {
    this.alive = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.waiting = null;
    for (const c of this.commands.splice(0))
      c.settle({ ok: false, error: "actor stopped before completing the operation" });
    return false;
  }
}

type PeerFor = (url: string, push: (item: FromPeer) => void) => Promise<Peer>;

/** The host over the peer `peerFor` connects to for each socket. */
export function herdrHost(peerFor: PeerFor): HerdrHost {
  const stats = newStats();
  const replies = new Replies();
  let latest: SimSocket | null = null;
  let latestPeer: Peer | null = null;
  return {
    stats,
    WebSocket: {
      connect: (url) =>
        new Promise<HerdrSocket>((resolve, reject) => {
          stats.connects++;
          const socket = new SimSocket(stats, replies);
          peerFor(url, (item) => socket.push(item)).then(
            (peer) => {
              socket.attach(peer);
              latest = socket;
              latestPeer = peer;
              resolve(socket);
            },
            (e: unknown) => {
              socket.discard();
              reject(e instanceof Error ? e : new Error(String(e)));
            },
          );
        }),
    },
    send: (frame) => {
      latest?.push(frame);
    },
    drop: (reason = "WebSocket read failed: connection reset by peer") => {
      latestPeer?.close();
      latest?.push({ error: reason });
    },
    stall: (ms) => replies.stall(ms),
    holdAcks: (ms) => replies.holdAcks(ms),
    connected: () => latest?.live() === true,
  };
}

/** The host over a peer the test scripts: nothing is answered unless the test sends a frame. */
export const scriptedHost = (): HerdrHost => herdrHost(async () => ({ send() {}, close() {} }));
