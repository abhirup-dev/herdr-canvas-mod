// What a mod gets from Herdr's runtime, as the transport tests have it in Bun: the `buffer` module, of which
// herdr-text.ts uses one function, and the text helpers built on it.
import { type HostBuffer, herdrText } from "../src/canvas-mod/transport/herdr-text.ts";

const buffer: HostBuffer = {
  from: (value, encoding) =>
    typeof value === "string" ? Buffer.from(value, encoding as BufferEncoding) : Buffer.from(value),
};
export const text = herdrText(buffer);
