# Online Viewer

Try the presentation engine directly in your browser without installing anything.

**[Open the Viewer](https://neuromechanist.github.io/agentic-presentation-builder/viewer/){ .md-button .md-button--primary }**

## How to use

The viewer supports drag-and-drop, `.apb`/`.zip` packages, local folders, single JSON files, pasted JSON, and a built-in example gallery.

### Drag and drop

Drop any of the following directly onto the launcher drop zone:

- A packed **`.apb` or `.zip` presentation package**
- A single **`.json` presentation file**
- A **local folder** containing your deck JSON and relative assets

### Open a package or file

1. Open the viewer link above
2. Stay on the **Package / File** tab
3. Click **Open Package or JSON** and choose a `.apb`, `.zip`, or `.json` file
4. The viewer unpacks or parses the deck and renders it immediately

To bundle a deck JSON and all its local assets into a single portable archive, run:

```bash
apb pack deck.json --output deck.apb
```

You can also use `npm run pack:deck -- deck.json --output deck.apb`. Archive imports support decks up to 50 MB decompressed.

### Upload a folder

1. Click the **Folder** tab
2. Click **Choose Deck Folder** and pick the folder containing your JSON and assets
3. Relative image, background, and branding paths (`./images/photo.png`) are resolved against the selected JSON file inside that folder

If any relative assets cannot be found inside the dropped folder or package, the viewer shows a non-blocking warning banner listing the missing paths.

### Paste JSON

1. Click the **Paste JSON** tab
2. Paste your presentation JSON into the textarea
3. Click **Present**

This is the fastest way to preview a deck without assets. Works on any device with a modern browser.

### Browse the example gallery

Use the **Examples** tab (or the quick-launch cards below the tabs) to open curated sample decks shipped with the viewer, including demos for code blocks, tables, images, Markdown/LaTeX math, callouts, animations, and themes.

### Edit decks in the browser

Once a deck is open, press **`E`** (or click **Edit**) to open the Companion Deck Editor drawer:

- Update slide layouts, properties, and elements via the **Inspector** tab, or edit validated JSON directly in the **Raw JSON** tab
- Changes hot-reload into the live deck with undo/redo support
- Download the updated deck as a canonical **`.json`** file or a portable **`.apb`** package with all bundled assets preserved

### Open another deck

While viewing any presentation, open **Settings** (or press **`,`**) and click **Open Another Deck** to return to the launcher and release any imported object URLs.

!!! note "Image paths in hosted mode"
    When using **Paste JSON** or a single **JSON File**, relative image paths like `./images/photo.png` will not resolve because the viewer has no access to your local filesystem. Use absolute URLs (e.g., `https://example.com/photo.png`), pack the deck with `apb pack`, or use **Folder** / drag-and-drop import to bundle assets alongside the JSON.

## Minimal test deck

Copy and paste this into the viewer to verify it works:

```json
{
  "presentation": {
    "metadata": { "title": "Quick Test", "theme": "default" },
    "slides": [
      {
        "id": "s1",
        "layout": "title",
        "elements": [
          {
            "type": "text",
            "content": "# It works!",
            "style": { "fontSize": "xxl", "alignment": "center" },
            "position": { "area": "center" }
          }
        ]
      }
    ]
  }
}
```

## Keyboard shortcuts

Once a presentation is rendered:

- **Arrow keys** / **Space**: navigate slides
- **O** / **Escape**: responsive slide overview thumbnail grid
- **E**: companion deck editor drawer
- **,**: presentation settings (including **Open Another Deck**)
- **S**: presenter view (URL-backed decks only)
- **F**: fullscreen
