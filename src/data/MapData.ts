import { type App, TFile, normalizePath } from "obsidian";
import type { MapData } from "../types";

export type ReadResult =
	| { kind: "missing" }
	| { kind: "corrupt"; error: string }
	| { kind: "ok"; data: MapData };

export async function readMapData(app: App, path: string): Promise<ReadResult> {
	const file = app.vault.getFileByPath(normalizePath(path));
	if (!(file instanceof TFile)) return { kind: "missing" };
	const raw = await app.vault.read(file);
	let parsed: Partial<MapData>;
	try {
		parsed = JSON.parse(raw) as Partial<MapData>;
	} catch (e) {
		// Don't fall back to an empty map — the next autosave would silently
		// overwrite a recoverable file. Surface the parse error so the caller
		// can show a banner and refuse to mount the editor.
		return { kind: "corrupt", error: e instanceof Error ? e.message : String(e) };
	}
	// Parseable-but-foreign JSON is just as dangerous as a parse error: if the
	// user points `source:` at some other JSON file we must NOT mount an empty
	// editor, because the first edit would rewrite that file as a sidecar.
	// Newly created stubs always carry both fields, so this stays backward-
	// compatible with every real MapMark sidecar.
	if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.shapes)) {
		return { kind: "corrupt", error: "Not a MapMark sidecar (missing schemaVersion or shapes)." };
	}
	return {
		kind: "ok",
		data: {
			schemaVersion: 1,
			view: parsed.view,
			locked: parsed.locked,
			snapshotPath: parsed.snapshotPath,
			shapes: parsed.shapes,
		},
	};
}

export async function writeMapData(app: App, path: string, data: MapData): Promise<void> {
	const normalized = normalizePath(path);
	await ensureParent(app, normalized);
	const text = JSON.stringify(data, null, 2);
	const file = app.vault.getFileByPath(normalized);
	if (file instanceof TFile) {
		await app.vault.process(file, () => text);
	} else {
		await app.vault.create(normalized, text);
	}
}

export async function ensureMapDataStub(app: App, path: string): Promise<MapData> {
	const stub: MapData = { schemaVersion: 1, shapes: [] };
	const normalized = normalizePath(path);
	await ensureParent(app, normalized);
	// Use create (not process/modify) so this throws rather than overwriting if
	// the file appeared — e.g. synced in from another device — between the
	// "missing" render and the user clicking "Create". The caller treats the
	// throw as "a file already exists, just load it".
	await app.vault.create(normalized, JSON.stringify(stub, null, 2));
	return stub;
}

// Order-independent fingerprint of a map's content. JSON.stringify alone would
// be sensitive to key insertion order, so a single drift in how readMapData
// reconstructs the object vs. how the view serialises it would defeat the
// save-skip check and force a full rebuild (losing pan/zoom + selection) on
// every save. Sorting keys makes the comparison structural.
export function mapFingerprint(data: MapData): string {
	return stableStringify(data);
}

function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj).sort();
	return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(obj[k])).join(",") + "}";
}

async function ensureParent(app: App, path: string): Promise<void> {
	const idx = path.lastIndexOf("/");
	if (idx <= 0) return;
	const dir = path.slice(0, idx);
	if (app.vault.getAbstractFileByPath(dir)) return;
	try {
		await app.vault.createFolder(dir);
	} catch {
		// Race: another save just created it. createFolder throws on "already exists".
	}
}

export interface DebouncedSave {
	(): void;
	cancel(): void;
	/** True when a save is scheduled but has not yet run. */
	pending(): boolean;
	/** Run the scheduled save immediately (no-op if nothing is pending). */
	flush(): Promise<void>;
}

export function debounceSave(fn: () => void | Promise<void>, ms = 500): DebouncedSave {
	let handle: number | null = null;
	const debounced = (() => {
		if (handle !== null) window.clearTimeout(handle);
		handle = window.setTimeout(() => {
			handle = null;
			void fn();
		}, ms);
	}) as DebouncedSave;
	debounced.cancel = () => {
		if (handle !== null) {
			window.clearTimeout(handle);
			handle = null;
		}
	};
	debounced.pending = () => handle !== null;
	debounced.flush = async () => {
		if (handle !== null) {
			window.clearTimeout(handle);
			handle = null;
			await fn();
		}
	};
	return debounced;
}
