// The native mod may import the shared canvas package, never the server or bridge.
module.exports = {
  forbidden: [
    { name: "no-circular", severity: "error", from: {}, to: { circular: true } },
    {
      name: "mod-not-sidecar",
      severity: "error",
      from: { path: "^src/canvas-mod/" },
      to: { path: "^src/sidecar/|@abhirup-dev/excalidraw-engine/src/(sidecar|board)/" },
    },
    {
      name: "sidecar-not-mod",
      severity: "error",
      from: { path: "^src/sidecar/" },
      to: { path: "^src/canvas-mod/" },
    },
    {
      name: "bridge-stands-alone",
      comment: "src/bridge (relay and remote endpoint) builds on the shared core only; the sidecar uses it at integration.",
      severity: "error",
      from: { path: "^src/bridge/" },
      to: { path: "^src/(canvas-mod|sidecar)/" },
    },
    {
      name: "no-bridge-in-mod",
      comment: "The bridge spawns processes (Bun): the mod runtime can't run it.",
      severity: "error",
      from: { path: "^src/canvas-mod/" },
      to: { path: "^src/bridge/" },
    },
    {
      name: "mod-runtime-no-npm",
      comment: "The mod bundle runs in Herdr's mod runtime: npm code there is slow or breaks (no DOM, no timers). Types are fine.",
      severity: "error",
      from: { path: "^src/canvas-mod/" },
      to: { pathNot: "node_modules/@abhirup-dev/excalidraw-engine/src/canvas/", dependencyTypes: ["npm"], dependencyTypesNot: ["type-only"] },
    },
    { name: "no-orphans", severity: "warn", from: { orphan: true, pathNot: "\\.d\\.ts$|(^|/)tsconfig\\.json$|^scripts/" }, to: {} },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    parser: "swc",
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
  },
};
