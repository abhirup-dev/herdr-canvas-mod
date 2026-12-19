#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attachment } from "@abhirup-dev/excalidraw-engine/board/media.ts";
import { frame, isLocalBoardId, SIDECAR_PORT } from "@abhirup-dev/excalidraw-engine/canvas/protocol.ts";
import type { CanvasElement } from "@abhirup-dev/excalidraw-engine/canvas/types.ts";
import { startEngine } from "@abhirup-dev/excalidraw-engine/sidecar/main.ts";
// The shared engine owns board state, rendering and transport. Herdr supplies its remote bridge and pins.
import type { ServerWebSocket } from "bun";
import { logger } from "../log/log.mjs";
import { appHome, servePins } from "./pins.ts";
import { Relay } from "./relay.ts";
import { RemoteWatch } from "./watch.ts";

type Socket = ServerWebSocket<unknown>;

/** Pin feeds per socket and local board: a relay from the main machine mirrors them (src/sidecar/pins.ts). */
const pinFeeds = new Map<Socket, Map<string, () => void>>();
function followPins(ws: Socket, board: string, on: boolean): void {
  const feeds = pinFeeds.get(ws) ?? new Map<string, () => void>();
  pinFeeds.set(ws, feeds);
  feeds.get(board)?.();
  feeds.delete(board);
  if (on && isLocalBoardId(board))
    feeds.set(
      board,
      servePins(appHome(), board, (m) => ws.send(frame(board, m))),
    );
}
function closeSocket(ws: Socket): void {
  for (const stop of pinFeeds.get(ws)?.values() ?? []) stop();
  pinFeeds.delete(ws);
}

function cacheImage(el: CanvasElement) {
  const file = attachment(el);
  if (!file) return;
  const bytes = Buffer.from(file.dataURL.slice(file.dataURL.indexOf(",") + 1), "base64");
  const key = createHash("sha256").update(bytes).digest("hex") + "." + file.mimeType.slice(6);
  const dir = join(appHome(), "data/herdr-draw/images");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, key), bytes, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") return;
  }
  return key;
}
const relay = new Relay();
const server = startEngine({ cacheImage, relay, follow: followPins, close: closeSocket });
new RemoteWatch(relay, server.port ?? SIDECAR_PORT, logger("sidecar")).start();
