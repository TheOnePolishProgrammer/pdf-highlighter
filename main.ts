import {
  App,
  Events,
  FileView,
  ItemView,
  Menu,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  WorkspaceLeaf,
  ViewStateResult,
  apiVersion,
  debounce,
  loadPdfJs,
  normalizePath,
  setIcon,
} from "obsidian";

const VIEW_TYPE_PDF = "pdf-highlighter-view";
const VIEW_TYPE_LIST = "pdf-highlighter-list";

/* ------------------------------------------------------------------ */
/* Data model                                                          */
/* ------------------------------------------------------------------ */

/** A rectangle on a page, stored as fractions of the page size so it survives zooming. */
interface HRect {
  p: number; // 1-based page number
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Highlight {
  id: string;
  page: number; // first page the highlight touches
  label?: string; // printed page label (e.g. "xiv", "212") if the PDF defines one
  rects: HRect[];
  text: string;
  color: string; // ColorDef.id
  note: string;
  created: number;
}

interface ColorDef {
  id: string;
  name: string;
  hex: string;
}

interface PdfHighlighterSettings {
  colors: ColorDef[];
  openPdfsByDefault: boolean;
  exportFolder: string;
  opacity: number;
}

interface PluginData {
  settings: PdfHighlighterSettings;
  highlights: Record<string, Highlight[]>; // keyed by vault path of the PDF
}

interface Draft {
  page: number;
  rects: HRect[];
  text: string;
}

const DEFAULT_COLORS: ColorDef[] = [
  { id: "yellow", name: "Yellow", hex: "#ffd43b" },
  { id: "green", name: "Green", hex: "#8ce99a" },
  { id: "blue", name: "Blue", hex: "#74c0fc" },
  { id: "purple", name: "Purple", hex: "#c0a6f7" },
  { id: "pink", name: "Pink", hex: "#f9a8d4" },
];

const DEFAULT_SETTINGS: PdfHighlighterSettings = {
  colors: DEFAULT_COLORS,
  openPdfsByDefault: true,
  exportFolder: "",
  opacity: 0.55,
};

function uid(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function sortHighlights(hs: Highlight[]): Highlight[] {
  return [...hs].sort((a, b) => {
    const ra = a.rects[0];
    const rb = b.rects[0];
    return a.page - b.page || (ra?.y ?? 0) - (rb?.y ?? 0) || (ra?.x ?? 0) - (rb?.x ?? 0);
  });
}

function pageText(h: Highlight): string {
  return h.label && h.label !== String(h.page) ? `p. ${h.label}` : `p. ${h.page}`;
}

/** Merge the many small client rects a selection produces into one box per line. */
function mergeRects(rects: HRect[]): HRect[] {
  const sorted = [...rects].sort((a, b) => a.p - b.p || a.y - b.y || a.x - b.x);
  const out: HRect[] = [];
  for (const r of sorted) {
    const m = out.find((o) => {
      if (o.p !== r.p) return false;
      const overlap = Math.min(o.y + o.h, r.y + r.h) - Math.max(o.y, r.y);
      if (overlap < 0.5 * Math.min(o.h, r.h)) return false;
      const gap = 0.02;
      return r.x <= o.x + o.w + gap && r.x + r.w >= o.x - gap;
    });
    if (m) {
      const x1 = Math.min(m.x, r.x);
      const y1 = Math.min(m.y, r.y);
      const x2 = Math.max(m.x + m.w, r.x + r.w);
      const y2 = Math.max(m.y + m.h, r.y + r.h);
      m.x = x1;
      m.y = y1;
      m.w = x2 - x1;
      m.h = y2 - y1;
    } else {
      out.push({ ...r });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

export default class PdfHighlighterPlugin extends Plugin {
  data!: PluginData;
  events = new Events();
  activePdfPath: string | null = null;
  private saveSoon = debounce(() => void this.saveData(this.data), 400, true);

  async onload() {
    const loaded = ((await this.loadData()) ?? {}) as Partial<PluginData>;
    const ls = (loaded.settings ?? {}) as Partial<PdfHighlighterSettings>;
    this.data = {
      settings: {
        ...DEFAULT_SETTINGS,
        ...ls,
        colors: (ls.colors && ls.colors.length ? ls.colors : DEFAULT_COLORS).map((c) => ({ ...c })),
      },
      highlights: loaded.highlights ?? {},
    };
    this.applyCssVars();

    this.registerView(VIEW_TYPE_PDF, (leaf) => new PdfHighlighterView(leaf, this));
    this.registerView(VIEW_TYPE_LIST, (leaf) => new HighlightsListView(leaf, this));

    this.addRibbonIcon("highlighter", "PDF highlights & notes", () => this.activateListView());

    this.addCommand({
      id: "open-in-highlighter",
      name: "Open current PDF in highlighter",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "pdf") return false;
        if (!checking) void this.openInHighlighter(file);
        return true;
      },
    });
    this.addCommand({
      id: "show-highlights-panel",
      name: "Show highlights & notes panel",
      callback: () => this.activateListView(),
    });
    this.addCommand({
      id: "export-highlights",
      name: "Export highlights of current PDF to a note",
      checkCallback: (checking) => {
        const path = this.activePdfPath;
        if (!path) return false;
        if (!checking) void this.exportHighlights(path);
        return true;
      },
    });
    this.addCommand({
      id: "report-bug",
      name: "Report a bug",
      callback: () => openIssue(this, "bug_report.yml"),
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu: Menu, file) => {
        if (!(file instanceof TFile) || file.extension !== "pdf") return;
        menu.addItem((i) =>
          i
            .setTitle("Open in PDF highlighter")
            .setIcon("highlighter")
            .onClick(() => this.openInHighlighter(file))
        );
        menu.addItem((i) =>
          i
            .setTitle("Export PDF highlights to note")
            .setIcon("file-output")
            .onClick(() => this.exportHighlights(file.path))
        );
      })
    );

    // Swap Obsidian's built-in PDF viewer for ours when a PDF is opened.
    this.registerEvent(
      this.app.workspace.on("file-open", () => this.swapPdfLeavesSoon())
    );
    // Also catch PDF tabs restored at startup or already open when the plugin loads.
    this.registerEvent(this.app.workspace.on("layout-change", () => this.swapPdfLeavesSoon()));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.swapPdfLeavesSoon()));
    this.app.workspace.onLayoutReady(() => this.swapPdfLeavesSoon());

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf?.view instanceof PdfHighlighterView && leaf.view.file) {
          this.activePdfPath = leaf.view.file.path;
          this.events.trigger("active-pdf");
        }
      })
    );

    // Keep highlights attached when a PDF is renamed or moved.
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        const hs = this.data.highlights[oldPath];
        if (!hs) return;
        this.data.highlights[file.path] = hs;
        delete this.data.highlights[oldPath];
        if (this.activePdfPath === oldPath) this.activePdfPath = file.path;
        this.changed(file.path);
      })
    );

    // obsidian://pdf-highlight?file=...&id=...  → jump straight to a highlight
    this.registerObsidianProtocolHandler("pdf-highlight", (params) => {
      if (params.file) void this.reveal(params.file, params.id);
    });

    this.addSettingTab(new PdfHighlighterSettingTab(this.app, this));
  }

  onunload() {
    document.body.style.removeProperty("--pdfh-opacity");
    void this.saveData(this.data);
  }

  private swapQueued = false;

  /** Replace any loaded tab showing Obsidian's built-in PDF viewer with the highlighter view. */
  swapPdfLeavesSoon() {
    if (this.swapQueued) return;
    this.swapQueued = true;
    window.setTimeout(() => {
      this.swapQueued = false;
      if (!this.data.settings.openPdfsByDefault) return;
      const active = this.app.workspace.getMostRecentLeaf?.() ?? null;
      this.app.workspace.iterateAllLeaves((leaf) => {
        if ((leaf as unknown as { isDeferred?: boolean }).isDeferred) return;
        if (leaf.view.getViewType() !== "pdf") return;
        const v = leaf.view as unknown as { file?: TFile };
        const path = v.file?.path ?? (leaf.getViewState().state as { file?: string } | undefined)?.file;
        if (!path) return;
        void leaf.setViewState({ type: VIEW_TYPE_PDF, state: { file: path }, active: leaf === active });
      });
    }, 0);
  }

  /* ---------- data helpers ---------- */

  getHighlights(path: string): Highlight[] {
    return this.data.highlights[path] ?? [];
  }

  getHighlight(path: string, id: string): Highlight | undefined {
    return this.getHighlights(path).find((h) => h.id === id);
  }

  addHighlight(path: string, h: Highlight) {
    (this.data.highlights[path] ??= []).push(h);
    this.changed(path);
  }

  updateHighlight(path: string, id: string, patch: Partial<Highlight>) {
    const h = this.getHighlight(path, id);
    if (!h) return;
    Object.assign(h, patch);
    this.changed(path);
  }

  deleteHighlight(path: string, id: string) {
    const hs = this.getHighlights(path);
    const i = hs.findIndex((h) => h.id === id);
    if (i < 0) return;
    hs.splice(i, 1);
    if (!hs.length) delete this.data.highlights[path];
    this.changed(path);
  }

  changed(path: string) {
    this.saveSoon();
    this.events.trigger("changed", path);
  }

  async saveSettings() {
    await this.saveData(this.data);
    this.applyCssVars();
    this.events.trigger("refresh");
  }

  applyCssVars() {
    document.body.style.setProperty("--pdfh-opacity", String(this.data.settings.opacity));
  }

  color(id: string): ColorDef {
    return this.data.settings.colors.find((c) => c.id === id) ?? this.data.settings.colors[0];
  }

  highlightUri(path: string, id: string): string {
    const vault = encodeURIComponent(this.app.vault.getName());
    return `obsidian://pdf-highlight?vault=${vault}&file=${encodeURIComponent(path)}&id=${encodeURIComponent(id)}`;
  }

  /** A citation-ready Markdown block quote with a link back to the exact spot. */
  quoteMarkdown(path: string, h: Highlight): string {
    const name = (path.split("/").pop() ?? path).replace(/\.pdf$/i, "");
    let md = `> ${h.text}\n>\n> — [[${path}|${name}]], ${pageText(h)} · [↗](${this.highlightUri(path, h.id)})`;
    if (h.note) md += `\n\n${h.note}`;
    return md;
  }

  /* ---------- navigation ---------- */

  async openInHighlighter(file: TFile) {
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.setViewState({ type: VIEW_TYPE_PDF, state: { file: file.path }, active: true });
  }

  async reveal(path: string, id?: string) {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      new Notice(`PDF not found: ${path}`);
      return;
    }
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_PDF)) {
      const v = leaf.view as PdfHighlighterView;
      if (v.file?.path === path) {
        this.app.workspace.setActiveLeaf(leaf, { focus: true });
        if (id) v.jumpTo(id);
        return;
      }
    }
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.setViewState({ type: VIEW_TYPE_PDF, state: { file: path, highlightId: id }, active: true });
  }

  async activateListView() {
    let leaf: WorkspaceLeaf | null = this.app.workspace.getLeavesOfType(VIEW_TYPE_LIST)[0] ?? null;
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: VIEW_TYPE_LIST, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
  }

  /* ---------- export ---------- */

  async exportHighlights(path: string) {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return;
    const hs = sortHighlights(this.getHighlights(path));
    if (!hs.length) {
      new Notice("No highlights to export yet.");
      return;
    }

    const folder = this.data.settings.exportFolder.trim() || file.parent?.path || "";
    const cleanFolder = folder === "/" ? "" : folder;
    const notePath = normalizePath(`${cleanFolder ? cleanFolder + "/" : ""}${file.basename} – Highlights.md`);

    const lines: string[] = [
      "---",
      `source: "[[${path}]]"`,
      `exported: ${new Date().toISOString().slice(0, 10)}`,
      "---",
      "",
      `# Highlights: ${file.basename}`,
      "",
      `*${hs.length} highlight${hs.length === 1 ? "" : "s"} from [[${path}|${file.basename}]]. Re-exporting replaces this note.*`,
      "",
    ];
    let lastPage = -1;
    for (const h of hs) {
      if (h.page !== lastPage) {
        lines.push(`## ${pageText(h).replace("p. ", "Page ")}`, "");
        lastPage = h.page;
      }
      lines.push(`> ${h.text}`, ">", `> *${this.color(h.color).name}* · [open in PDF ↗](${this.highlightUri(path, h.id)})`, "");
      if (h.note) lines.push(`**Note:** ${h.note}`, "");
    }
    const content = lines.join("\n");

    if (cleanFolder && !this.app.vault.getAbstractFileByPath(cleanFolder)) {
      await this.app.vault.createFolder(cleanFolder);
    }
    const existing = this.app.vault.getAbstractFileByPath(notePath);
    let note: TFile;
    if (existing instanceof TFile) {
      await this.app.vault.modify(existing, content);
      note = existing;
    } else {
      note = await this.app.vault.create(notePath, content);
    }
    await this.app.workspace.getLeaf("tab").openFile(note);
    new Notice(`Exported ${hs.length} highlight${hs.length === 1 ? "" : "s"}.`);
  }
}

