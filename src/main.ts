import {
	App,
	Editor,
	MarkdownPostProcessorContext,
	MarkdownRenderChild,
	MarkdownView,
	Notice,
	Plugin,
	TAbstractFile,
	TFile,
	TFolder,
	normalizePath,
} from "obsidian";
import * as L from "leaflet";
import leafletCss from "leaflet/dist/leaflet.css";
import markerIconUrl from "leaflet/dist/images/marker-icon.png";
import markerIconRetinaUrl from "leaflet/dist/images/marker-icon-2x.png";
import markerShadowUrl from "leaflet/dist/images/marker-shadow.png";
import {
	DEFAULT_SETTINGS,
	type CodeBlockOptions,
	type MapMarkSettings,
} from "./types";
import { MapMarkSettingTab } from "./settings";
import { ensureMapDataStub, readMapData, mapFingerprint } from "./data/MapData";
import { MapView } from "./view/MapView";
import { SnapshotView } from "./view/SnapshotView";

export default class MapMarkPlugin extends Plugin {
	settings!: MapMarkSettings;
	private liveViews = new Map<string, Set<MapRenderChild>>();
	private styleEls = new Map<Document, HTMLStyleElement>();

	async onload() {
		await this.loadSettings();
		this.ensureLeafletCss(document);
		patchLeafletDefaultIcon();
		this.addSettingTab(new MapMarkSettingTab(this.app, this));

		this.registerMarkdownCodeBlockProcessor("mapmark", (source, el, ctx) => {
			this.renderCodeBlock(source, el, ctx);
		});

		this.addCommand({
			id: "insert-mapmark-block",
			name: "Insert MapMark block",
			editorCallback: (editor, view) => this.insertMapBlock(editor, view.file),
		});

		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor, view) => {
				if (!(view instanceof MarkdownView)) return;
				menu.addItem((item) =>
					item
						.setTitle("Insert MapMark")
						.setIcon("map")
						.onClick(() => this.insertMapBlock(editor, view.file)),
				);
			}),
		);

		// Listen for `modify` and `create`. The `create` listener fixes a sync
		// footgun: when another device's sync drops the sidecar JSON in, any
		// open MapMark view sitting on the "missing — create map?" UI will
		// auto-flip to the real map without the user having to click the
		// (destructive) create button.
		this.registerEvent(this.app.vault.on("modify", (file) => this.onVaultChange(file)));
		this.registerEvent(this.app.vault.on("create", (file) => this.onVaultChange(file)));
		// Delete: tear an open map down to the missing-file UI and drop its pending
		// save so the next autosave doesn't silently resurrect the deleted file.
		this.registerEvent(this.app.vault.on("delete", (file) => this.onVaultDelete(file)));
		// Rename: re-key liveViews and re-point the view at the new path so it keeps
		// writing to the moved file instead of recreating one at the old path.
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.onVaultRename(file, oldPath)));
	}

	onunload() {
		for (const set of this.liveViews.values()) {
			for (const child of set) child.unload();
		}
		this.liveViews.clear();
		for (const style of this.styleEls.values()) style.remove();
		this.styleEls.clear();
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	// Leaflet's CSS must live in the same document as the map container. A map
	// rendered in an Obsidian pop-out window has its own `document`, so injecting
	// only into the main window left pop-out maps with broken pane/tile layout.
	private ensureLeafletCss(doc: Document) {
		if (this.styleEls.has(doc)) return;
		const style = doc.createElement("style");
		style.setAttribute("data-mapmark", "leaflet");
		style.textContent = leafletCss as unknown as string;
		doc.head.appendChild(style);
		this.styleEls.set(doc, style);
	}

	private renderCodeBlock(source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext) {
		this.ensureLeafletCss(el.ownerDocument);
		const opts = parseOptions(source);
		if (!opts.source) {
			el.createDiv({ cls: "mapmark-error", text: "MapMark: 'source' is required (path to sidecar JSON)." });
			return;
		}
		const child = new MapRenderChild(this, el, opts, ctx);
		ctx.addChild(child);
	}

	registerLiveView(child: MapRenderChild) {
		const path = child.options.source;
		let set = this.liveViews.get(path);
		if (!set) {
			set = new Set();
			this.liveViews.set(path, set);
		}
		set.add(child);
	}

	unregisterLiveView(child: MapRenderChild) {
		const path = child.options.source;
		const set = this.liveViews.get(path);
		if (!set) return;
		set.delete(child);
		if (set.size === 0) this.liveViews.delete(path);
	}

	private insertMapBlock(editor: Editor, file: TFile | null) {
		const base = file?.basename ?? "map";
		const safe = base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "map";
		const block = "```mapmark\nsource: " + safe + ".map.json\n```\n";
		const cursor = editor.getCursor();
		const atLineStart = cursor.ch === 0;
		const prefix = atLineStart ? "" : "\n";
		editor.replaceRange(prefix + block, cursor);
	}

	private onVaultChange(file: TAbstractFile) {
		if (!(file instanceof TFile)) return;
		const set = this.liveViews.get(file.path);
		if (!set) return;
		for (const child of set) {
			void child.refresh();
		}
	}

	private onVaultDelete(file: TAbstractFile) {
		if (!(file instanceof TFile)) return;
		const set = this.liveViews.get(file.path);
		if (!set) return;
		// Copy: refresh tears the view down, which mutates the set indirectly.
		for (const child of [...set]) void child.handleSourceDeleted();
	}

	private onVaultRename(file: TAbstractFile, oldPath: string) {
		if (!(file instanceof TFile)) return;
		const set = this.liveViews.get(oldPath);
		if (!set) return;
		this.liveViews.delete(oldPath);
		const dest = this.liveViews.get(file.path) ?? new Set<MapRenderChild>();
		for (const child of set) {
			child.options.source = file.path;
			dest.add(child);
		}
		this.liveViews.set(file.path, dest);
		for (const child of [...dest]) void child.refresh(true);
	}
}

