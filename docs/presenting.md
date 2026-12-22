# Presenting

## Modes

The runtime supports four practical delivery states:

- `authoring`: diagnostics and fit overlays available
- `presentation`: clean deck mode
- `presenter`: dedicated presenter window with a live synced preview and speaker notes
- `audience`: synced external screen with authoring chrome removed

## Settings panel

The `Settings` button controls:

- authoring vs presentation mode
- warning and fit-overlay visibility
- presenter view launch
- audience screen launch
- open companion editor (`E`)
- open another deck
- keyboard shortcuts help

## Presenter notes

Use `speakerNotes` on each slide. In the browser, speaker notes are displayed only in Presenter View (for URL-backed decks via `S` or `?role=presenter`) and are not rendered on the main presentation viewport or audience screen, even when `metadata.controls.showNotes` is set to `true` (a legacy option retained only for backward compatibility).

Speaker notes are hidden on public views, not access-controlled: they remain in the deck JSON, page source, and PPTX exports. Remove `speakerNotes` before sharing a deck publicly if the content is sensitive.

In the browser:

- press `S` to open the presenter view
- or use `Settings` -> `Open Presenter View`

Presenter notes support Markdown, including paragraphs, bullet lists, and nested lists.

## Slide overview grid

Press `O` or `Esc` to open the responsive, scrollable multi-column slide overview thumbnail grid.

- Displays scaled live slide previews with backgrounds, slide numbers, and titles
- Supports keyboard navigation (arrow keys to move between cards, `Enter` to jump to the selected slide, `Esc` to close)
- Works identically in the live viewer, hosted viewer, and standalone HTML exports

## Companion editor

Press `E` (or click the **Edit** button) in the main viewer to open the Companion Deck Editor drawer:

- **Inspector tab**: edit slide properties, reorder/add/duplicate/delete slides, and update elements (text, bullets, images, Mermaid, callouts, code, tables)
- **Raw JSON tab**: edit the current slide or full deck with live schema validation and formatting
- **Live preview**: valid edits hot-reload directly into the rendered deck with undo/redo support
- **Export**: download the canonical `.json` file or a portable `.apb` package containing bundled assets

The Companion Editor is disabled in export mode, presenter view, and audience view.

## Audience screen

The audience screen opens a second clean window and syncs slide state over `BroadcastChannel`.

The audience URL uses:

```text
?role=audience&mode=presentation
```

In audience mode:

- authoring chrome is hidden
- warnings are hidden
- presentation mode is forced on

## Exporting

Use the export CLI when you need a file for distribution or a conference handoff:

```bash
npm run export -- ~/slides/demo.json
npm run export -- ~/slides/demo.json --format pptx
npm run export -- ~/slides/demo.json --format pptx --pptx-mode=image
npm run export -- ~/slides/demo.json --format html
npm run export -- ~/slides/demo.json --format mp4 --fps 30 --slide-duration 4
npm run export -- ~/slides/demo.json --format webm --no-fragments
npm run export -- ~/slides/demo.json --format apb --output dist/demo.apb
```

- `pdf` is the default export and uses the browser renderer, so Mermaid, KaTeX, code highlighting, and theme styling stay aligned with the live deck
- `pptx` uses **native mode** by default: slides become real editable PowerPoint objects with theme colors and fonts, branding logo inset (with SVG rasterization when Chrome is available), LaTeX math rendering, editable text runs, bullet lists, images, callout shapes, code blocks, tables, and speaker notes. Font sizes scale proportionally to available space. Mermaid diagrams are rendered to PNG via headless Chrome and embedded as images
- `--pptx-mode=image` switches to the legacy screenshot mode where each slide is a full-slide PNG, useful when pixel-perfect fidelity to the browser render is more important than editability
- `html` creates a single self-contained offline HTML file with inlined CSS, local images, KaTeX fonts, Prism highlighting, keyboard navigation, and the responsive slide overview grid (speaker notes are stripped from the exported HTML)
- `mp4` / `webm` capture slide and fragment steps through headless Chrome and encode video with `ffmpeg`
- `zip` / `apb` bundle the presentation JSON and referenced local assets into a portable archive (same engine as `apb pack` / `npm run pack:deck`)
- `--output <path>` overrides the default destination next to the source JSON file
- `--chrome-path <path>` points the exporter at a non-standard Chrome or Edge binary

Video export options (for `--format mp4|webm`):

- `--fps <n>`: frames per second (default: `30`)
- `--slide-duration <sec>`: seconds per slide final step (default: `4`; overridden by per-slide `duration` in JSON)
- `--fragment-duration <sec>`: seconds per fragment step (default: `1.5`)
- `--transition-duration <sec>`: crossfade duration between slides; `0` disables (default: `0.4`)
- `--no-fragments`: skip step-by-step fragment reveals
- `--width <px>` / `--height <px>`: target video dimensions in pixels (rounded to even integers)
- `--ffmpeg-path <path>`: explicit path to the `ffmpeg` executable

The same commands (`validate`, `present`, `export`, `pack`, `shoot`) are available zero-clone through the `apb` CLI, for example
`bunx github:neuromechanist/agentic-presentation-builder#<release-tag> export ~/slides/demo.json --format pptx` (the new `pack`, `shoot`, and extended export formats require the `platform-v1` / `v0.2.0+` release).
See [Getting Started](getting-started.md#run-as-a-cli-no-clone).

Native PPTX limitations:

- Fragment animations are not yet mapped to PowerPoint entrance effects
- Native PPTX decks containing Mermaid diagrams require a Chrome binary (export fails without one)
- Custom theme fonts are not embedded

There is no native ODP writer yet. If you need OpenDocument Presentation output, export to `pptx` first and convert that file in LibreOffice.

## Keyboard shortcuts

- `,`: open settings
- `E`: toggle companion deck editor drawer
- `P`: toggle presentation mode
- `S`: open presenter view
- `O`: toggle slide overview thumbnail grid
- `F`: fullscreen
- `?`: keyboard shortcuts help
- `Esc`: toggle/close overview grid, close overlays, or exit pause states

## Query parameters

Useful runtime query parameters:

- `presentation=...`: JSON deck path
- `mode=presentation` or `mode=authoring`
- `role=audience` or `role=presenter`
- `warnings=visible` or `warnings=hidden`