/* ------------------------------------------------------------------ */
/* PDF view                                                            */
/* ------------------------------------------------------------------ */

interface PageSlot {
  num: number;
  el: HTMLElement;
  canvasHost: HTMLElement;
  hlLayer: HTMLElement;
  textLayer: HTMLElement;
  w: number; // page size at scale 1
  h: number;
  renderedScale: number;
  rendering: boolean;
  renderTask: { cancel?: () => void } | null;
}

class PdfHighlighterView extends FileView {
  plugin: PdfHighlighterPlugin;
  // pdf.js objects are untyped here because Obsidian ships its own pdf.js build.
  private pdfjs: any = null;
  private doc: any = null;
  private pageLabels: string[] | null = null;
  private slots: PageSlot[] = [];
  private visible = new Set<number>();
  private observer: IntersectionObserver | null = null;
  private scale = 1;
  private fitWidth = true;
  private loadToken = 0;
  private ready = false;
  private pendingJump: string | null = null;
  private downAt: { x: number; y: number } | null = null;
  private popover: HTMLElement | null = null;
  private scrollRaf = 0;

  private outlineOpen = false;
  private outlineBuiltFor: any = null;

  private scroller!: HTMLElement;
  private pagesEl!: HTMLElement;
  private zoomLabel!: HTMLElement;
  private pageInput!: HTMLInputElement;
  private pageTotal!: HTMLElement;
  private outlineEl!: HTMLElement;
  private outlineList!: HTMLElement;
  private tocBtn!: HTMLElement;

