# Herdr Canvas Mod

Development checkout for the Herdr canvas and pinned Mermaid diagrams. The V2 session tests exercise the transport separately. The installed Herdr mod still has its own canvas path.

## Requirements

Use Bun 1.5.0 and Herdr. The V2 transport uses the [engine v0.4.0 archive](https://github.com/abhirup-dev/excalidraw-engine/releases/tag/v0.4.0). The installed canvas and the commands below still need a Herdr adapter before they can run against this release. Use the engine’s `board` executable for shared board work.

## Use

Agents do this for you once the skill is installed. By hand, in any terminal inside Herdr:

```sh
printf 'flowchart LR\n  cart[Cart] --> pay[Pay]\n' | herdr-draw mermaid add --title "Checkout"   # pin; the badge appears
herdr-draw mermaid check flow.mmd          # render without pinning: errors, a PNG preview, readability
herdr-draw mermaid ls                      # tabs, ids, titles

herdr-draw canvas open                     # split the canvas beside this terminal
herdr-draw canvas block put arch arch.mmd  # Mermaid as an editable block on the canvas
herdr-draw canvas describe                 # read the scene, including what you drew by hand
```

`herdr-draw help` lists everything.

## More

- `herdr-draw doctor` checks the setup here and on your other machines; `herdr-draw uninstall` removes it.
- [docs/internals.md](docs/internals.md): CLI reference, data and logs, debugging, known limits.

## Development

Run `bun install --frozen-lockfile` and `bun run test:session` to exercise the transport against an isolated engine.
