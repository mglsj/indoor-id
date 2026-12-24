import { describe, expect, it, vi } from "vitest";
import { msg } from "#lib/i18n/messages.ts";
import { node } from "#lib/osm/fixtures.ts";
import type { Autosave, SavedEdits } from "#lib/persist/autosave.ts";
import type { PresetIndex } from "#lib/presets/presets.ts";
import { EditAutosave } from "./autosave.svelte.ts";
import { Catalog } from "./catalog.svelte.ts";
import { Editor } from "./editor.svelte.ts";

const NO_STORAGE = { getItem: () => null, setItem: () => {} };

function editor() {
	const editor = new Editor({
		api: {
			loadMap: async () => [],
			loadRelation: async () => [],
			loadEntities: async () => [],
			upload: async () => {
				throw new Error("no upload");
			},
		},
		minZoom: 16,
		catalog: new Catalog({
			storage: NO_STORAGE,
			load: {
				presets: () => new Promise<PresetIndex>(() => {}),
				upgrades: async () => [],
				discardedKeys: async () => [],
			},
		}),
	});
	editor.history.merge([node("n1")]);
	return editor;
}

/** A store offering `found` on start, recording what is saved. */
function store(found: unknown) {
	const saved: unknown[] = [];
	const fake = {
		heartbeat: () => {},
		restorable: async () => [found as SavedEdits],
		claim: async () => true,
		save: async (history: unknown) => void saved.push(history),
		clear: async () => {},
	};
	return { store: fake as unknown as Autosave, saved };
}

describe("EditAutosave (R8, B2)", () => {
	it.each([
		["a newer format", { version: 2, base: [], steps: [], index: 0 }],
		["a damaged record", { version: 1, base: [], index: 0 }],
	])("keeps saving when the edits found are %s", async (_, history) => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const ed = editor();
		const { store: fake, saved } = store({
			history,
			saved: 0,
			tab: "other",
		});
		const autosave = new EditAutosave(ed, fake, { delay: 0 });
		await autosave.start();
		expect(autosave.offer).toBeNull();
		ed.history.perform(
			(g) => g.replace(node("n1", { name: "New" })),
			msg("undo_change_tags"),
		);
		await autosave.flush();
		expect(saved).toHaveLength(1);
		autosave.stop();
	});
});