  constructor(leaf: WorkspaceLeaf, plugin: PdfHighlighterPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = true;
    this.buildUi();
  }

  getViewType() {
    return VIEW_TYPE_PDF;
  }
  getDisplayText() {
    return this.file?.basename ?? "PDF highlighter";
  }
  getIcon() {
    return "highlighter";
  }
  canAcceptExtension(ext: string) {
    return ext === "pdf";
  }

  async setState(state: any, result: ViewStateResult): Promise<void> {
    if (state?.highlightId) this.pendingJump = state.highlightId;
    await super.setState(state, result);
    if (this.ready && this.pendingJump) {
      const id = this.pendingJump;
      this.pendingJump = null;
      this.jumpTo(id);
    }
  }

  /* ---------- UI scaffold ---------- */

  private buildUi() {
    const root = this.contentEl;
    root.empty();
    root.addClass("pdfh-view");

    const tb = root.createDiv("pdfh-toolbar");
    const btn = (icon: string, label: string, fn: () => void) => {
      const b = tb.createEl("button", { cls: ["clickable-icon", "pdfh-btn"], attr: { "aria-label": label } });
      setIcon(b, icon);
      b.onclick = fn;
      return b;
    };
    this.tocBtn = btn("list-tree", "Table of contents", () => void this.toggleOutline());
    btn("zoom-out", "Zoom out", () => this.zoomBy(1 / 1.15));
    this.zoomLabel = tb.createSpan({ cls: "pdfh-zoom-label", text: "100%" });
    btn("zoom-in", "Zoom in", () => this.zoomBy(1.15));
    btn("move-horizontal", "Fit width", () => {
      this.fitWidth = true;
      this.relayout();
    });
    tb.createDiv("pdfh-spacer");
    this.buildPageBox(tb);
    tb.createDiv("pdfh-spacer");
    btn("list", "Highlights & notes", () => this.plugin.activateListView());
    btn("file-output", "Export highlights to note", () => {
      if (this.file) void this.plugin.exportHighlights(this.file.path);
    });

    const body = root.createDiv("pdfh-body");
    this.outlineEl = body.createDiv("pdfh-outline");
    const oh = this.outlineEl.createDiv("pdfh-outline-head");
    oh.createSpan({ cls: "pdfh-outline-heading", text: "Contents" });
    const close = oh.createEl("button", { cls: ["clickable-icon", "pdfh-btn"], attr: { "aria-label": "Close table of contents" } });
    setIcon(close, "x");
    close.onclick = () => void this.toggleOutline(false);
    this.outlineList = this.outlineEl.createDiv("pdfh-outline-list");

    this.scroller = body.createDiv("pdfh-scroller");
    this.pagesEl = this.scroller.createDiv("pdfh-pages");

    this.registerDomEvent(this.scroller, "mousedown", (e) => {
      this.downAt = { x: e.clientX, y: e.clientY };
      if (this.popover && !this.popover.contains(e.target as Node)) this.closePopover();
    });
    this.registerDomEvent(this.scroller, "mouseup", (e) => this.onMouseUp(e));
    this.registerDomEvent(this.scroller, "scroll", () => this.onScroll());
    this.registerDomEvent(root, "keydown", (e) => {
      if (e.key === "Escape") this.closePopover();
    });

    const onResize = debounce(() => {
      if (this.fitWidth) this.relayout();
    }, 150, true);
    const ro = new ResizeObserver(() => onResize());
    ro.observe(this.scroller);
    this.register(() => ro.disconnect());

    this.registerEvent(
      this.plugin.events.on("changed", (path: unknown) => {
        if (this.file && this.file.path === path) this.renderAllHighlights();
      })
    );
    this.registerEvent(this.plugin.events.on("refresh", () => this.renderAllHighlights()));
  }

  /* ---------- loading ---------- */

