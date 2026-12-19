---
name: herdr-canvas-mod
description: "Use inside the Herdr desktop app to show the user a diagram beside the agent, either pinned as Mermaid (the pane's Diagrams badge and popup) or drawn on a live Excalidraw canvas the user can edit too. Use when the user asks to pin, replace or remove a diagram, mentions the diagram badge or popup, asks to draw, lay out or edit a diagram together, or asks to see the canvas; also when another skill produced a chart.mmd worth keeping visible. Works the same when the agent runs on another machine the app reaches. One CLI: `herdr-draw`."
---

# herdr-canvas-mod

Choose a route through the `herdr-draw` CLI:

| The user wants | Use | Read first |
|---|---|---|
| A diagram kept visible, read-only (an architecture, a flow, a state machine) | `herdr-draw mermaid`: pins show in the pane's Diagrams badge and popup | [references/mermaid.md](references/mermaid.md) |
| Generate or revise an editable flowchart, sequence diagram, Gantt, or Sankey quickly | Named Mermaid blocks with `canvas block get/put` | [Structured diagrams and mixed edits](references/visual-formats-structured.md) |
| Draw a custom scene, make a precise element edit, or open the canvas | Native `canvas` element commands | [Live canvas](references/canvas.md) |

Use the editable canvas by default when showing a diagram in Herdr. Use a pin when the user asks for
the Diagrams badge, the popup, or a read-only view.

To share a local board with the Agent Boards Mac app, pass the same `--board NAME` to every
`herdr-draw canvas` command and `excalidraw canvas open`. For an existing Herdr canvas, use
`excalidraw canvas open --board "$HC_TERMINAL_ID"`. Remote panes still use terminal IDs.

Keep pins few, so the Diagrams popup doesn't become a dump: pin what the user asked for, or only the
most important, load-bearing diagrams. Diagrams that are just part of a chat answer stay in chat.

For diagrams you show:

- **Keep the canvas tall.** Its pane is tall and narrow: lay out top to bottom, a few nodes per row,
  wrap long chains; go wide only when asked. For pins, follow the checker (it knows the popup's size).
- **Look at what you made before you say you're done.** `mermaid add`/`replace` print a `preview:` PNG
  path; `canvas screenshot` prints JSON with the PNG as `file`. Open it and fix cut-off text, crossing
  labels and cramped layouts.
- `herdr-draw mermaid help` and `herdr-draw canvas help [command]` list every command and flag. Never
  pass `--terminal`; your terminal's `$HC_TERMINAL_ID` picks your pins and your board.
- If a pin or the canvas doesn't show up, check `herdr-draw logs` before guessing.

## Native diagrams and media

Both viewers use `@abhirup-dev/excalidraw-engine`. Use `herdr-draw canvas block put traffic traffic.mmd --board NAME` for **editable** Sankey, Gantt, sequence and state diagrams. Never substitute a screenshot of a diagram. Verify that the exported Sankey uses closed polygon lines, rectangles and text, with no image layer.

For a real raster asset use `herdr-draw canvas image photo.png --id photo --size 320,180 --at 100,120 --board NAME`. PNG, JPEG, WebP and GIF bytes travel with the board. An opaque background stays opaque. Use transparent assets for dark mode. Herdr displays a local cached copy and doesn't reproduce image cropping or rotation.

For motion, set `"customData":{"flow":true}` on an arrow or line, preserving existing custom fields. This draws a moving dot along its points in both live viewers. Set it to false to stop. Static exports don't play motion. Avoid unsupported embeds on live boards.

## Guide the camera

Use `herdr-draw canvas describe --board NAME` to get element IDs. On a connected board use `herdr-draw canvas camera focus ID1 ID2 --board NAME --duration 550 --padding 96`. Other shots are `camera fit`, `camera pan 100 -50` (center moves right and up in board units), `camera zoom 1.5` (150%), and `camera center 300 200 --zoom 2`. Add `--viewer mac` or `--viewer herdr` to limit a shot. Default is all connected viewers. Use `--duration 0` for an instant cut. A shot supersedes the previous move. It leaves elements, selections, undo history, and exports unchanged. Subscriber count confirms dispatch only. Return to fit after a walkthrough unless asked to stay focused.
