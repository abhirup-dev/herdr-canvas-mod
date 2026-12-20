// Text for the engine session in Herdr's mod runtime. That runtime has no TextEncoder (Herdr 0.1.21, QuickJS), and
// none is written here: the runtime's `buffer` module has the codec. The engine's outbox sizes each queued
// transaction with `new TextEncoder().encode(text).length` (client/outbox.ts), so it needs one before the first
// edit. Binary frames are read with the same Buffer (the engine sends text frames; this is for a host that does not).

/**
 * What the mod uses from the runtime's `buffer` module: `Buffer.from` answers a Uint8Array whose length is the
 * UTF-8 size, and that decodes as well (as Herdr's Buffer and Bun's do).
 */
export interface HostBuffer {
  from(value: string | ArrayLike<number>, encoding?: string): Uint8Array & { toString(encoding?: string): string };
}

export interface HerdrText {
  /** A binary frame as text. */
  decode(bytes: Uint8Array): string;
  /**
   * Gives the runtime a TextEncoder when it has none, built on `Buffer.from(text, "utf8")`. True when it installed
   * one; false when a TextEncoder was already there (Bun, a browser) and was left alone.
   */
  installTextEncoder(): boolean;
}

export function herdrText(Buffer: HostBuffer): HerdrText {
  return {
    decode: (bytes) => Buffer.from(bytes).toString("utf8"),
    installTextEncoder: () => {
      const present: unknown = Reflect.get(globalThis, "TextEncoder");
      if (typeof present === "function") return false;
      return Reflect.set(
        globalThis,
        "TextEncoder",
        class TextEncoder {
          encode(text = ""): Uint8Array {
            return Buffer.from(text, "utf8");
          }
        },
      );
    },
  };
}