  async onLoadFile(file: TFile): Promise<void> {
    const token = ++this.loadToken;
    this.ready = false;
    this.closePopover();
    this.teardownDoc();
    this.pagesEl.empty();
    this.pagesEl.createDiv({ cls: "pdfh-loading", text: "Loading PDF…" });

    try {
      this.pdfjs ??= await loadPdfJs();
      const data = new Uint8Array(await this.app.vault.readBinary(file));
      const doc = await this.pdfjs.getDocument({ data }).promise;
      if (token !== this.loadToken) {
        void doc.destroy();
        return;
      }
      this.doc = doc;
      this.pageLabels = await doc.getPageLabels().catch(() => null);

      const first = await doc.getPage(1);
      const vp = first.getViewport({ scale: 1 });
      this.pagesEl.empty();
      this.slots = [];
      for (let i = 1; i <= doc.numPages; i++) this.slots.push(this.createSlot(i, vp.width, vp.height));

      this.ready = true;
      this.plugin.activePdfPath = file.path;
      this.plugin.events.trigger("active-pdf");
      this.relayout();
      this.renderAllHighlights();
      this.setupObserver();
      this.onScroll();
      if (this.outlineOpen) void this.buildOutline();

      if (this.pendingJump) {
        const id = this.pendingJump;
        this.pendingJump = null;
        window.setTimeout(() => this.jumpTo(id), 50);
      }
    } catch (e: any) {
      console.error("PDF Highlighter: failed to open", e);
      this.pagesEl.empty();
      this.pagesEl.createDiv({ cls: "pdfh-loading", text: `Could not open this PDF: ${e?.message ?? e}` });
    }
  }

  async onUnloadFile(_file: TFile): Promise<void> {
    this.loadToken++;
    this.ready = false;
    this.closePopover();
    this.teardownDoc();
    this.pagesEl.empty();
    this.slots = [];
  }

  async onClose() {
    this.loadToken++;
    this.teardownDoc();
  }

  private teardownDoc() {
    this.observer?.disconnect();
    this.observer = null;
    this.visible.clear();
    for (const s of this.slots) s.renderTask?.cancel?.();
    this.outlineBuiltFor = null;
    this.outlineList?.empty();
    this.currentPage = 0;
    if (this.doc) {
      void this.doc.destroy();
      this.doc = null;
    }
  }

  private createSlot(num: number, w: number, h: number): PageSlot {
    const el = this.pagesEl.createDiv({ cls: "pdfh-page", attr: { "data-page": String(num) } });
    const canvasHost = el.createDiv("pdfh-canvas-host");
    const hlLayer = el.createDiv("pdfh-hl-layer");
    const textLayer = el.createDiv({ cls: ["pdfh-text-layer", "textLayer"] });
    return { num, el, canvasHost, hlLayer, textLayer, w, h, renderedScale: 0, rendering: false, renderTask: null };
  }

  /* ---------- layout & rendering ---------- */

  private topOf(el: HTMLElement): number {
    return this.pagesEl.offsetTop + el.offsetTop;
  }

  private currentSlot(): PageSlot | null {
    const y = this.scroller.scrollTop + this.scroller.clientHeight / 3;
    for (const s of this.slots) {
      const top = this.topOf(s.el);
      if (y < top + s.el.offsetHeight + 8) return s;
    }
    return this.slots[this.slots.length - 1] ?? null;
  }

  private sizeSlot(s: PageSlot) {
    s.el.style.width = `${s.w * this.scale}px`;
    s.el.style.height = `${s.h * this.scale}px`;
  }

  private relayout() {
    if (!this.doc || !this.slots.length) return;
    // Remember where we are so zooming keeps the reader's place.
    const anchorSlot = this.slots.length ? this.currentSlotAtTop() : null;
    const anchorFrac = anchorSlot
      ? (this.scroller.scrollTop - this.topOf(anchorSlot.el)) / Math.max(1, anchorSlot.el.offsetHeight)
      : 0;

    if (this.fitWidth) {
      const avail = this.scroller.clientWidth - 48;
      if (avail > 50) this.scale = clamp(avail / this.slots[0].w, 0.25, 5);
    }
    this.zoomLabel.setText(`${Math.round(this.scale * 100)}%`);
    for (const s of this.slots) this.sizeSlot(s);

    if (anchorSlot) this.scroller.scrollTop = this.topOf(anchorSlot.el) + anchorFrac * anchorSlot.el.offsetHeight;
    this.renderVisible();
  }

  private currentSlotAtTop(): PageSlot | null {
    const y = this.scroller.scrollTop;
    for (const s of this.slots) {
      if (y < this.topOf(s.el) + s.el.offsetHeight) return s;
    }
    return null;
  }

  private zoomBy(f: number) {
    this.fitWidth = false;
    this.scale = clamp(this.scale * f, 0.25, 5);
    this.relayout();
  }

