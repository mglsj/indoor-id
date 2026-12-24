import { flushSync } from "svelte";
import { afterEach, describe, expect, it } from "vitest";
import {
	attachEditorLayers,
	type EditorLayerInputs,
} from "#lib/map/editor-layers.svelte.ts";
import { GHOST_LAYER, IndoorMap } from "#lib/map/indoor-map.ts";
import { Map as MapLibreMap } from "#lib/map/maplibre.ts";
import { FloorPlans } from "#lib/state/floorplans.svelte.ts";

const SOURCES = [
	"edit-overlay",
	"precision-guides",
	"precision-construction",
	"precision-grid",
	"floorplan-tool",
];

let map: MapLibreMap | undefined;
afterEach(() => {
	map?.remove();
	map = undefined;
	document.body.replaceChildren();
});

async function blankMap(): Promise<MapLibreMap> {
	const container = document.createElement("div");
	container.style.width = "400px";
	container.style.height = "300px";
	document.body.append(container);
	const created = new MapLibreMap({
		container,
		style: { version: 8, sources: {}, layers: [] },
		center: [0, 0],
		zoom: 18,
		attributionControl: false,
	});
	map = created;
	await created.once("load");
	return created;
}

function inputs(state: {
	nudging: boolean;
	ghost?: number | null;
}): EditorLayerInputs {
	const empty = { type: "FeatureCollection" as const, features: [] };
	return {
		floorplans: new FloorPlans(),
		planMode: () => false,
		level: () => 0,
		ghostLevel: () => state.ghost ?? null,
		overlay: () => empty,
		selectionColor: () => "#ff0000",
		feedback: () => null,
		nudging: () => state.nudging,
		guides: () => [],
		highlightedGuide: () => null,
		gridStyle: () => ({
			color: "#999999",
			minorOpacity: 0.3,
			majorOpacity: 0.6,
		}),
		gridLines: () => [],
		planMarks: () => empty,
		ontiles: () => {},
	};
}

/** Waits until the layers, installed once the map's slots are ready, have their sources. */
async function installed(m: MapLibreMap, ids: readonly string[]) {
	await expect.poll(() => ids.every((id) => m.getSource(id))).toBe(true);
}

describe("attachEditorLayers", () => {
	it("adds the editor's layers, and takes them off on remove", async () => {
		const m = await blankMap();
		const indoor = new IndoorMap(m);
		let layers: ReturnType<typeof attachEditorLayers> | undefined;
		const stop = $effect.root(() => {
			layers = attachEditorLayers(m, indoor, inputs({ nudging: false }));
		});
		await installed(m, SOURCES);

		stop();
		layers?.remove();
		expect(SOURCES.filter((id) => m.getSource(id))).toEqual([]);
	});

	it("follows what its inputs read: arrow keys nudge while something is selected", async () => {
		const m = await blankMap();
		const indoor = new IndoorMap(m);
		const state = $state({ nudging: false });
		const stop = $effect.root(() => {
			attachEditorLayers(m, indoor, inputs(state));
		});
		flushSync();
		expect(m.keyboard.isEnabled()).toBe(true);

		state.nudging = true;
		flushSync();
		expect(m.keyboard.isEnabled()).toBe(false);

		state.nudging = false;
		flushSync();
		expect(m.keyboard.isEnabled()).toBe(true);
		stop();
	});

	it("draws the level above faintly while asked, and hides it after (R7.4)", async () => {
		const m = await blankMap();
		const indoor = new IndoorMap(m);
		const state = $state<{ nudging: boolean; ghost: number | null }>({
			nudging: false,
			ghost: null,
		});
		const stop = $effect.root(() => {
			attachEditorLayers(m, indoor, inputs(state));
		});
		await expect.poll(() => m.getLayer(GHOST_LAYER) !== undefined).toBe(true);
		expect(m.getLayoutProperty(GHOST_LAYER, "visibility")).toBe("none");

		state.ghost = 1;
		flushSync();
		expect(m.getLayoutProperty(GHOST_LAYER, "visibility")).toBe("visible");
		expect(JSON.stringify(m.getFilter(GHOST_LAYER))).toContain(";1;");

		state.ghost = null;
		flushSync();
		expect(m.getLayoutProperty(GHOST_LAYER, "visibility")).toBe("none");
		stop();
	});
});
