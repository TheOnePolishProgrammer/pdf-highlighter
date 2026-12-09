# PDF Highlighter for Obsidian

OpenStax-style highlighting for PDFs in your vault: select text, pick a color, add a note, and review everything in a **Highlights & notes** panel.

## Install

**From Obsidian:** Settings → Community plugins → Browse → search for **PDF Highlighter** → Install → Enable.

**By hand:**

1. Download `main.js`, `manifest.json` and `styles.css` from the latest [release](../../releases/latest).
2. In your vault, open the hidden folder `.obsidian/plugins/`, create a folder called `pdf-highlighter`, and put the three files in it.
3. In Obsidian: **Settings → Community plugins** → reload the plugin list → enable **PDF Highlighter**.

## Use

- **Highlight:** open any PDF and select text. A color bar appears; click a color. The sticky-note button highlights the text and opens a note box, and the copy button copies the text without highlighting it.
- **Edit:** click an existing highlight to change its color, write or edit a note (Ctrl/Cmd+Enter saves), copy it as a quote, or delete it. Highlights with notes show a note icon in the page margin.
- **Go to a page:** type in the page box in the toolbar and press Enter. It takes the book's printed page (e.g. "212" or "xiv") or a plain page number.
- **Table of contents:** the contents button at the left of the toolbar opens the PDF's chapters and sections. Click one to jump there; the arrows show subsections.
- **Review:** use the ribbon highlighter icon or the list button in the toolbar to open the side panel. Filter by color, search text and notes, and click any item to jump to it. Right-click an item to copy it as a quote or delete it.
- **Copy quote:** copies a block quote with the page number, a `[[link]]` to the PDF, and a ↗ link that reopens the PDF at that exact highlight. This is handy for pasting evidence into a paper.
- **Export:** the toolbar export button, or the command *Export highlights of current PDF to a note*, writes `<PDF name> – Highlights.md`, grouped by page. Re-exporting replaces that note, so write your own commentary in a separate note.

Page numbers use the PDF's printed page labels (e.g. "xiv", "212") when it has them, so citations match the book.

## Settings

- Open PDFs in the highlighter instead of Obsidian's built-in viewer (on by default)
- Export folder
- Highlight strength
- Rename and recolor the five colors (e.g. Yellow = thesis, Blue = definition, Pink = objection)

## Notes

- Highlights are stored in the plugin's `data.json` and not written into the PDF. They follow the PDF if you rename or move it inside Obsidian.
- Desktop only for now.

## Bugs & feedback

Found a bug or have an idea? [Open an issue](../../issues/new/choose) and pick **Bug report** or **Feature request**. You can also get there from inside Obsidian: **Settings → PDF Highlighter → Feedback**, or run the command *PDF Highlighter: Report a bug*. Bug reports opened from Obsidian come with your plugin and Obsidian versions already filled in.