  private setupObserver() {
    this.observer?.disconnect();
    this.visible.clear();
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const en of entries) {
          const num = Number((en.target as HTMLElement).dataset.page);
          const s = this.slots[num - 1];
          if (!s) continue;
          if (en.isIntersecting) {
            this.visible.add(num);
            if (s.renderedScale !== this.scale) void this.renderSlot(s);
          } else {
            this.visible.delete(num);
            this.freeSlot(s);
          }
        }
      },
      { root: this.scroller, rootMargin: "800px 0px" }
    );
    for (const s of this.slots) this.observer.observe(s.el);
  }

  private renderVisible() {
    for (const n of this.visible) {
      const s = this.slots[n - 1];
      if (s && s.renderedScale !== this.scale) void this.renderSlot(s);
    }
  }

  private freeSlot(s: PageSlot) {
    s.renderTask?.cancel?.();
    s.canvasHost.empty();
    s.textLayer.empty();
    s.renderedScale = 0;
  }

  private async renderSlot(s: PageSlot) {
    if (!this.doc || s.rendering) return;
    const token = this.loadToken;
    const scale = this.scale;
    s.rendering = true;
    try {
      const page = await this.doc.getPage(s.num);
      const base = page.getViewport({ scale: 1 });
      if (Math.abs(base.width - s.w) > 0.5 || Math.abs(base.height - s.h) > 0.5) {
        s.w = base.width;
        s.h = base.height;
        this.sizeSlot(s);
      }
      const vp = page.getViewport({ scale });
      const ratio = window.devicePixelRatio || 1;
      const canvas = createEl("canvas", { cls: "pdfh-canvas" });
      canvas.width = Math.floor(vp.width * ratio);
      canvas.height = Math.floor(vp.height * ratio);
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const task = page.render({
        canvasContext: ctx,
        viewport: vp,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
      });
      s.renderTask = task;
      await task.promise;
      if (token !== this.loadToken || scale !== this.scale || !this.visible.has(s.num)) return;

      s.canvasHost.empty();
      s.canvasHost.appendChild(canvas);
      await this.renderTextLayer(page, vp, s);
      s.renderedScale = scale;
    } catch (e: any) {
      if (e?.name !== "RenderingCancelledException") console.error("PDF Highlighter: render failed", e);
    } finally {
      s.rendering = false;
      s.renderTask = null;
    }
    if (token === this.loadToken && this.visible.has(s.num) && s.renderedScale !== this.scale) void this.renderSlot(s);
  }

  /** Builds the invisible, selectable text layer. Handles both older and newer pdf.js APIs. */
  private async renderTextLayer(page: any, vp: any, s: PageSlot) {
    const tl = s.textLayer;
    tl.empty();
    tl.style.setProperty("--scale-factor", String(vp.scale));
    tl.style.setProperty("--total-scale-factor", String(vp.scale));
    const textContent = await page.getTextContent();
    const lib = this.pdfjs;
    if (typeof lib.TextLayer === "function") {
      const layer = new lib.TextLayer({ textContentSource: textContent, container: tl, viewport: vp });
      await layer.render();
    } else if (typeof lib.renderTextLayer === "function") {
      const task = lib.renderTextLayer({
        textContentSource: textContent,
        textContent,
        container: tl,
        viewport: vp,
        textDivs: [],
      });
      await (task?.promise ?? task);
    }
    tl.createDiv("endOfContent");
  }

  /* ---------- highlights ---------- */

  private renderAllHighlights() {
    if (!this.file) return;
    const byPage = new Map<number, { h: Highlight; r: HRect; first: boolean }[]>();
    for (const h of this.plugin.getHighlights(this.file.path)) {
      h.rects.forEach((r, i) => {
        const arr = byPage.get(r.p) ?? [];
        arr.push({ h, r, first: i === 0 });
        byPage.set(r.p, arr);
      });
    }
    for (const s of this.slots) {
      s.hlLayer.empty();
      for (const { h, r, first } of byPage.get(s.num) ?? []) {
        const hex = this.plugin.color(h.color).hex;
        const d = s.hlLayer.createDiv({ cls: "pdfh-hl", attr: { "data-id": h.id } });
        d.style.left = `${r.x * 100}%`;
        d.style.top = `${r.y * 100}%`;
        d.style.width = `${r.w * 100}%`;
        d.style.height = `${r.h * 100}%`;
        d.style.backgroundColor = hex;
        if (first && h.note) {
          const m = s.hlLayer.createDiv({ cls: "pdfh-note-marker", attr: { "aria-label": h.note } });
          m.style.top = `${r.y * 100}%`;
          m.style.color = hex;
          setIcon(m, "sticky-note");
          m.addEventListener("click", (e) => {
            e.stopPropagation();
            this.showEditPopover(h.id, e.clientX, e.clientY);
          });
        }
      }
    }
  }

  jumpTo(id: string) {
    if (!this.ready || !this.file) {
      this.pendingJump = id;
      return;
    }
    const h = this.plugin.getHighlight(this.file.path, id);
    if (!h) return;
    const r = h.rects[0];
    const s = r ? this.slots[r.p - 1] : undefined;
    if (!r || !s) return;
    const y = this.topOf(s.el) + r.y * s.el.offsetHeight - this.scroller.clientHeight / 3;
    this.scroller.scrollTo({ top: Math.max(0, y), behavior: "smooth" });
    window.setTimeout(() => {
      this.pagesEl.querySelectorAll(`.pdfh-hl[data-id="${CSS.escape(id)}"]`).forEach((el) => {
        el.addClass("pdfh-flash");
        window.setTimeout(() => el.removeClass("pdfh-flash"), 1600);
      });
    }, 350);
  }

  private onScroll() {
    if (this.scrollRaf) return;
    this.scrollRaf = requestAnimationFrame(() => {
      this.scrollRaf = 0;
      this.paintPageBox();
    });
  }

  /* ---------- page box (type a page number or a printed label like "xiv") ---------- */

  private currentPage = 0;

  private buildPageBox(tb: HTMLElement) {
    const box = tb.createDiv("pdfh-page-box");
    box.createSpan({ cls: "pdfh-page-word", text: "Page" });
    this.pageInput = box.createEl("input", {
      cls: "pdfh-page-input",
      attr: { type: "text", "aria-label": "Go to page (number or printed page label)", spellcheck: "false" },
    });
    this.pageTotal = box.createSpan("pdfh-page-total");
    this.pageInput.addEventListener("focus", () => this.pageInput.select());
    this.pageInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        if (this.goToPageInput(this.pageInput.value)) this.pageInput.blur();
        else {
          this.pageInput.addClass("is-invalid");
          window.setTimeout(() => this.pageInput.removeClass("is-invalid"), 700);
          this.pageInput.select();
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.pageInput.blur();
      }
    });
    this.pageInput.addEventListener("blur", () => this.paintPageBox(true));
  }

  private paintPageBox(force = false) {
    if (!this.pageInput) return;
    const s = this.doc ? this.currentSlot() : null;
    if (!s || !this.doc) {
      this.pageInput.value = "";
      this.pageTotal.setText("");
      this.currentPage = 0;
      return;
    }
    if (!force && s.num === this.currentPage) return;
    this.currentPage = s.num;
    const label = this.pageLabels?.[s.num - 1];
    const hasLabel = !!label && label !== String(s.num);
    if (document.activeElement !== this.pageInput) this.pageInput.value = hasLabel ? label! : String(s.num);
    this.pageTotal.setText(hasLabel ? `(${s.num} of ${this.doc.numPages})` : `of ${this.doc.numPages}`);
  }

  /** A printed page label wins (so "212" finds the book's page 212); otherwise a plain page number. */
  private goToPageInput(raw: string): boolean {
    const v = raw.trim();
    if (!v || !this.doc) return false;
    let n = -1;
    if (this.pageLabels) {
      const i = this.pageLabels.findIndex((l) => !!l && l.toLowerCase() === v.toLowerCase());
      if (i >= 0) n = i + 1;
    }
    if (n < 0 && /^\d+$/.test(v)) n = parseInt(v, 10);
    if (n < 1 || n > this.slots.length) return false;
    this.scrollToPage(n, 0);
    return true;
  }

  /** frac: how far down the page (0 = top, 1 = bottom). */
  private scrollToPage(n: number, frac: number) {
    const s = this.slots[n - 1];
    if (!s) return;
    this.scroller.scrollTop = Math.max(0, this.topOf(s.el) + frac * s.el.offsetHeight - 8);
    this.onScroll();
  }

  /* ---------- table of contents (the PDF's outline / bookmarks) ---------- */

  private async toggleOutline(force?: boolean) {
    this.outlineOpen = force ?? !this.outlineOpen;
    this.outlineEl.toggleClass("is-open", this.outlineOpen);
    this.tocBtn.toggleClass("is-active", this.outlineOpen);
    if (this.outlineOpen) await this.buildOutline();
  }

  private async buildOutline() {
    const doc = this.doc;
    if (!doc || this.outlineBuiltFor === doc) return;
    this.outlineBuiltFor = doc;
    const list = this.outlineList;
    list.empty();
    let items: any[] | null = null;
    try {
      items = await doc.getOutline();
    } catch (e) {
      items = null;
    }
    if (doc !== this.doc) return;
    list.empty();
    if (!items || !items.length) {
      list.createDiv({ cls: "pdfh-outline-empty", text: "This PDF has no table of contents. Use the page box above to jump to a page." });
      return;
    }
    this.addOutlineItems(list, items, 0);
  }

  private addOutlineItems(parent: HTMLElement, items: any[], depth: number) {
    for (const it of items) {
      const row = parent.createDiv("pdfh-outline-item");
      const line = row.createDiv("pdfh-outline-line");
      line.style.setProperty("--pdfh-depth", String(depth));
      const twisty = line.createSpan("pdfh-outline-twisty");
      line.createSpan({ cls: "pdfh-outline-title", text: String(it.title || "").trim() || "(untitled)" });
      const kids: any[] | null = it.items && it.items.length ? it.items : null;
      let childEl: HTMLElement | null = null;
      const setOpen = (open: boolean) => {
        if (!kids) return;
        if (open && !childEl) {
          childEl = row.createDiv("pdfh-outline-children");
          this.addOutlineItems(childEl, kids, depth + 1);
        }
        row.toggleClass("is-open", open);
      };
      if (kids) {
        setIcon(twisty, "chevron-right");
        twisty.setAttr("aria-label", "Show or hide subsections");
        twisty.addEventListener("click", (e) => {
          e.stopPropagation();
          setOpen(!row.hasClass("is-open"));
        });
      }
      line.addEventListener("click", () => {
        this.outlineList.querySelectorAll(".pdfh-outline-line.is-current").forEach((el) => el.removeClass("is-current"));
        line.addClass("is-current");
        if (it.dest) void this.goToDest(it.dest);
        else if (it.url) window.open(it.url);
        else if (kids) setOpen(!row.hasClass("is-open"));
      });
    }
  }

  /** Scrolls to a pdf.js destination: a named destination or an explicit [pageRef, {name}, …] array. */
  private async goToDest(dest: any) {
    const doc = this.doc;
    if (!doc || !dest) return;
    try {
      const explicit = typeof dest === "string" ? await doc.getDestination(dest) : dest;
      if (!Array.isArray(explicit) || !explicit.length) return;
      const ref = explicit[0];
      const index: number = typeof ref === "number" ? ref : await doc.getPageIndex(ref);
      if (doc !== this.doc || !this.slots[index]) return;
      const kind = explicit[1]?.name;
      let top: unknown = null;
      if (kind === "XYZ") top = explicit[3];
      else if (kind === "FitH" || kind === "FitBH") top = explicit[2];
      else if (kind === "FitR") top = explicit[5];
      let frac = 0;
      if (typeof top === "number") {
        const page = await doc.getPage(index + 1);
        const vp = page.getViewport({ scale: 1 });
        const pt = vp.convertToViewportPoint(0, top);
        frac = clamp(pt[1] / vp.height, 0, 1);
      }
      this.scrollToPage(index + 1, frac);
    } catch (e) {
      console.error("PDF Highlighter: could not follow table of contents link", e);
    }
  }

  /* ---------- selection & clicks ---------- */

  private onMouseUp(e: MouseEvent) {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (this.popover && this.popover.contains(target)) return;
    if (target.closest(".pdfh-note-marker")) return;

    window.setTimeout(() => {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.anchorNode && this.pagesEl.contains(sel.anchorNode)) {
        const draft = this.captureSelection(sel);
        if (draft) {
          const pt = this.clientPointBelow(draft.rects[draft.rects.length - 1]);
          if (pt) this.showCreatePopover(draft, pt.x, pt.y);
        }
        return;
      }
      if (this.downAt && Math.hypot(e.clientX - this.downAt.x, e.clientY - this.downAt.y) > 4) return;
      const hit = this.hitTest(e.clientX, e.clientY);
      if (hit) this.showEditPopover(hit.id, e.clientX, e.clientY);
    }, 10);
  }

  private clientPointBelow(r: HRect): { x: number; y: number } | null {
    const s = this.slots[r.p - 1];
    if (!s) return null;
    const box = s.el.getBoundingClientRect();
    return { x: box.left + (r.x + r.w / 2) * box.width, y: box.top + (r.y + r.h) * box.height };
  }

  private captureSelection(sel: Selection): Draft | null {
    const text = sel.toString().replace(/\s+/g, " ").trim();
    if (!text) return null;
    const range = sel.getRangeAt(0);
    const boxes = [...this.visible].map((n) => ({ s: this.slots[n - 1], box: this.slots[n - 1].el.getBoundingClientRect() }));

    const rects: HRect[] = [];
    for (const r of Array.from(range.getClientRects())) {
      if (r.width < 0.5 || r.height < 0.5) continue;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const pb = boxes.find((b) => cx >= b.box.left && cx <= b.box.right && cy >= b.box.top && cy <= b.box.bottom);
      if (!pb) continue;
      if (r.height > pb.box.height * 0.2) continue; // skip container boxes, keep text lines
      const left = Math.max(r.left, pb.box.left);
      const right = Math.min(r.right, pb.box.right);
      const top = Math.max(r.top, pb.box.top);
      const bottom = Math.min(r.bottom, pb.box.bottom);
      rects.push({
        p: pb.s.num,
        x: (left - pb.box.left) / pb.box.width,
        y: (top - pb.box.top) / pb.box.height,
        w: (right - left) / pb.box.width,
        h: (bottom - top) / pb.box.height,
      });
    }
    const merged = mergeRects(rects);
    if (!merged.length) return null;
    return { text, rects: merged, page: merged[0].p };
  }

  private hitTest(clientX: number, clientY: number): Highlight | null {
    if (!this.file) return null;
    const hs = this.plugin.getHighlights(this.file.path);
    for (const n of this.visible) {
      const s = this.slots[n - 1];
      const box = s.el.getBoundingClientRect();
      if (clientX < box.left || clientX > box.right || clientY < box.top || clientY > box.bottom) continue;
      const nx = (clientX - box.left) / box.width;
      const ny = (clientY - box.top) / box.height;
      for (let i = hs.length - 1; i >= 0; i--) {
        const h = hs[i];
        if (h.rects.some((r) => r.p === n && nx >= r.x && nx <= r.x + r.w && ny >= r.y && ny <= r.y + r.h)) return h;
      }
    }
    return null;
  }

  private commitDraft(draft: Draft, color: string): Highlight | null {
    if (!this.file) return null;
    const h: Highlight = {
      id: uid(),
      page: draft.page,
      label: this.pageLabels?.[draft.page - 1] || undefined,
      rects: draft.rects,
      text: draft.text,
      color,
      note: "",
      created: Date.now(),
    };
    this.plugin.addHighlight(this.file.path, h);
    window.getSelection()?.removeAllRanges();
    return h;
  }

  /* ---------- popovers ---------- */

  private closePopover() {
    this.popover?.remove();
    this.popover = null;
  }

  private newPopover(): HTMLElement {
    this.closePopover();
    const pop = this.pagesEl.createDiv("pdfh-popover");
    // Keep the text selection alive while clicking popover buttons.
    pop.addEventListener("mousedown", (e) => {
      if (!(e.target instanceof HTMLTextAreaElement)) e.preventDefault();
    });
    this.popover = pop;
    return pop;
  }

  private placePopover(pop: HTMLElement, clientX: number, clientY: number) {
    const base = this.pagesEl.getBoundingClientRect();
    const view = this.scroller.getBoundingClientRect();
    const w = pop.offsetWidth;
    let left = clientX - base.left - w / 2;
    left = clamp(left, view.left - base.left + 8, view.right - base.left - w - 8);
    pop.style.left = `${left}px`;
    pop.style.top = `${clientY - base.top + 10}px`;
  }

  private swatches(parent: HTMLElement, active: string | null, onPick: (id: string) => void) {
    const row = parent.createDiv("pdfh-swatches");
    for (const c of this.plugin.data.settings.colors) {
      const b = row.createEl("button", {
        cls: ["pdfh-swatch", c.id === active ? "is-active" : ""].filter(Boolean),
        attr: { "aria-label": c.name },
      });
      b.style.backgroundColor = c.hex;
      b.onclick = () => {
        row.querySelectorAll(".pdfh-swatch").forEach((el) => el.removeClass("is-active"));
        b.addClass("is-active");
        onPick(c.id);
      };
    }
    return row;
  }

  private showCreatePopover(draft: Draft, x: number, y: number) {
    const pop = this.newPopover();
    const row = this.swatches(pop, null, (color) => {
      this.commitDraft(draft, color);
      this.closePopover();
    });
    const noteBtn = row.createEl("button", { cls: ["clickable-icon", "pdfh-mini"], attr: { "aria-label": "Highlight and add note" } });
    setIcon(noteBtn, "sticky-note");
    noteBtn.onclick = () => {
      const h = this.commitDraft(draft, this.plugin.data.settings.colors[0].id);
      if (h) this.showEditPopover(h.id, x, y - 10, true);
    };
    const copyBtn = row.createEl("button", { cls: ["clickable-icon", "pdfh-mini"], attr: { "aria-label": "Copy text" } });
    setIcon(copyBtn, "copy");
    copyBtn.onclick = () => {
      void navigator.clipboard.writeText(draft.text);
      new Notice("Copied");
      this.closePopover();
    };
    this.placePopover(pop, x, y);
  }

  private showEditPopover(id: string, x: number, y: number, focusNote = false) {
    const file = this.file;
    if (!file) return;
    const h = this.plugin.getHighlight(file.path, id);
    if (!h) return;
    const pop = this.newPopover();
    this.swatches(pop, h.color, (color) => this.plugin.updateHighlight(file.path, id, { color }));

    const ta = pop.createEl("textarea", { cls: "pdfh-note-input", attr: { placeholder: "Add a note…", rows: "3" } });
    ta.value = h.note;
    const save = () => {
      this.plugin.updateHighlight(file.path, id, { note: ta.value.trim() });
      this.closePopover();
    };
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        save();
      }
    });

    const actions = pop.createDiv("pdfh-actions");
    const del = actions.createEl("button", { text: "Delete", cls: "mod-warning" });
    del.onclick = () => {
      this.plugin.deleteHighlight(file.path, id);
      this.closePopover();
    };
    const copy = actions.createEl("button", { text: "Copy quote" });
    copy.onclick = () => {
      const cur = this.plugin.getHighlight(file.path, id);
      if (!cur) return;
      void navigator.clipboard.writeText(this.plugin.quoteMarkdown(file.path, { ...cur, note: ta.value.trim() }));
      new Notice("Quote copied with link back to the PDF");
    };
    const saveBtn = actions.createEl("button", { text: "Save note", cls: "mod-cta" });
    saveBtn.onclick = save;

    this.placePopover(pop, x, y);
    if (focusNote) window.setTimeout(() => ta.focus(), 0);
  }
}

