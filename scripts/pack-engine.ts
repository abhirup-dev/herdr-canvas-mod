// Vendor one deployable engine release so remote Herdr hosts don't need GitHub credentials.
// Run from this repo with: bun scripts/pack-engine.ts ../excalidraw-engine
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const source = resolve(process.argv[2] ?? "../excalidraw-engine");
const root = resolve(import.meta.dir, "..");
const name = "@abhirup-dev/excalidraw-engine";
const manifest = await Bun.file(join(source, "package.json")).json();
if (manifest.name !== name) throw Error("Expected the excalidraw-engine checkout");
const archive = join(mkdtempSync(join(tmpdir(), "excalidraw-pack-")), "engine.tgz");
execFileSync(process.execPath, ["pm", "pack", "--ignore-scripts", "--filename", archive], { cwd: source });
const bytes = readFileSync(archive);
const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
const relative = "vendor/engine-" + digest + ".tgz";
mkdirSync(join(root, "vendor"), { recursive: true });
writeFileSync(join(root, relative), bytes);
const file = join(root, "package.json");
const pkg = await Bun.file(file).json();
pkg.dependencies[name] = "file:" + relative;
writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
execFileSync(process.execPath, ["install"], { cwd: root, stdio: "inherit" });
console.log("Installed " + relative);
