// A disposable engine for the transport tests, started from the sibling excalidraw-engine checkout the way its own tests
// start one (excalidraw-engine test/support/engine-process.ts), and Herdr's websocket host in front of it: each
// socket is a WebSocket to the engine's /v2, so the session runs its real protocol through the model of the module
// it has in the app. Everything the engine reads or writes lives under one temporary root; it listens on 127.0.0.1
// only, on a port the OS picks and reports (or one the test names, to restart on it); it reads no user config file
// (its config path names a file that does not exist) and reaches no real Herdr (a stub `hc` comes first on PATH).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FromPeer, type HerdrHost, herdrHost, type Peer } from "../test/herdr-host.ts";

const MAIN = fileURLToPath(new URL("../../excalidraw-engine/src/sidecar/main.ts", import.meta.url));
const PACKAGE = dirname(dirname(MAIN));
/** The engine's startup line names its pid and the port it bound. */
const LISTENING = / pid (\d+) on http:\/\/127\.0\.0\.1:(\d+)/g;

export interface DisposableEngine {
  /** The engine's v2 endpoint. */
  readonly url: string;
  readonly port: number;
  /** Stops it (SIGTERM) and resolves with its exit code. */
  stop(): Promise<number>;
}

/** Starts an engine under a fresh temporary root, removed again when it is stopped. */
export function startDisposableEngine(): Promise<DisposableEngine> {
  const root = mkdtempSync(join(tmpdir(), "herdr-transport-engine-"));
  return startUnder(root).then((engine) => ({
    ...engine,
    stop: async () => {
      const code = await engine.stop();
      rmSync(root, { recursive: true, force: true });
      return code;
    },
  }));
}

/**
 * Starts an engine under `root`, keeping whatever an earlier engine stored there. `port` 0 (the default) asks the
 * OS for a free one; a named port lets a restart answer where the last engine did.
 */
export function startUnder(root: string, port = 0): Promise<DisposableEngine> {
  const env = engineEnv(root, port);
  const proc = Bun.spawn([process.execPath, MAIN], { cwd: PACKAGE, env, stdout: "ignore", stderr: "pipe" });
  let stderr = "";
  const reader = proc.stderr.getReader();
  const drain = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      stderr += Buffer.from(value).toString("utf8");
    }
  })();
  const stop = async () => {
    proc.kill("SIGTERM");
    const code = await proc.exited;
    await drain.catch(() => {});
    return code;
  };
  const log = join(env.AGENT_BOARDS_LOGS_DIR, "sidecar.log");
  const deadline = performance.now() + 20_000;
  return new Promise((resolve, reject) => {
    const poll = async (): Promise<void> => {
      let text = "";
      try {
        text = readFileSync(log, "utf8");
      } catch {}
      // The log outlives an engine: earlier engines under this root have lines of their own.
      const listening = [...text.matchAll(LISTENING)].find((line) => line[1] === String(proc.pid));
      if (listening) {
        const bound = Number(listening[2]);
        resolve({ url: `ws://127.0.0.1:${bound}/v2`, port: bound, stop });
        return;
      }
      if (proc.exitCode !== null || performance.now() > deadline) {
        await stop();
        reject(new Error(`the disposable engine did not start (exit ${proc.exitCode}):\n${text}${stderr}`));
        return;
      }
      await Bun.sleep(25);
      void poll();
    };
    void poll();
  });
}

/** The environment for an engine rooted at `root`: state, store, logs, links DB, config and Herdr home all under it
 * (and HOME too, so nothing looks under the user's); listen 127.0.0.1. */
function engineEnv(root: string, port: number): Record<string, string> & { AGENT_BOARDS_LOGS_DIR: string } {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "hc"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !/^(AGENT_BOARDS_|HERDR_|CANVAS_|XDG_)/.test(k)) env[k] = v;
  return {
    ...env,
    HOME: home,
    PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    AGENT_BOARDS_CONFIG: join(root, "config.toml"),
    AGENT_BOARDS_STATE_DIR: join(root, "state"),
    AGENT_BOARDS_STORE_DIR: join(root, "store"),
    AGENT_BOARDS_LOGS_DIR: join(root, "logs"),
    AGENT_BOARDS_LINKS_DB: join(root, "links.sqlite"),
    AGENT_BOARDS_LISTEN: "127.0.0.1",
    AGENT_BOARDS_PORT: String(port),
    HERDR_APP_HOME: join(root, "herdr"),
    HERDR_DRAW_DEBUG: "0",
  };
}

/** Herdr's websocket host over a real engine: every socket is a WebSocket to the engine. */
export const engineHost = (): HerdrHost =>
  herdrHost(
    (url, push) =>
      new Promise<Peer>((resolve, reject) => {
        const ws = new WebSocket(url);
        let ended = false;
        // A close and an error can both follow one failure: the peer's end is told once.
        const peerEnded = (item: FromPeer) => {
          if (ended) return;
          ended = true;
          push(item);
        };
        ws.addEventListener("message", (ev) => push(String(ev.data)));
        ws.addEventListener("close", () => peerEnded({ error: "WebSocket closed by peer" }));
        ws.addEventListener("error", () => {
          peerEnded({ error: "WebSocket read failed: socket error" });
          reject(new Error(`WebSocket connection failed: could not connect to ${url}`));
        });
        ws.addEventListener("open", () => resolve({ send: (frame) => ws.send(frame), close: () => ws.close() }), {
          once: true,
        });
      }),
  );