/* ------------------------------------------------------------------ */
/* Highlights & notes side panel                                       */
/* ------------------------------------------------------------------ */

class HighlightsListView extends ItemView {
  plugin: PdfHighlighterPlugin;
  private colorFilter = new Set<string>();
  private query = "";
  private headerEl!: HTMLElement;
  private listEl!: HTMLElement;

  constructor(leaf: WorkspaceLeaf, plugin: PdfHighlighterPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() {
    return VIEW_TYPE_LIST;
  }
  getDisplayText() {
    return "PDF highlights & notes";
  }
  getIcon() {
    return "highlighter";
  }

  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass("pdfh-list-view");
    this.headerEl = this.contentEl.createDiv("pdfh-list-header");
    this.listEl = this.contentEl.createDiv("pdfh-list");
    const refresh = () => this.refresh();
    this.registerEvent(this.plugin.events.on("changed", refresh));
    this.registerEvent(this.plugin.events.on("active-pdf", refresh));
    this.registerEvent(this.plugin.events.on("refresh", refresh));
    this.refresh();
  }

  private refresh() {
    this.renderHeader();
    this.renderList();
  }

  private renderHeader() {
    const path = this.plugin.activePdfPath;
    const h = this.headerEl;
    h.empty();
    if (!path) {
      h.createDiv({ cls: "pdfh-list-title", text: "No PDF open" });
      return;
    }
    const hs = this.plugin.getHighlights(path);
    const titleRow = h.createDiv("pdfh-title-row");
    titleRow.createDiv({ cls: "pdfh-list-title", text: (path.split("/").pop() ?? path).replace(/\.pdf$/i, "") });
    const exp = titleRow.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Export highlights to note" } });
    setIcon(exp, "file-output");
    exp.onclick = () => this.plugin.exportHighlights(path);

    const chips = h.createDiv("pdfh-chips");
    const all = chips.createEl("button", {
      cls: ["pdfh-chip", this.colorFilter.size === 0 ? "is-active" : ""].filter(Boolean),
      text: `All · ${hs.length}`,
    });
    all.onclick = () => {
      this.colorFilter.clear();
      this.refresh();
    };
    for (const c of this.plugin.data.settings.colors) {
      const n = hs.filter((x) => x.color === c.id).length;
      const chip = chips.createEl("button", {
        cls: ["pdfh-chip", this.colorFilter.has(c.id) ? "is-active" : ""].filter(Boolean),
        attr: { "aria-label": c.name },
      });
      chip.createSpan({ cls: "pdfh-chip-dot" }).style.backgroundColor = c.hex;
      chip.createSpan({ text: String(n) });
      chip.onclick = () => {
        if (this.colorFilter.has(c.id)) this.colorFilter.delete(c.id);
        else this.colorFilter.add(c.id);
        this.refresh();
      };
    }

    const search = h.createEl("input", { type: "search", cls: "pdfh-search", attr: { placeholder: "Search highlights and notes…" } });
    search.value = this.query;
    search.addEventListener("input", () => {
      this.query = search.value;
      this.renderList();
    });
  }

