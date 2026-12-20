// The session's socket on Herdr's `websocket` module (src/canvas-mod/transport/herdr-socket.ts) against a model of
// that module (herdr-host.ts): one read at a time, one write at a time, a bounded backlog, and a link that ends once
// however it ends. The session itself, with the real outbox and a real engine, is test/herdr-session.test.ts, which
// comes with the engine package that has the session.
import { afterEach, describe, expect, test } from "bun:test";
import {
  type HerdrSocket,
  type HerdrSocketOptions,
  type HerdrWebSocket,
  herdrSocket,
  type SessionSocket,
} from "../src/canvas-mod/transport/herdr-socket.ts";
import { type HerdrHost, herdrHost, scriptedHost } from "./herdr-host.ts";
import { text } from "./herdr-runtime.ts";

const URL_ = "ws://engine.invalid/v2";

const options = (extra: Partial<HerdrSocketOptions> = {}): HerdrSocketOptions => ({ decode: text.decode, ...extra });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Polls until `done` holds; fails the test with `what` when it does not within `ms`. */
async function until(what: string, done: () => boolean, ms = 3000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!done()) {
    if (performance.now() > deadline) throw new Error(`timed out: ${what}`);
    await sleep(5);
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A Herdr socket the test settles by hand: every read, write and close waits for the test (close for ever). */
function fakeSocket() {
  const reads: Deferred<string | Uint8Array>[] = [];
  const writes: ({ readonly data: string | Uint8Array } & Deferred<void>)[] = [];
  let closes = 0;
  const socket: HerdrSocket = {
    read: () => {
      const d = deferred<string | Uint8Array>();
      reads.push(d);
      return d.promise;
    },
    write: (data) => {
      const d = deferred<void>();
      writes.push({ data, ...d });
      return d.promise;
    },
    close: () => {
      closes++;
      return new Promise<void>(() => {});
    },
  };
  return { socket, reads, writes, closes: () => closes };
}

/** The socket's events, as the session would see them. `onMessage` runs before each message is counted. */
function watch(ws: SessionSocket, onMessage?: () => void) {
  const seen = {
    opens: 0,
    messages: [] as unknown[],
    closes: [] as { code: number; reason?: string | undefined }[],
    errors: [] as unknown[],
  };
  ws.onopen = () => {
    seen.opens++;
  };
  ws.onmessage = (ev) => {
    seen.messages.push(ev.data);
    onMessage?.();
  };
  ws.onclose = (ev) => {
    seen.closes.push({ code: ev.code, reason: ev.reason });
  };
  ws.onerror = (ev) => {
    seen.errors.push(ev);
  };
  return seen;
}

/** Every socket a test made; each is closed when the test ends, so no actor outlives it. */
const made: SessionSocket[] = [];
const socket = (webSocket: HerdrWebSocket, opts: HerdrSocketOptions = options()): SessionSocket => {
  const ws = herdrSocket(webSocket, opts)(URL_);
  made.push(ws);
  return ws;
};
afterEach(() => {
  for (const ws of made.splice(0)) ws.close();
});

/** A peer that answers every frame with the same frame: the actor never sits out its 50 ms waiting for a message. */
const echoHost = (): HerdrHost =>
  herdrHost(async (_url, push) => ({
    send: (frame) => {
      push(frame);
    },
    close() {},
  }));

describe("the session's socket on Herdr's websocket module", () => {
  test("one read is pending at a time, the next is asked for before a frame is handed over, and frames keep order", async () => {
    const host = scriptedHost();
    const ws = socket(host.WebSocket);
    expect(ws.readyState).toBe(0);
    // How many reads the script had asked for while each frame was being handled.
    const askedWhileHandling: number[] = [];
    const seen = watch(ws, () => askedWhileHandling.push(host.stats.readCalls));
    await until("open", () => seen.opens === 1);
    expect(ws.readyState).toBe(1);
    expect(host.stats.readCalls).toBe(1); // asked as soon as the socket connected
    for (let i = 1; i <= 5; i++) host.send(`m${i}`);
    await until("five frames", () => seen.messages.length === 5);
    expect(seen.messages).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    // The k-th frame is handled with k reads answered and one more already pending.
    expect(askedWhileHandling).toEqual([2, 3, 4, 5, 6]);
    expect(host.stats.maxCommands).toBeLessThanOrEqual(2);
    expect(seen.closes).toEqual([]);
    expect(seen.errors).toEqual([]); // a second outstanding read would have thrown, and ended the link
  });

  test("30 sends: one write at a time, in order, never near Herdr's queue of 8", async () => {
    const host = echoHost();
    const ws = socket(host.WebSocket);
    const seen = watch(ws);
    await until("open", () => seen.opens === 1);
    for (let i = 0; i < 30; i++) ws.send(`w${i}`);
    await until("30 written and answered", () => host.stats.writes === 30 && seen.messages.length === 30);
    expect(host.stats.sent).toEqual(Array.from({ length: 30 }, (_, i) => `w${i}`));
    expect(host.stats.refused).toBe(0);
    expect(host.stats.maxCommands).toBeLessThanOrEqual(2); // the pending read and the one write
    expect(seen.messages).toEqual(host.stats.sent); // and as many answers came back
    expect(seen.closes).toEqual([]);
  });

  test("the control that is written against: a ninth command at once is refused, with a read pending", async () => {
    const host = scriptedHost();
    const sock = await host.WebSocket.connect(URL_);
    const reading = sock.read().catch((e: Error) => e.message); // as while the script waits for the engine
    await until("the actor took the read", () => host.stats.reads === 1);
    const outcome = await Promise.all(
      Array.from({ length: 9 }, (_, i) =>
        sock.write(`x${i}`).then(
          () => "written",
          (e: Error) => `refused: ${e.message}`,
        ),
      ),
    );
    expect(outcome.filter((o) => o === "written")).toHaveLength(8);
    expect(outcome.filter((o) => o !== "written")).toEqual([
      "refused: WebSocket command queue is full; wait for an outstanding operation",
    ]);
    expect(host.stats.refused).toBe(1);
    await sock.close().catch(() => {});
    expect(await reading).toBe("WebSocket closed by this endpoint");
  });

  test("a dropped link is one onclose with the host's reason; nothing follows it, and close() changes nothing", async () => {
    const host = scriptedHost();
    const ws = socket(host.WebSocket);
    const seen = watch(ws);
    await until("open", () => seen.opens === 1);
    host.drop("WebSocket closed by peer");
    await until("close", () => seen.closes.length === 1);
    expect(seen.closes).toEqual([{ code: 1006, reason: "WebSocket closed by peer" }]);
    expect(seen.errors).toHaveLength(1); // the error event, as a browser socket fires before its close
    expect(ws.readyState).toBe(3);
    expect(host.connected()).toBe(false);
    host.send("after the end");
    ws.close(1000, "again");
    ws.send("not taken");
    await sleep(120);
    expect(seen.closes).toHaveLength(1);
    expect(seen.messages).toEqual([]);
    expect(host.stats.writes).toBe(0);
    expect(host.stats.closes).toBe(0); // the actor is gone; a dead socket is not asked to close
  });

  test("close() reports at once with the session's own code and reason, once; a host close that never settles hangs nothing", async () => {
    const sock = fakeSocket();
    const ws = socket({ connect: async () => sock.socket });
    const seen = watch(ws);
    await until("open", () => seen.opens === 1);
    ws.close(4000, "incompatible");
    expect(seen.closes).toEqual([{ code: 4000, reason: "incompatible" }]); // synchronously
    expect(ws.readyState).toBe(3);
    ws.close(4000, "incompatible");
    ws.close();
    ws.send("not taken");
    await sleep(20);
    expect(sock.closes()).toBe(1);
    expect(seen.closes).toHaveLength(1);
    expect(seen.errors).toHaveLength(0);
    expect(sock.writes).toHaveLength(0);
    ws.close();
    expect(sock.closes()).toBe(1);
  });

  test("closed while connecting: the late socket is closed unread and unwritten; a connect that then fails is not reported", async () => {
    const connecting = deferred<HerdrSocket>();
    const sock = fakeSocket();
    const ws = socket({ connect: () => connecting.promise });
    const seen = watch(ws);
    ws.close(1000, "stopped");
    expect(seen.closes).toEqual([{ code: 1000, reason: "stopped" }]);
    connecting.resolve(sock.socket);
    await sleep(20);
    expect(sock.closes()).toBe(1);
    expect(sock.reads).toHaveLength(0);
    expect(sock.writes).toHaveLength(0);
    expect(seen.opens).toBe(0);
    expect(seen.closes).toHaveLength(1);

    const failing = deferred<HerdrSocket>();
    const late = socket({ connect: () => failing.promise });
    const seenLate = watch(late);
    late.close();
    failing.reject(new Error("WebSocket connection failed: too late"));
    await sleep(20);
    expect(seenLate.closes).toEqual([{ code: 1000, reason: "closed" }]);
    expect(seenLate.errors).toHaveLength(0);
  });

  test("a frame or a write that settles after the close is not the session's", async () => {
    const sock = fakeSocket();
    const ws = socket({ connect: async () => sock.socket });
    const seen = watch(ws);
    await until("first read asked", () => sock.reads.length === 1);
    ws.send("a");
    ws.send("b");
    expect(sock.writes.map((w) => w.data)).toEqual(["a"]); // one in flight, b behind it
    ws.close();
    expect(seen.closes).toHaveLength(1);
    sock.reads[0]?.resolve("a frame after the close");
    sock.writes[0]?.resolve();
    await sleep(20);
    expect(seen.messages).toEqual([]); // the frame after the close is dropped
    expect(sock.writes.map((w) => w.data)).toEqual(["a"]); // and b is not written on a closed link
    expect(sock.reads).toHaveLength(1); // nor is another read asked for
  });

  test("a connect the host refuses at once throws from the factory: the session catches that and retries", () => {
    const refused: HerdrWebSocket = {
      connect() {
        throw new TypeError("network access to `engine.invalid` is not granted; add it to capabilities.network.hosts");
      },
    };
    expect(() => herdrSocket(refused, options())(URL_)).toThrow("network access to `engine.invalid` is not granted");
  });

  test("a connect that fails later is one onerror and one onclose that say why", async () => {
    const ws = socket({
      connect: () =>
        Promise.reject(new Error("WebSocket connection failed: could not connect to ws://engine.invalid/v2")),
    });
    const seen = watch(ws);
    await until("close", () => seen.closes.length === 1);
    expect(seen.closes).toEqual([
      {
        code: 1006,
        reason: "connection failed: WebSocket connection failed: could not connect to ws://engine.invalid/v2",
      },
    ]);
    expect(seen.errors).toHaveLength(1);
    expect(ws.readyState).toBe(3);
  });

  test("a write the host fails ends the link once; what waited behind it stays unsent, for the session to resend", async () => {
    const host = herdrHost(async () => ({
      send(frame) {
        if (frame === "boom") throw new Error("Broken pipe");
      },
      close() {},
    }));
    const ws = socket(host.WebSocket);
    const seen = watch(ws);
    await until("open", () => seen.opens === 1);
    ws.send("ok");
    ws.send("boom");
    ws.send("after");
    await until("close", () => seen.closes.length === 1);
    expect(seen.closes).toEqual([{ code: 1006, reason: "write failed: WebSocket write failed: Broken pipe" }]);
    expect(host.stats.sent).toEqual(["ok"]);
    expect(seen.errors).toHaveLength(1);
    expect(host.stats.closes).toBe(0); // the actor exited with the failed write
    expect(host.connected()).toBe(false);
  });

  test("a write the host refuses ends the link the same way", async () => {
    const sock = fakeSocket();
    const ws = socket({ connect: async () => sock.socket });
    const seen = watch(ws);
    await until("open", () => seen.opens === 1);
    ws.send("a");
    await until("first write", () => sock.writes.length === 1);
    sock.writes[0]?.reject(new Error("WebSocket write failed: EPIPE"));
    await until("close", () => seen.closes.length === 1);
    expect(seen.closes).toEqual([{ code: 1006, reason: "write failed: WebSocket write failed: EPIPE" }]);
    expect(sock.closes()).toBe(0);
  });

  test("the backlog is bounded: past it nothing more is taken; the backlog is written, then the link ends", async () => {
    const sock = fakeSocket();
    const logs: string[] = [];
    const ws = socket({ connect: async () => sock.socket }, options({ backlog: 3, log: (m) => logs.push(m) }));
    const seen = watch(ws);
    await until("open", () => seen.opens === 1);
    ws.send("a");
    await until("first write", () => sock.writes.length === 1); // a, in flight
    for (const data of ["b", "c", "d", "e", "f"]) ws.send(data); // b, c, d wait; e and f are past the backlog
    expect(sock.writes.map((w) => w.data)).toEqual(["a"]);
    for (let i = 0; i < 4; i++) {
      sock.writes[i]?.resolve();
      await until(`write ${i + 2} or the end`, () => sock.writes.length === i + 2 || seen.closes.length === 1);
    }
    await until("the end", () => seen.closes.length === 1);
    expect(sock.writes.map((w) => w.data)).toEqual(["a", "b", "c", "d"]);
    expect(seen.closes).toEqual([{ code: 1013, reason: "send backlog full: more than 3 were waiting" }]);
    expect(sock.closes()).toBe(1); // the link was healthy: the host socket is closed
    expect(logs).toEqual(["send backlog is full (3): the link ends once it is written"]);
    ws.send("not taken");
    await sleep(20);
    expect(sock.writes).toHaveLength(4);
  });

  test("a backlog that fills before the socket connects is written once it does, and then the link ends", async () => {
    const connecting = deferred<HerdrSocket>();
    const sock = fakeSocket();
    const ws = socket({ connect: () => connecting.promise }, options({ backlog: 2 }));
    const seen = watch(ws);
    for (const data of ["a", "b", "c"]) ws.send(data); // a and b wait; c is past the backlog
    connecting.resolve(sock.socket);
    await until("first write", () => sock.writes.length === 1);
    for (let i = 0; i < 2; i++) {
      sock.writes[i]?.resolve();
      await until(`write ${i + 2} or the end`, () => sock.writes.length === i + 2 || seen.closes.length === 1);
    }
    await until("the end", () => seen.closes.length === 1);
    expect(sock.writes.map((w) => w.data)).toEqual(["a", "b"]);
    expect(seen.closes).toEqual([{ code: 1013, reason: "send backlog full: more than 2 were waiting" }]);
    expect(sock.reads.length).toBeLessThanOrEqual(1);
  });

  test("a callback that throws is logged and costs nothing: the link stays, and the next frame still arrives", async () => {
    const logs: string[] = [];
    const host = scriptedHost();
    const ws = socket(host.WebSocket, options({ log: (m) => logs.push(m) }));
    const seen = watch(ws, () => {
      if (seen.messages.length === 1) throw new Error("apply failed");
    });
    await until("open", () => seen.opens === 1);
    for (let i = 1; i <= 3; i++) host.send(`m${i}`);
    await until("three frames", () => seen.messages.length === 3);
    expect(seen.messages).toEqual(["m1", "m2", "m3"]);
    expect(seen.closes).toEqual([]);
    expect(logs).toEqual(["a session callback threw: apply failed"]);
    expect(host.connected()).toBe(true);
  });

  test("the ninth message: a script busy for 700 ms loses the link, once, and hears of it", async () => {
    const host = scriptedHost();
    const ws = socket(host.WebSocket);
    const seen = watch(ws);
    await until("open", () => seen.opens === 1);
    host.stall(700); // as with a large snapshot to apply
    // A steady stream the actor never has to wait for: two frames are always on the socket ahead of it.
    let sent = 0;
    const feed = () => {
      while (sent < 18 && sent - host.stats.messages < 2) host.send(`f${++sent}`);
    };
    const feeding = setInterval(feed, 10);
    feed();
    await until("the link ends", () => seen.closes.length === 1, 4000);
    clearInterval(feeding);
    expect(sent).toBeGreaterThanOrEqual(10);
    expect(seen.closes).toEqual([{ code: 1006, reason: "WebSocket connection is closed" }]);
    expect(seen.errors).toHaveLength(1);
    expect(host.stats.overflows).toBe(1); // the host closed the socket, and said nothing
    expect(host.stats.maxIncoming).toBe(8);
    expect(host.connected()).toBe(false);
    await sleep(100);
    expect(seen.messages).toEqual(["f1"]); // the frame it was busy with; the rest went with the socket
    expect(seen.closes).toHaveLength(1);
  });

  test("300 ms busy keeps the link: the frames queue up and arrive in order", async () => {
    const host = scriptedHost();
    const ws = socket(host.WebSocket);
    const seen = watch(ws);
    await until("open", () => seen.opens === 1);
    host.stall(300);
    let sent = 0;
    const feed = () => {
      while (sent < 18 && sent - host.stats.messages < 2) host.send(`f${++sent}`);
    };
    const feeding = setInterval(feed, 10);
    feed();
    await sleep(900);
    clearInterval(feeding);
    await until("every frame", () => seen.messages.length === sent);
    expect(seen.messages).toEqual(Array.from({ length: sent }, (_, i) => `f${i + 1}`));
    expect(host.stats.overflows).toBe(0);
    expect(host.stats.maxIncoming).toBeGreaterThan(1);
    expect(host.stats.maxIncoming).toBeLessThan(8);
    expect(seen.closes).toEqual([]);
    expect(host.connected()).toBe(true);
  });

  test("a binary frame goes through the injected decode; one it cannot read is dropped, and the link stays", async () => {
    const host = scriptedHost();
    const ws = socket(
      host.WebSocket,
      options({
        decode: (bytes) => {
          if (bytes[0] === 0xff) throw new Error("not UTF-8");
          return text.decode(bytes);
        },
      }),
    );
    const seen = watch(ws);
    await until("open", () => seen.opens === 1);
    host.send(new TextEncoder().encode("héllo 中"));
    host.send(new Uint8Array([0xff]));
    host.send("a text frame");
    await until("two frames", () => seen.messages.length === 2);
    expect(seen.messages).toEqual(["héllo 中", "a text frame"]);
    expect(seen.errors).toHaveLength(1);
    expect(seen.closes).toEqual([]);
    expect(host.connected()).toBe(true);
  });
});