export class MapRenderChild extends MarkdownRenderChild {
	plugin: MapMarkPlugin;
	options: CodeBlockOptions;
	ctx: MarkdownPostProcessorContext;
	private mapView: MapView | null = null;
	private snapshotView: SnapshotView | null = null;
	private lastSerialized = "";
	private sourceResolved = false;

	constructor(plugin: MapMarkPlugin, container: HTMLElement, options: CodeBlockOptions, ctx: MarkdownPostProcessorContext) {
		super(container);
		this.plugin = plugin;
		this.options = options;
		this.ctx = ctx;
	}

	onload(): void {
		void this.refresh();
		this.plugin.registerLiveView(this);
	}

	onunload(): void {
		// User-initiated teardown (closing the note, switching tabs, toggling
		// reading/live-preview). Flush — not cancel — any pending debounced save,
		// otherwise an edit made within the debounce window is silently lost.
		this.mapView?.destroy(/* flushPending */ true);
		this.snapshotView?.destroy();
		this.mapView = null;
		this.snapshotView = null;
		this.plugin.unregisterLiveView(this);
	}

	/** A delete event removed our source file: drop pending edits and show the
	 *  missing-file UI without resurrecting the file via an autosave. */
	async handleSourceDeleted() {
		this.mapView?.cancelPendingSave();
		await this.refresh(true);
	}

	async refresh(force = false) {
		// Persist any pending local edit before reconciling with disk. If nothing
		// is pending this is a no-op; if a concurrent pane or external edit
		// triggered this refresh while we held unsaved changes, last-writer-wins
		// (our edit) beats silently dropping it (see the old cancel-on-refresh).
		await this.mapView?.flushPendingSave();
		if (!this.sourceResolved) {
			this.sourceResolved = true;
			if (!this.options.source.includes("/")) {
				const resolved = await resolveSidecarPath(
					this.plugin.app,
					this.ctx.sourcePath,
					this.options.source,
					this.plugin.settings,
				);
				if (resolved !== this.options.source) {
					this.plugin.unregisterLiveView(this);
					this.options.source = resolved;
					this.plugin.registerLiveView(this);
				}
			}
		}
		const result = await readMapData(this.plugin.app, this.options.source);
		if (result.kind === "missing") {
			this.tearDownViews();
			this.lastSerialized = "";
			this.renderMissing();
			return;
		}
		if (result.kind === "corrupt") {
			// Critical: do NOT mount the editor. The autosave path would happily
			// overwrite the user's broken-but-recoverable file with an empty map.
			this.tearDownViews();
			this.lastSerialized = "";
			this.renderCorrupt(result.error);
			return;
		}
		const data = result.data;
		const serialized = mapFingerprint(data);
		const modeMatches = data.snapshotPath ? !!this.snapshotView : !!this.mapView;
		if (!force && modeMatches && serialized === this.lastSerialized) return;
		this.lastSerialized = serialized;

		this.tearDownViews();

		const readonly = isReadingMode(this.containerEl);
		if (data.snapshotPath) {
			this.snapshotView = new SnapshotView({
				app: this.plugin.app,
				container: this.containerEl,
				data,
				sourcePath: this.ctx.sourcePath,
				options: this.options,
				readonly,
				onPersisted: (s) => { this.lastSerialized = s; },
				onModeChange: () => { void this.refresh(); },
			});
			this.snapshotView.render();
			return;
		}

		this.mapView = new MapView({
			app: this.plugin.app,
			container: this.containerEl,
			data,
			settings: this.plugin.settings,
			options: this.options,
			sourcePath: this.ctx.sourcePath,
			readonly,
			onPersisted: (serialized) => { this.lastSerialized = serialized; },
			onSnapshotChange: () => { void this.refresh(); },
		});
		this.mapView.render();
	}

	private tearDownViews() {
		this.mapView?.destroy();
		this.mapView = null;
		this.snapshotView?.destroy();
		this.snapshotView = null;
	}