  private renderList() {
    const el = this.listEl;
    el.empty();
    const path = this.plugin.activePdfPath;
    if (!path) {
      el.createDiv({ cls: "pdfh-empty", text: "Open a PDF to see its highlights here." });
      return;
    }
    const q = this.query.trim().toLowerCase();
    const hs = sortHighlights(this.plugin.getHighlights(path)).filter(
      (h) =>
        (this.colorFilter.size === 0 || this.colorFilter.has(h.color)) &&
        (!q || h.text.toLowerCase().includes(q) || h.note.toLowerCase().includes(q))
    );
    if (!hs.length) {
      el.createDiv({
        cls: "pdfh-empty",
        text: this.plugin.getHighlights(path).length
          ? "Nothing matches these filters."
          : "No highlights yet. Select text in the PDF and pick a color.",
      });
      return;
    }

    let lastPage = -1;
    for (const h of hs) {
      if (h.page !== lastPage) {
        el.createDiv({ cls: "pdfh-group-title", text: pageText(h).replace("p. ", "Page ") });
        lastPage = h.page;
      }
      const item = el.createDiv("pdfh-item");
      item.style.setProperty("--pdfh-color", this.plugin.color(h.color).hex);
      item.createDiv({ cls: "pdfh-item-text", text: h.text.length > 400 ? h.text.slice(0, 400) + "…" : h.text });
      if (h.note) item.createDiv({ cls: "pdfh-item-note", text: h.note });
      item.onclick = () => this.plugin.reveal(path, h.id);
      item.addEventListener("contextmenu", (e) => {
        const menu = new Menu();
        menu.addItem((i) =>
          i
            .setTitle("Copy quote")
            .setIcon("quote")
            .onClick(() => {
              void navigator.clipboard.writeText(this.plugin.quoteMarkdown(path, h));
              new Notice("Quote copied");
            })
        );
        menu.addItem((i) =>
          i
            .setTitle("Delete highlight")
            .setIcon("trash")
            .onClick(() => this.plugin.deleteHighlight(path, h.id))
        );
        menu.showAtMouseEvent(e);
      });
    }
  }
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

class PdfHighlighterSettingTab extends PluginSettingTab {
  plugin: PdfHighlighterPlugin;

