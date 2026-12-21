// The engine's real session (`@abhirup-dev/excalidraw-engine/session`, client/session.ts) and outbox (`/outbox`) on
// the Herdr transport adapters, through the model of Herdr's websocket module, against a disposable engine: the
// mod's link to protocol v2, end to end. This file also holds the adapters to the session's own types: `socket` and
// `timers` in mod() are what SessionOptions declares.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Outbox } from "../../excalidraw-engine/client/outbox.ts";
import type { CanonicalElement } from "../../excalidraw-engine/src/protocol/index.ts";
import {
  type Ack,
  type BoardState,
  type Delta,
  type Nack,
  Session,
  type SessionOptions,
  type SessionStatus,
} from "../../excalidraw-engine/client/session.ts";
import { herdrSocket } from "../src/canvas-mod/transport/herdr-socket.ts";
import { type HerdrTimer, herdrTimers } from "../src/canvas-mod/transport/herdr-timers.ts";
import { type DisposableEngine, engineHost, startDisposableEngine, startUnder } from "./herdr-engine.ts";
import type { HerdrHost } from "../test/herdr-host.ts";
import { text } from "../test/herdr-runtime.ts";

/** `cx.timer` on real timers, as a mod gets it from its view. */
const timer: HerdrTimer = {
  after: (ms, handler) => {
    const t = setTimeout(handler, ms);
    return { cancel: () => clearTimeout(t) };
  },
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Polls `read` until it answers something; fails the test with `what` when it does not within `ms`. */
async function until<T>(what: string, read: () => T | undefined | false | null, ms = 8000): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out: ${what}`);
    await sleep(5);
  }
}

/** A complete rectangle, as the engine stores elements. */
const rect = (id: string, x = 0): CanonicalElement => ({
  id,
  type: "rectangle",
  x,
  y: 0,
  width: 20,
  height: 20,
  angle: 0,
  strokeColor: "#1e1e1e",
  backgroundColor: "transparent",
  fillStyle: "solid",
  strokeWidth: 1,
  strokeStyle: "solid",
  roughness: 1,
  opacity: 100,
  groupIds: [],
  frameId: null,
  index: null,
  roundness: null,
  seed: 1,
  version: 1,
  versionNonce: 1,
  isDeleted: false,
  boundElements: null,
  updated: 1,
  link: null,
  locked: false,
});
const create = (id: string, x = 0) => [{ op: "create", element: rect(id, x) }] as const;

interface Seen {
  readonly statuses: SessionStatus[];
  readonly snapshots: BoardState[];
  readonly deltas: Delta[];
  readonly acks: Ack[];
  readonly nacks: Nack[];
}

/** Every session a test started, stopped when the test ends. */
const started: Session[] = [];
const live = (session: Session) => session.status.state === "live";
const at = (session: Session, rev: number) => live(session) && session.status.rev === rev;
const board = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;

/** A port nothing listens on, for an engine that will be restarted on it. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * A session wired as the mod wires it: the adapters go into `socket` and `timers`, which SessionOptions types.
 * `extra.onSnapshot`, when given, runs after the snapshot is counted.
 */
function mod(host: HerdrHost, url: string, name: string, extra: Partial<SessionOptions> = {}) {
  const seen: Seen = { statuses: [], snapshots: [], deltas: [], acks: [], nacks: [] };
  const logs: string[] = [];
  const { onSnapshot, ...rest } = extra;
  const session = new Session({
    create: true,
    url,
    board: name,
    client: { id: crypto.randomUUID(), kind: "herdr", name: "herdr-transport-test", version: "0" },
    caps: ["paints", "server-undo"],
    socket: herdrSocket(host.WebSocket, { decode: text.decode, log: (message) => logs.push(message) }),
    timers: herdrTimers(timer),
    backoff: { initialMs: 20, maxMs: 100, jitter: 0 },
    onSnapshot: (state, info) => {
      seen.snapshots.push(state);
      onSnapshot?.(state, info);
    },
    onDelta: (delta) => seen.deltas.push(delta),
    onAck: (ack) => seen.acks.push(ack),
    onNack: (nack) => seen.nacks.push(nack),
    onStatus: (status) => seen.statuses.push(status),
    ...rest,
  });
  started.push(session);
  return { session, seen, logs };
}

let engine: DisposableEngine | undefined;
beforeAll(async () => {
  engine = await startDisposableEngine();
});
afterAll(async () => {
  await engine?.stop();
});
afterEach(() => {
  for (const session of started.splice(0)) session.stop();
});
const engineUrl = (): string => {
  if (!engine) throw new Error("the disposable engine did not start");
  return engine.url;
};

describe("the engine session on the Herdr transport", () => {
  test("live against the engine: a snapshot, one transaction, and the real ack", async () => {
    const host = engineHost();
    const name = board("live");
    const { session, seen } = mod(host, engineUrl(), name);
    session.start();
    await until("live", () => live(session));
    expect(seen.statuses.map((s) => s.state).slice(0, 3)).toEqual(["connecting", "syncing", "live"]);
    expect(session.status).toMatchObject({ board: name, rev: 0, pending: 0, role: "owner", detail: null });
    expect(session.status.server?.version).toBeString();
    expect(seen.snapshots).toHaveLength(1);
    const id = session.transact(create("a-box"));
    expect(session.status.state).toBe("pending");
    await until("acknowledged", () => at(session, 1));
    expect(seen.acks).toHaveLength(1);
    expect(seen.acks[0]).toMatchObject({ id, rev: 1 });
    expect(seen.acks[0]?.duplicate).not.toBe(true);
    expect(seen.acks[0]?.elements.map((e) => e.id)).toEqual(["a-box"]);
    expect(host.stats.refused).toBe(0);
    expect(host.stats.closes).toBe(0);
  });

  test("30 edits made offline go out in order, one write at a time, and are acknowledged in order", async () => {
    const host = engineHost();
    const { session, seen } = mod(host, engineUrl(), board("offline30"), { outbox: Outbox.memory() });
    const ids = Array.from({ length: 30 }, (_, i) => session.transact(create(`box-${i}`, i)));
    expect(session.status).toMatchObject({ state: "offline", pending: 30 });
    session.start();
    await until("30 acknowledged", () => at(session, 30), 20000);
    expect(seen.acks.map((a) => a.id)).toEqual(ids);
    expect(seen.acks.map((a) => a.rev)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(seen.acks.some((a) => a.duplicate)).toBe(false);
    const sent = host.stats.sent.map((frame) => JSON.parse(String(frame)) as { type: string; id?: string });
    expect(sent.filter((m) => m.type === "tx").map((m) => m.id)).toEqual(ids);
    expect(sent.map((m) => m.type)).toEqual(["hello", "sub", ...Array<string>(30).fill("tx")]); // nothing twice
    expect(host.stats.refused).toBe(0);
    expect(host.stats.maxCommands).toBeLessThanOrEqual(2);
  });

  test("a dropped link: offline at once, edits queue meanwhile, then a reconnect that resumes and resends with the same ids", async () => {
    const host = engineHost();
    const { session, seen } = mod(host, engineUrl(), board("drop"));
    session.start();
    await until("live", () => live(session));
    for (let i = 0; i < 3; i++) session.transact(create(`kept-${i}`));
    await until("three acknowledged", () => at(session, 3));
    await sleep(150); // until what followed the acks is read too, and a read is pending
    host.drop();
    await until("offline", () => session.status.state === "offline");
    expect(session.status.detail).toBe("WebSocket read failed: connection reset by peer");
    expect(session.status.retryInMs).toBeNumber();
    const offline = [1, 2, 3].map((i) => session.transact(create(`resent-${i}`)));
    expect(session.status).toMatchObject({ state: "offline", pending: 3 });
    await until("live with six", () => at(session, 6), 20000);
    expect(seen.snapshots).toHaveLength(1);
    expect(seen.deltas.filter((d) => d.tx === null)).toHaveLength(1); // resumed with a delta, not a second snapshot
    expect(seen.acks.filter((a) => offline.includes(a.id)).map((a) => a.id)).toEqual(offline);
    expect(host.stats.connects).toBe(2);
    expect(session.status.detail).toBeNull();
  });

  test("exactly once: an edit the engine committed but never got acknowledged is resent after a drop, and comes back a duplicate", async () => {
    const url = engineUrl();
    const name = board("once");
    const watcher = mod(engineHost(), url, name); // a second client, told what the engine really has
    watcher.session.start();
    await until("the watcher is live", () => live(watcher.session));
    const host = engineHost();
    const { session, seen } = mod(host, url, name);
    session.start();
    await until("live", () => live(session));
    host.holdAcks(1500); // the engine answers at once; an answer takes 1.5 s to reach the mod
    const ids = [1, 2].map((i) => session.transact(create(`once-${i}`)));
    await until("the engine has committed both", () => watcher.session.status.rev === 2);
    expect(session.status).toMatchObject({ state: "pending", pending: 2 }); // the mod cannot know yet
    host.drop(); // the link dies under the two answers
    host.holdAcks(0);
    await until("live at 2", () => at(session, 2), 20000);
    const mine = seen.acks.filter((a) => ids.includes(a.id));
    expect(mine.map((a) => a.id)).toEqual(ids); // each acknowledged exactly once
    // The first answer was still on its way to the script and arrived before the link's end was reported; the second
    // was lost with the link, so its transaction was resent, and the engine answered a duplicate: applied once.
    expect(mine.map((a) => a.duplicate === true)).toEqual([false, true]);
    expect(host.stats.sent.filter((f) => String(f).includes('"once-2"'))).toHaveLength(2); // sent twice
    expect(host.stats.sent.filter((f) => String(f).includes('"once-1"'))).toHaveLength(1); // applied once
    expect(watcher.session.status.rev).toBe(2);
    expect(session.status.pending).toBe(0);
  });

  test("the ninth message under load: 700 ms busy with a snapshot loses the link once, and the session resumes in step", async () => {
    const url = engineUrl();
    const name = board("busy");
    const feeder = mod(engineHost(), url, name);
    feeder.session.start();
    await until("the feeder is live", () => live(feeder.session));
    const host = engineHost();
    const { session, seen } = mod(host, url, name, {
      onSnapshot: () => host.stall(700), // painting a large scene: 700 ms before the script reads another reply
    });
    let n = 0;
    let streaming = true;
    const stream = (async () => {
      while (streaming) {
        feeder.session.transact(create(`load-${n++}`));
        await sleep(40); // 25 transactions a second from someone else
      }
    })();
    session.start();
    await until("the snapshot is applied", () => seen.snapshots.length === 1, 20000);
    await until("the link is lost", () => session.status.state === "offline", 10000);
    expect(session.status.detail).toBe("WebSocket connection is closed");
    await sleep(5500);
    streaming = false;
    await stream;
    await until("the feeder is live", () => live(feeder.session));
    await until(
      "the session is in step with the engine",
      () => at(session, feeder.session.status.rev as number),
      20000,
    );
    expect(host.stats.overflows).toBe(1); // Herdr closed the socket: the ninth message found no read pending
    expect(host.stats.maxIncoming).toBe(8);
    expect(host.stats.connects).toBe(2);
    expect(seen.snapshots).toHaveLength(1); // the second connection resumed with a delta
    expect(session.status.pending).toBe(0);
    expect(session.status.detail).toBeNull();
  }, 60000);

  test("stop() twice asks the host for one close and schedules no retry; start() opens exactly one more socket", async () => {
    const host = engineHost();
    const { session } = mod(host, engineUrl(), board("stop"));
    session.start();
    await until("live", () => live(session));
    const connects = host.stats.connects;
    session.stop();
    session.stop();
    expect(session.status.state).toBe("offline");
    await sleep(300); // longer than any retry delay
    expect(host.stats.connects).toBe(connects);
    expect(host.stats.closes).toBe(1);
    expect(host.connected()).toBe(false);
    session.start();
    await until("live again", () => live(session));
    expect(host.stats.connects).toBe(connects + 1);
    await sleep(100);
    expect(host.stats.closes).toBe(1);
  });

  test("an engine restart: a committed edit whose ack was lost comes back a duplicate, and edits never sent are applied, in order", async () => {
    const root = mkdtempSync(join(tmpdir(), "herdr-transport-engine-"));
    const port = await freePort();
    let running = await startUnder(root, port);
    try {
      const host = engineHost();
      const { session, seen } = mod(host, running.url, board("restart"));
      session.start();
      await until("live", () => live(session));
      host.holdAcks(5000); // the ack is on its way when the engine dies
      const committed = session.transact(create("committed"));
      await until("the engine has the transaction", () =>
        host.stats.sent.some((f) => String(f).includes('"committed"')),
      );
      await sleep(150);
      await running.stop(); // the link dies with the engine; the ack in flight is lost with it
      const unsent = [1, 2].map((i) => session.transact(create(`unsent-${i}`))); // queued while it is down
      running = await startUnder(root, port);
      host.holdAcks(0);
      await until("live at 3 after the restart", () => at(session, 3), 30000);
      expect(seen.acks.filter((a) => a.id === committed).map((a) => a.duplicate)).toEqual([true]);
      expect(seen.acks.filter((a) => unsent.includes(a.id)).map((a) => a.id)).toEqual(unsent);
      expect(seen.acks.filter((a) => unsent.includes(a.id)).map((a) => a.rev)).toEqual([2, 3]);
      expect(seen.snapshots).toHaveLength(1);
    } finally {
      await running.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);

  test("the outbox sizes edits with the TextEncoder the mod installs where the runtime has none", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "TextEncoder");
    try {
      Reflect.deleteProperty(globalThis, "TextEncoder"); // Herdr 0.1.21
      const box = Outbox.memory();
      const tx = { id: "sizing-é", ops: create("sized") };
      expect(() => box.add(tx, null)).toThrow(ReferenceError);
      expect(text.installTextEncoder()).toBe(true);
      box.add(tx, null);
      expect(box.size.bytes).toBe(Buffer.byteLength(JSON.stringify(tx)));
      expect(box.list()).toEqual([tx]);
      box.remove(tx.id);
      expect(box.size).toEqual({ ops: 0, bytes: 0 });
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "TextEncoder", descriptor);
    }
  });
});
