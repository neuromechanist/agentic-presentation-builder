# Agentic Presentation Builder

[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.20696484.svg)](https://doi.org/10.5281/zenodo.20696484)

LLM-friendly JSON-based presentation engine that renders beautiful, interactive presentations using Reveal.js.

## Vision

Enable AI agents and LLMs to create professional presentations by generating simple JSON files. The engine handles all the complexity of rendering, styling, animations, and interactivity.

## Quick Start

```bash
npm install
npm run dev
```

Then open `http://localhost:3000`.

**No install needed?** Try the [hosted online viewer](https://neuromechanist.github.io/agentic-presentation-builder/viewer/) -- paste JSON or upload a file and present directly from your browser.

The root page includes a deck loader:

- choose the folder that contains your presentation JSON and its assets
- pick the JSON file if the folder has more than one deck
- relative `image.src` and `slide.background` paths are resolved against that JSON file automatically

Built-in example:

```text
http://localhost:3000/?presentation=./examples/hello-world.json
```

If you want a URL-backed launch flow from the terminal, use the CLI:

```bash
npm run present -- ~/slides/demo.json
```

That prints a browser URL and keeps companion presenter/audience windows available.

### Run as a CLI (no clone, no npm publish)

The engine ships an `apb` command (see the `bin` field in `package.json`), so it can be run
straight from this repository with `bunx`/`npx`, pinned to a release tag for reproducibility:

```bash
# Validate a deck against the JSON schema
bunx github:neuromechanist/agentic-presentation-builder#<release-tag> validate deck.json --json

# Serve the deck on a local presentation server
bunx github:neuromechanist/agentic-presentation-builder#<release-tag> present deck.json --open

# Export the deck (pdf default; pptx, html, mp4, webm, zip, apb available)
bunx github:neuromechanist/agentic-presentation-builder#<release-tag> export deck.json --format pdf

# Pack a deck and its local assets into a portable .apb/.zip archive
bunx github:neuromechanist/agentic-presentation-builder#<release-tag> pack deck.json --output deck.apb

# Screenshot every slide at full HD for visual QC
bunx github:neuromechanist/agentic-presentation-builder#<release-tag> shoot deck.json --out ./qc
```

Replace `<release-tag>` with a published tag (for example `v0.2.0`; `pack`, `shoot`, and the
`html`/`mp4`/`webm`/`zip`/`apb` export formats require the `platform-v1` / `v0.2.0+` release).
`npx github:neuromechanist/agentic-presentation-builder#<release-tag> <command>` works the same way.
The five subcommands (`validate`, `present`, `export`, `pack`, `shoot`) share the same code
paths as the `npm run` / `bun run` scripts; `apb <command> --help` prints each command's full
option list. For repeated authoring, clone once and run `npm run validate|present|export|pack:deck|shoot`
to avoid re-resolving the git package on every call.

## Exporting

Export a deck directly from the terminal:

```bash
npm run export -- examples/hello-world.json
npm run export -- examples/hello-world.json --format pptx
npm run export -- examples/hello-world.json --format pptx --pptx-mode=image
npm run export -- examples/hello-world.json --format html
npm run export -- examples/hello-world.json --format mp4 --fps 30 --slide-duration 4
npm run export -- examples/hello-world.json --format webm --no-fragments
npm run export -- examples/hello-world.json --format apb
```

- `pdf` is the default format and preserves the rendered deck through headless Chrome print export
- `pptx` (default mode: **native**) converts each slide to real PowerPoint objects with theme colors and fonts, branding logo inset (including SVG rasterization when Chrome is available), LaTeX math rendering, editable text, bullets with nesting, images, callout shapes, code blocks, tables, and speaker notes. Mermaid diagrams are rendered to PNG via headless Chrome and embedded as images. Font sizes scale proportionally to available space so content does not overflow
- `--pptx-mode=image` falls back to the legacy screenshot-based export (one rendered PNG per slide)
- `html` builds a self-contained single-file offline HTML presentation with inlined styles, KaTeX fonts, Prism syntax highlighting, local images, and an interactive overview grid
- `mp4` / `webm` render slide and fragment timelines via headless Chrome and encode video with `ffmpeg` (supports `--fps`, `--slide-duration`, `--fragment-duration`, `--transition-duration`, `--no-fragments`, `--width`, `--height`, `--ffmpeg-path`, and per-slide `duration`)
- `zip` / `apb` bundle the deck JSON and referenced local assets into a portable archive (also available via `npm run pack:deck` / `apb pack`)
- `--output <path>` chooses the destination file
- `--chrome-path <path>` points to a non-standard Chrome or Edge binary

Native ODP export is not implemented yet. The practical path today is `JSON -> PPTX -> ODP` using LibreOffice or another office suite that imports PowerPoint decks.

**Limitations of native PPTX mode:**

- Reveal.js fragment animations are not yet mapped to PowerPoint entrance effects (planned for a future release)
- Mermaid diagrams require a Chrome-compatible browser for rendering; without one they appear as source code placeholders
- Custom theme fonts are not embedded in the PPTX; the viewer machine needs the fonts installed

## Documentation

This repository now ships a full MkDocs Material documentation site under [`docs/`](docs/).

```bash
# Preview the docs locally with uv
npm run docs:serve

# Build the docs site
npm run docs:build
```

Key pages:

- `docs/index.md` for the product overview
- `docs/getting-started.md` for first-run setup
- `docs/local-decks.md` for opening decks directly from your computer
- `docs/json-authoring.md` for the JSON contract and authoring patterns
- `docs/agent-workflow.md` for validation, warnings, audit, and browser automation
- `docs/presenting.md` for presentation, presenter, and audience modes
- `docs/schema-reference.md` for field-level reference

## Agent Workflow

Use the repository in two passes when an agent is iterating on a deck:

```bash
npm run validate -- examples/image-demo.json --json
```

This returns machine-readable schema errors and author warnings with `code`, `path`, `message`, and `suggestion`.

Then open the deck in a browser and read:

- `window.__presentationValidation` for the same validation payload available from the CLI
- `window.__presentationAudit` for rendered slide-fit findings
- `window.__presentationAgentReport` for both in one object

The browser audit contains per-slide `fitScore`, `fitSeverity`, `layoutFindings`, `authorWarnings`, and recommendations based on the actual rendered layout at presentation size.

## Features Overview

**7 Element Types:** [Text](#text-element) • [Bullets](#bullets-element) • [Images](#image-element) • [Mermaid Diagrams](#mermaid-diagram-element) • [Callouts](#callout-element) • [Code Blocks](#code-element) • [Tables](#table-element)

**Layouts:** [4 layout types](#slide-configuration) (single-column, two-column, title, blank) with flexible positioning

**Animations:** [Progressive reveal system](#animation-system) with 5 animation types + fragment ordering

**Transitions:** [5 slide transitions](#slide-configuration) (slide, fade, convex, concave, zoom)

**Themes:** [5 built-in + custom](#presentation-metadata) themes with colors and fonts

**Navigation & Authoring:** Keyboard, touch, responsive [overview grid](#navigation) (`Escape`/`O`), presenter view (`S`), companion editor (`E`)

## Minimal Example

Single slide presentation:

```json
{
  "presentation": {
    "metadata": {
      "title": "Hello World",
      "theme": "default"
    },
    "slides": [
      {
        "title": "Welcome",
        "layout": "title",
        "elements": [
          {
            "type": "text",
            "content": "# Hello World\nWelcome to Agentic Presentation Builder",
            "style": { "fontSize": "xxl", "alignment": "center" },
            "position": { "area": "center" }
          }
        ]
      }
    ]
  }
}
```

View it in one of two ways:

- open `http://localhost:3000` and use the local deck loader
- or use `http://localhost:3000/?presentation=./examples/your-file.json` for URL-backed decks

## Navigation

- **Arrow keys** / **Space**: Navigate slides
- **Escape** / **O**: Toggle the responsive slide overview thumbnail grid
- **E**: Toggle the companion deck editor drawer (inspector, raw JSON, undo/redo, `.json`/`.apb` download)
- **S**: Open presenter view (speaker notes are displayed only in Presenter View on URL-backed decks and are hidden, not access-controlled, on public views)
- **F**: Fullscreen
- **,**: Open settings panel

## Examples

- `examples/hello-world.json` - Minimal structure
- `examples/advanced-features-demo.json` - All features showcase

---

# Complete Schema Documentation

## Element Types Reference

### Text Element

```json
{
  "type": "text",
  "content": "# Heading\nThis is **bold** and *italic* text",
  "style": {
    "fontSize": "large",
    "alignment": "center",
    "color": "#1E293B",
    "fontWeight": "bold"
  },
  "position": {
    "area": "header",
    "order": 0
  },
  "animation": {
    "fragment": true,
    "type": "fade",
    "index": 0
  }
}
```

**Font Sizes:** `small`, `medium`, `large`, `xl`, `xxl`
**Alignment:** `left`, `center`, `right`, `justify`
**Font Weight:** `normal`, `bold`, `light`

### Bullets Element

```json
{
  "type": "bullets",
  "items": [
    {
      "text": "First reveal",
      "animation": { "fragment": true, "type": "fade", "index": 0 }
    },
    {
      "text": "Parent item",
      "animation": { "fragment": true, "type": "slide-up", "index": 1 },
      "children": ["Nested item 1", "Nested item 2"]
    }
  ],
  "bulletStyle": "disc",
  "style": { "fontSize": "medium" }
}
```

**Bullet Styles:** `disc`, `circle`, `square`, `number`, `none`
**Bullet Item Animation:** object items can also include `animation` for per-item fragments

### Image Element

```json
{
  "type": "image",
  "src": "./images/diagram.png",
  "alt": "System architecture diagram",
  "width": "50%",
  "height": "auto",
  "caption": "**Figure 1:** System Architecture",
  "position": { "area": "content" },
  "animation": { "fragment": true, "type": "zoom" }
}
```

**Width/Height:** Percentage (`50%`), pixels (`400px`), or `auto`

### Mermaid Diagram Element

```json
{
  "type": "mermaid",
  "diagram": "graph TD\n  A[Start] --> B[Process]\n  B --> C[End]",
  "theme": "default",
  "position": { "area": "content" }
}
```

**Themes:** `default`, `dark`, `forest`, `neutral`
**Diagram Types:** flowcharts, sequence, Gantt, git graphs, state diagrams

### Callout Element

```json
{
  "type": "callout",
  "calloutType": "tip",
  "title": "Pro Tip",
  "content": "Use **keyboard shortcuts** for faster navigation",
  "position": { "area": "content" },
  "animation": { "fragment": true, "type": "fade" }
}
```

**Types:** `tip` (green), `warning` (yellow), `important` (red), `note` (blue), `info` (gray)

### Code Element

```json
{
  "type": "code",
  "code": "function hello() {\n  console.log('Hello, World!');\n}",
  "language": "javascript",
  "caption": "example.js",
  "lineNumbers": true,
  "position": { "area": "content" }
}
```

**Languages:** `javascript`, `typescript`, `python`, `java`, `go`, `rust`, `html`, `css`, `json`

### Table Element

```json
{
  "type": "table",
  "headers": ["Name", "Age", "City"],
  "rows": [
    ["Alice", "30", "NYC"],
    ["Bob", "25", "LA"]
  ],
  "caption": "**Table 1:** User Data",
  "position": { "area": "content" }
}
```

## Slide Configuration

### Slide Properties

```json
{
  "id": "unique-slide-id",
  "title": "Slide Title (shown in overview)",
  "layout": "single-column",
  "background": "#F8FAFC",
  "transition": "fade",
  "duration": 6,
  "speakerNotes": "Remember to emphasize key points",
  "elements": [...]
}
```

**Layouts:**

- `single-column` - Standard vertical layout
- `two-column` - Side-by-side with left/right areas
- `title` - Centered content for title slides
- `blank` - Custom positioning

**Transitions:** `slide`, `fade`, `convex`, `concave`, `zoom`

**Position Areas:**

- `header`, `content`, `footer` (all layouts)
- `left`, `right` (two-column only)
- `center` (title layout)

## Presentation Metadata

```json
{
  "presentation": {
    "metadata": {
      "title": "Presentation Title",
      "author": "Author Name",
      "description": "Brief description",
      "theme": "default",
      "aspectRatio": "16:9",
      "controls": {
        "slideNumbers": true,
        "progress": true,
        "showNotes": false
      },
      "branding": {
        "logo": {
          "src": "./assets/logo.svg",
          "alt": "Organization logo",
          "position": "bottom-left",
          "size": "7%",
          "margin": "2%",
          "opacity": 1,
          "exclude": ["title"]
        }
      },
      "customTheme": {
        "colors": {
          "primary": "#2563EB",
          "background": "#FFFFFF",
          "text": "#1E293B",
          "accent": "#10B981"
        },
        "fonts": {
          "heading": "Inter, sans-serif",
          "body": "Inter, sans-serif"
        }
      }
    },
    "slides": [...]
  }
}
```

**Built-in Themes:** `default`, `light`, `dark`, `academic`, `minimal`
**Aspect Ratios:** `16:9`, `4:3`

## Animation System

### Progressive Reveal with Fragments

```json
{
  "elements": [
    {
      "type": "text",
      "content": "First (appears immediately)",
      "animation": { "fragment": false }
    },
    {
      "type": "bullets",
      "items": ["Second (appears on click)"],
      "animation": {
        "fragment": true,
        "type": "fade",
        "index": 0
      }
    },
    {
      "type": "text",
      "content": "Third (appears after bullets)",
      "animation": {
        "fragment": true,
        "type": "slide-up",
        "index": 1
      }
    }
  ]
}
```

**Supported Fragment Targets:**

- whole `text`, `bullets`, `image`, `mermaid`, `callout`, `code`, and `table` elements
- individual bullet items via object entries in `bullets.items`

**Animation Types:**

- `fade` - Fade in
- `slide-up` - Slide up from bottom
- `slide-down` - Slide down from top
- `zoom` - Zoom in
- `none` - No animation

**Fragment Rules:**

- `fragment: false` → appears immediately
- `fragment: true` → appears on click/space
- `index` controls order (0, 1, 2, ...)
- Multiple elements can share same index (appear together)
- `code`, `callout`, and individual bullet items support fragment animation

**Per-Item Bullet Example:**

```json
{
  "type": "bullets",
  "items": [
    { "text": "Step 1", "animation": { "fragment": true, "index": 0 } },
    { "text": "Step 2", "animation": { "fragment": true, "index": 1 } }
  ]
}
```

---

# Validation Guide

## Command-Line Validation

```bash
# Validate a specific file
node scripts/validate.js examples/your-presentation.json

# Or use npm command
npm run validate examples/your-presentation.json
```

## Common Validation Errors

**Missing Required Fields:**

```
Error: Missing required field: title
Fix: Add "title" to metadata
```

**Invalid Enum Value:**

```
Error: Invalid value. Must be one of: fade, slide, convex, concave, zoom
Fix: Use one of the allowed transition types
```

**Type Mismatch:**

```
Error: Expected boolean but got string
Fix: Change "slideNumbers": "true" to "slideNumbers": true
```

**Invalid Color Format:**

```
Error: Value does not match required format (e.g., hex color: #FFFFFF)
Fix: Use proper hex format: "#1E293B" not "blue"
```

## Validation Checklist

**Required Fields:**

- ✅ `presentation.metadata.title` exists
- ✅ `presentation.slides` array has ≥ 1 slide
- ✅ Each slide has `elements` array
- ✅ Each element has `type` and required fields

**Valid Values:**

- ✅ Theme: `default`, `light`, `dark`, `academic`, `minimal`
- ✅ Layout: `single-column`, `two-column`, `title`, `blank`
- ✅ Transition: `slide`, `fade`, `convex`, `concave`, `zoom`
- ✅ Colors: hex format `#RRGGBB` or `#RGB`
- ✅ Font sizes: `small`, `medium`, `large`, `xl`, `xxl`

**Element-Specific:**

- ✅ Text/Bullets: `content`/`items` not empty
- ✅ Image: `src` is valid path/URL
- ✅ Code: `code` not empty, `language` supported
- ✅ Table: `headers` and `rows` not empty
- ✅ Mermaid: `diagram` has valid syntax

**Animation:**

- ✅ Fragment indices are integers ≥ 0
- ✅ Animation type is valid

## Programmatic Validation

```javascript
import {
  validatePresentation,
  getValidationReport,
} from "./src/validator/index.js";

const presentation = {
  /* your JSON */
};

// Get validation result
const result = validatePresentation(presentation);
if (result.valid) {
  console.log("Valid!");
} else {
  console.error("Errors:", result.errors);
}

// Get human-readable report
console.log(getValidationReport(presentation));
```

**Schema Location:** `schema/presentation.schema.json` (JSON Schema Draft-07 with Ajv validation)

---

# Development

## Commands

```bash
npm install        # Install dependencies
npm run dev        # Start dev server (http://localhost:3000)
npm run build      # Build for production
npm run lint       # Lint src/ with ESLint 9
npm test           # Run tests
npm run validate   # Validate presentation file
npm run present    # Serve a deck on a local presentation server
npm run export     # Export a deck (pdf/pptx/html/mp4/webm/zip/apb)
npm run pack:deck  # Bundle a deck and local assets into .apb/.zip
npm run shoot      # Screenshot every slide for visual QC
```

The same `validate` / `present` / `export` / `pack` / `shoot` commands are exposed as the `apb` CLI for
`bunx`/`npx` use without a clone (see [Quick Start](#run-as-a-cli-no-clone-no-npm-publish)).
`bin/apb.js` dispatches to the `main()` exported from `scripts/{validate,present,export,pack,shoot}.js`,
so both invocation styles share one code path.

## Project Structure

```
agent-presentation/
├── src/
│   ├── editor/           # Companion deck editor drawer and state store
│   ├── export/           # PDF, native PPTX, standalone HTML, video, and .apb export
│   ├── parser/           # JSON to structured data
│   ├── renderer/         # Structured data to HTML
│   ├── validator/        # JSON schema validation
│   ├── utils/            # Markdown, theme, overview grid, archive, and CLI helpers
│   ├── app.js            # Client-side application
│   └── styles.css        # Custom styles
├── examples/             # Example presentations
├── schema/               # JSON schema definition
├── scripts/              # CLI entry points
├── bin/                  # apb CLI dispatcher
└── index.html            # HTML template
```

## Browser Support

- Chrome/Edge 90+
- Firefox 88+
- Safari 14+
- Mobile browsers with touch support

## Technologies

- **Reveal.js** - Presentation framework
- **Mermaid.js** - Diagram rendering
- **Prism.js** - Syntax highlighting
- **Marked.js** - Markdown parsing
- **Ajv** - JSON schema validation
- **Vite** - Build tool and dev server

## Contributing

This project follows atomic commit practices:

- Each commit = single logical change
- Clear, descriptive commit messages
- Test changes before committing
- See `.rules/git.md` for guidelines

## License

This project is licensed under the BSD 3-Clause License. See `LICENSE` for the full text.
