# Herdr Canvas Mod

Development checkout for the Herdr canvas and pinned Mermaid diagrams. The V2 session tests exercise the transport separately. The installed Herdr mod still has its own canvas path.

## Requirements

Use Bun 1.5.0, Herdr and the private engine checkout at `../excalidraw-engine`. Standalone and remote installs require that sibling source tree on the target host.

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

The engine is a sibling checkout: clone `excalidraw-engine` next to this repository (`../excalidraw-engine`) and run `bun install` in both. Then `bun run check` runs types, lint and tests, and `bun run test:session` exercises the Herdr transport against a disposable local engine.