  constructor(app: App, plugin: PdfHighlighterPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const s = this.plugin.data.settings;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Open PDFs in the highlighter")
      .setDesc("Use this plugin's viewer instead of Obsidian's built-in PDF viewer whenever a PDF is opened.")
      .addToggle((t) =>
        t.setValue(s.openPdfsByDefault).onChange(async (v) => {
          s.openPdfsByDefault = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Export folder")
      .setDesc("Where exported highlight notes go. Leave blank to save next to the PDF.")
      .addText((t) =>
        t
          .setPlaceholder("e.g. Reading/Highlights")
          .setValue(s.exportFolder)
          .onChange(async (v) => {
            s.exportFolder = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Highlight strength")
      .setDesc("How strongly highlight colors show over the page.")
      .addSlider((sl) =>
        sl
          .setLimits(0.2, 1, 0.05)
          .setValue(s.opacity)
          .setDynamicTooltip()
          .onChange(async (v) => {
            s.opacity = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName("Colors").setHeading();
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "Rename colors to match how you use them, e.g. Yellow = key claim, Blue = definition, Pink = objection.",
    });
    for (const c of s.colors) {
      new Setting(containerEl)
        .setName(c.id[0].toUpperCase() + c.id.slice(1))
        .addText((t) =>
          t.setValue(c.name).onChange(async (v) => {
            c.name = v.trim() || c.id;
            await this.plugin.saveSettings();
          })
        )
        .addColorPicker((cp) =>
          cp.setValue(c.hex).onChange(async (v) => {
            c.hex = v;
            await this.plugin.saveSettings();
          })
        );
    }

    new Setting(containerEl).setName("Feedback").setHeading();
    new Setting(containerEl)
      .setName("Report a bug")
      .setDesc("Something not working? Open a bug report on GitHub. Your plugin and Obsidian versions are filled in for you.")
      .addButton((b) => b.setButtonText("Report a bug").onClick(() => openIssue(this.plugin, "bug_report.yml")));
    new Setting(containerEl)
      .setName("Request a feature")
      .setDesc("Have an idea that would make the plugin better? Suggest it on GitHub.")
      .addButton((b) => b.setButtonText("Suggest a feature").onClick(() => openIssue(this.plugin, "feature_request.yml")));
  }
}

const ISSUES_URL = "https://github.com/TheOnePolishProgrammer/pdf-highlighter/issues/new";

function openIssue(plugin: PdfHighlighterPlugin, template: string) {
  const params = new URLSearchParams({ template });
  if (template === "bug_report.yml") {
    params.set("plugin-version", plugin.manifest.version);
    params.set("obsidian-version", apiVersion);
  }
  window.open(`${ISSUES_URL}?${params.toString()}`);
}