	private renderMissing() {
		this.containerEl.empty();
		const wrap = this.containerEl.createDiv({ cls: "mapmark-missing" });
		const path = this.options.source;
		// Sync risk only matters when this folder is already known to hold
		// map sidecars — that's the situation where another device might be
		// dropping in a real file we'd clobber. A fresh map in a plain note
		// folder has nothing to race against.
		const slash = path.lastIndexOf("/");
		const parentDir = slash > 0 ? path.slice(0, slash) : "";
		const mightBeSyncing = hasMapSiblings(this.plugin.app, parentDir, path);

		wrap.createEl("p", { text: `MapMark: no map at "${path}".` });
		if (mightBeSyncing) {
			wrap.createEl("p", {
				cls: "mapmark-missing-warn",
				text:
					"Other maps exist in this folder. If this one should sync in from another device, wait — the view will refresh when the file arrives. Creating now will overwrite anything that lands later.",
			});
		}
		const btn = wrap.createEl("button", { text: "Create map at this path" });
		btn.onclick = async () => {
			try {
				await ensureMapDataStub(this.plugin.app, path);
				new Notice("MapMark: created map sidecar");
			} catch (e) {
				// ensureMapDataStub uses vault.create, which throws if the file
				// already exists — e.g. it synced in between render and click. That
				// is the safe outcome: don't clobber it, just load whatever's there.
				console.warn("MapMark: create stub skipped — file already present", e);
			}
			await this.refresh(true);
		};
	}

	private renderCorrupt(error: string) {
		this.containerEl.empty();
		const wrap = this.containerEl.createDiv({ cls: "mapmark-error" });
		wrap.createEl("p", {
			text: `MapMark: cannot parse "${this.options.source}". The map is not loaded so editing it cannot overwrite the file. Fix the JSON in your editor and the map will reload automatically.`,
		});
		wrap.createEl("p", { text: `Parse error: ${error}` });
	}
}

function hasMapSiblings(app: App, parentDir: string, selfPath: string): boolean {
	const folder = parentDir
		? app.vault.getAbstractFileByPath(parentDir)
		: app.vault.getRoot();
	if (!(folder instanceof TFolder)) return false;
	for (const child of folder.children) {
		if (child.path === selfPath) continue;
		if (child instanceof TFile && child.path.endsWith(".map.json")) return true;
	}
	return false;
}

async function resolveSidecarPath(
	app: App,
	notePath: string,
	sourceName: string,
	settings: import("./types").MapMarkSettings,
): Promise<string> {
	if (sourceName.includes("/")) return normalizePath(sourceName);

	const slash = notePath.lastIndexOf("/");
	const noteDir = slash > 0 ? notePath.slice(0, slash) : "";

	let folder: string;
	if (settings.sidecarLocation === "attachment") {
		const probe = `__mapmark_probe_${Date.now()}__${sourceName}`;
		const sample = await app.fileManager.getAvailablePathForAttachment(probe, notePath);
		const idx = sample.lastIndexOf("/");
		folder = idx > 0 ? sample.slice(0, idx) : "";
	} else if (settings.sidecarLocation === "custom") {
		folder = settings.sidecarFolder.trim().replace(/^\/+|\/+$/g, "");
	} else {
		folder = noteDir;
	}

	return folder ? normalizePath(`${folder}/${sourceName}`) : normalizePath(sourceName);
}

function parseOptions(source: string): CodeBlockOptions {
	const out: Partial<CodeBlockOptions> = {};
	const lines = source.split(/\r?\n/);
	for (const raw of lines) {
		const line = raw.replace(/#.*$/, "").trim();
		if (!line) continue;
		const idx = line.indexOf(":");
		if (idx < 0) continue;
		const key = line.slice(0, idx).trim();
		const value = line.slice(idx + 1).trim();
		if (!value) continue;
		switch (key) {
			case "source":
				out.source = normalizePath(value);
				break;
			case "provider":
				out.provider = value;
				break;
			case "overlay":
				out.overlay = value;
				break;
			case "height": {
				const n = Number(value);
				if (Number.isFinite(n) && n > 0) out.height = n;
				break;
			}
			case "defaultZoom": {
				const n = Number(value);
				if (Number.isFinite(n)) out.defaultZoom = n;
				break;
			}
		}
	}
	return { source: out.source ?? "", provider: out.provider, overlay: out.overlay, height: out.height, defaultZoom: out.defaultZoom };
}

function patchLeafletDefaultIcon() {
	// Leaflet's default marker references images via relative URLs in its CSS,
	// which fail under Obsidian's electron context. Bake the bundled data URIs in.
	const proto = (L.Icon.Default.prototype as unknown as { _getIconUrl?: unknown });
	delete proto._getIconUrl;
	L.Icon.Default.mergeOptions({
		iconUrl: markerIconUrl,
		iconRetinaUrl: markerIconRetinaUrl,
		shadowUrl: markerShadowUrl,
	});
}

function isReadingMode(el: HTMLElement): boolean {
	// Source / Live Preview wins if it's the *closer* ancestor: Obsidian's
	// reading view sometimes also has a .markdown-preview-view ancestor in
	// embeds/exports, but in source mode it doesn't.
	if (el.closest(".markdown-source-view")) return false;
	return !!el.closest(".markdown-reading-view, .markdown-preview-view");
}
