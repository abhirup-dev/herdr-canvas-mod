// What else the engine session needs from Herdr's runtime (src/canvas-mod/transport): its timers on `cx.timer`,
// where there is no setTimeout, and text through the runtime's `buffer` module, where there is no TextEncoder.
import { describe, expect, test } from "bun:test";
import { type HerdrTimer, type HerdrTimerHandle, herdrTimers } from "../src/canvas-mod/transport/herdr-timers.ts";
import { text } from "./herdr-runtime.ts";

/** `cx.timer` as herdr-app declares it (gpui-kit.d.ts): after(ms, handler(cx), opts?) answers a Task. */
interface Task {
  cancel(): void;
  is_done(): boolean;
}
interface AsyncContext {
  readonly kind: "AsyncContext";
}
interface Timer {
  after(ms: number, handler: (cx: AsyncContext) => void, opts?: { readonly name?: string }): Task;
}

describe("the session's timers on cx.timer", () => {
  test("set asks after(ms, fn) for that callback and hands back its task; clear cancels it; nothing to cancel is fine", () => {
    const asked: { ms: number; handler: () => void }[] = [];
    const cancelled: number[] = [];
    const handles: HerdrTimerHandle[] = [];
    const timer: HerdrTimer = {
      after: (ms, handler) => {
        const id = asked.length;
        asked.push({ ms, handler });
        const handle = { cancel: () => cancelled.push(id) };
        handles.push(handle);
        return handle;
      },
    };
    const timers = herdrTimers(timer);
    const fire = (): void => {};
    const first = timers.set(fire, 250);
    expect(asked).toEqual([{ ms: 250, handler: fire }]);
    expect(first).toBe(handles[0]);
    timers.clear(first);
    expect(cancelled).toEqual([0]);
    expect(() => timers.clear(null)).not.toThrow(); // the session clears handles it never set
    expect(() => timers.clear(undefined)).not.toThrow();
    expect(cancelled).toEqual([0]);
  });

  test("takes Herdr's Timer as it is declared (a cx for the handler, a Task back): the callback runs, the task cancels", async () => {
    let fired = 0;
    const cx: AsyncContext = { kind: "AsyncContext" };
    const timer: Timer = {
      after: (ms, handler) => {
        let done = false;
        const t = setTimeout(() => {
          done = true;
          handler(cx);
        }, ms);
        return {
          cancel: () => {
            clearTimeout(t);
            done = true;
          },
          is_done: () => done,
        };
      },
    };
    const timers = herdrTimers(timer);
    const first = timers.set(() => {
      fired++;
    }, 5);
    const second = timers.set(() => {
      fired += 10;
    }, 5);
    timers.clear(second);
    await Bun.sleep(40);
    expect(fired).toBe(1);
    timers.clear(first);
  });
});

describe("text through the runtime's buffer module", () => {
  test("decode reads UTF-8 with Buffer.from(bytes).toString", () => {
    const hello = "héllo 中 😀";
    expect(text.decode(new TextEncoder().encode(hello))).toBe(hello);
    expect(text.decode(new Uint8Array())).toBe("");
  });

  test("a TextEncoder that is there is left alone", () => {
    const before = Reflect.get(globalThis, "TextEncoder");
    expect(text.installTextEncoder()).toBe(false);
    expect(Reflect.get(globalThis, "TextEncoder")).toBe(before);
  });

  test("where there is none, one is installed whose bytes are the host Buffer's", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "TextEncoder");
    const samples = ["", "a", "é", "中", "😀", "aé中😀z", '{"id":"é","ops":[]}'];
    const expected = samples.map((s) => new TextEncoder().encode(s).byteLength); // counted while the real one is there
    try {
      Reflect.deleteProperty(globalThis, "TextEncoder");
      expect(Reflect.get(globalThis, "TextEncoder")).toBeUndefined(); // Herdr 0.1.21: Outbox.add throws here
      expect(text.installTextEncoder()).toBe(true);
      const Encoder = Reflect.get(globalThis, "TextEncoder") as new () => { encode(input?: string): Uint8Array };
      const encoder = new Encoder();
      expect(samples.map((s) => encoder.encode(s).byteLength)).toEqual(expected);
      expect(encoder.encode().byteLength).toBe(0);
      expect(text.decode(encoder.encode("中"))).toBe("中");
      expect(text.installTextEncoder()).toBe(false); // and not replaced twice
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "TextEncoder", descriptor);
    }
    expect(new TextEncoder().encode("é").byteLength).toBe(2);
  });
});
