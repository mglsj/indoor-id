import { describe, expect, it } from "vitest";
import { OPERATIONS } from "#lib/edit/operations.ts";
import { unmappedFloorAt } from "#lib/edit/unmapped-floor.ts";
import { msg } from "#lib/i18n/messages.ts";
import type { Entity } from "#lib/osm/entity.ts";
import { node, relation, way } from "#lib/osm/fixtures.ts";
import type { PresetIndex } from "#lib/presets/presets.ts";
import { Catalog } from "./catalog.svelte.ts";
import {
	addToRelation,
	fix,
	mapFloor,
	moveMember,
	performEdit,
	relationLabel,
} from "./commands.ts";
import { Editor } from "./editor.svelte.ts";

const NO_STORAGE = { getItem: () => null, setItem: () => {} };

/** An editor holding `entities`, with local upgrades only and no presets. */
function editorWith(entities: Entity[]) {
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
	editor.history.merge(entities);
	return editor;
}

const benches = () =>
	editorWith([
		node("n1", { amenity: "bench", name: "Old" }),
		node("n2", { amenity: "bench" }),
	]);

describe("Editor", () => {
	it("edits one feature in the Inspector, when a single one is selected", () => {
		const editor = benches();
		expect(editor.selected).toBeNull();
		editor.select("n1");
		expect(editor.selected?.id).toBe("n1");
		editor.select(["n1", "n2"]);
		expect(editor.selected).toBeNull();
	});

	it("ends the typing step when another feature is selected", () => {
		const editor = benches();
		editor.select("n1");
		editor.history.setTags("n1", { name: "A" }, { live: true });
		editor.select("n2");
		editor.select("n1");
		editor.history.setTags("n1", { name: "AB" }, { live: true });
		editor.history.undo();
		expect(editor.graph.entity("n1")?.tags).toEqual({ name: "A" });
	});

	it("gives the issues of a feature and of the edits, with their fixes", () => {
		const editor = editorWith([
			node("n1", { door: "yes" }),
			node("n2", { room: "stairs", level: "0" }),
		]);
		expect(editor.issuesOf("n1").map((i) => i.rule)).toEqual([
			"door-not-on-wall",
		]);
		// Nothing edited yet.
		expect(editor.editIssues).toEqual([]);
		const [outdated] = editor.issuesOf("n2");
		if (!outdated) throw new Error("no issue");
		fix(editor, outdated);
		expect(editor.issuesOf("n2")).toEqual([]);
		expect(editor.history.editCount).toBe(1);
	});
});

describe("Editor: issues of the edits", () => {
	it("leaves out the warnings the downloaded data already had", () => {
		const editor = editorWith([
			node("n1", { door: "yes" }),
			node("n2", { door: "yes" }, [0.001, 0]),
		]);
		editor.history.setTags("n1", { door: "yes", name: "Front" });
		// A new point with the same problem is the edit's.
		editor.history.perform(
			(g) => g.replace(node("n-1", { door: "yes" }, [0.002, 0])),
			msg("undo_change_tags"),
		);
		expect(editor.issuesOf("n1").map((i) => i.rule)).toEqual([
			"door-not-on-wall",
		]);
		expect(editor.editIssues.map((i) => i.entityId)).toEqual(["n-1"]);
	});

	it("leaves out hints: they are shown on the feature only", () => {
		const editor = editorWith([]);
		editor.history.perform(
			(g) =>
				g
					.replace(node("n-1", {}, [0, 0]))
					.replace(node("n-2", {}, [0.0001, 0]))
					.replace(node("n-3", {}, [0.0001, 0.0001]))
					.replace(
						way("w-1", ["n-1", "n-2", "n-3", "n-1"], {
							indoor: "room",
							level: "1;0",
						}),
					),
			msg("undo_change_tags"),
		);
		expect(
			editor.issuesOf("w-1").map((i) => [i.rule, i.severity]),
		).toContainEqual(["unordered-level", "hint"]);
		expect(editor.editIssues.map((i) => i.rule)).not.toContain(
			"unordered-level",
		);
	});

	it("checks the multipolygon a way edited is in", () => {
		const editor = editorWith([
			node("n1", {}, [0, 0]),
			node("n2", {}, [0.0001, 0]),
			node("n3", {}, [0.0001, 0.0001]),
			way("w1", ["n1", "n2", "n3", "n1"]),
			relation("r1", [{ ref: "w1", role: "outer" }], {
				type: "multipolygon",
				building: "yes",
			}),
		]);
		editor.history.perform(
			(g) => g.replace(way("w1", ["n1", "n2", "n3"])),
			msg("undo_change_tags"),
		);
		expect(editor.editIssues.map((i) => i.id)).toEqual([
			"open-multipolygon:r1",
		]);
	});

	it("lists what the upload would refuse, before Save (R7.3)", () => {
		const editor = editorWith([
			node("n1", {}, [0, 0]),
			node("n2", {}, [0.0001, 0]),
			node("n3", {}, [0.0001, 0.0001]),
			way("w1", ["n1", "n2", "n3"], { indoor: "wall", level: "0" }),
		]);
		editor.history.perform((g) => g.remove("n2"), msg("undo_delete"));
		expect(editor.editIssues).toContainEqual(
			expect.objectContaining({
				rule: "upload-problem",
				severity: "error",
				entityId: "w1",
			}),
		);
	});

	it("keeps an issue the edit made on a downloaded feature", () => {
		const editor = editorWith([node("n1", { amenity: "bench" })]);
		editor.history.perform(
			(g) => g.replace(node("n1", { amenity: "bench", name: " " })),
			msg("undo_change_tags"),
		);
		expect(editor.editIssues.map((i) => i.rule)).toEqual(["empty-tag"]);
	});
});

describe("commands", () => {
	const roomAndDoor = () =>
		editorWith([
			node("n1", { door: "yes" }),
			node("n2"),
			way("w1", ["n1", "n2"], { indoor: "wall" }),
		]);

	it("adds a feature to a new relation, then to that one, in steps of their own", () => {
		const editor = roomAndDoor();
		const created = addToRelation(editor, "w1", null, "outer");
		expect(addToRelation(editor, "n1", created, "entrance")).toBe(created);
		const relation = editor.graph.entity(created);
		expect(relation?.type === "relation" && relation.members).toEqual([
			{ ref: "w1", role: "outer" },
			{ ref: "n1", role: "entrance" },
		]);
		expect(relationLabel(editor, relation as never)).toBe("Relation ");
		// A member moved onto itself makes no step.
		moveMember(editor, created, 0, 0);
		editor.history.undo();
		editor.history.undo();
		expect(editor.graph.entity(created)).toBeUndefined();
	});

	it("deletes the selection in one step, selecting nothing after", () => {
		const editor = roomAndDoor();
		editor.select(["w1", "n1"]);
		const remove = OPERATIONS.find((o) => o.id === "delete");
		const result = remove?.run({
			graph: editor.graph,
			selected: editor.selection.ids,
			level: 0,
			pasteAt: [0, 0],
			clipboard: null,
		});
		if (result?.kind !== "edit") throw new Error("not an edit");
		performEdit(editor, result);
		expect(editor.graph.entity("w1")).toBeUndefined();
		expect(editor.selection.ids).toEqual([]);
		editor.history.undo();
		expect(editor.graph.entity("w1")).toBeDefined();
		expect(editor.graph.entity("n1")).toBeDefined();
	});

	it("maps the unmapped floor selected in one step, and selects what it made", () => {
		const M = 1e-5;
		const editor = editorWith([
			node("n1", {}, [0, 0]),
			node("n2", {}, [10 * M, 0]),
			node("n3", {}, [10 * M, 10 * M]),
			node("n4", {}, [0, 10 * M]),
			way("w1", ["n1", "n2", "n3", "n4", "n1"], {
				indoor: "level",
				level: "1",
			}),
		]);
		const floor = unmappedFloorAt(
			editor.features.byId.values(),
			[5 * M, 5 * M],
			1,
		);
		editor.select("w1");
		editor.selectFloor(floor);
		expect(editor.floor).toBe(floor);
		expect(editor.selection.ids).toEqual([]);

		mapFloor(editor, null);
		expect(editor.floor).toBeNull();
		const [id] = editor.selection.ids;
		expect(id && editor.graph.entity(id)?.tags).toEqual({
			indoor: "area",
			level: "1",
		});
		expect(editor.history.editCount).toBe(1);
		editor.history.undo();
		expect(editor.history.editCount).toBe(0);
	});

	it("drops the unmapped floor when features are selected", () => {
		const editor = roomAndDoor();
		editor.selectFloor({
			level: 0,
			at: [0, 0],
			container: "w1",
			cutOut: [],
			rings: [],
			area: 1,
		});
		editor.select("n1");
		expect(editor.floor).toBeNull();
	});
});

describe("Editor: room-number suggestions", () => {
	const room = (id: `w${number}`, level: string, tags = {}) =>
		way(id, [], { indoor: "room", level, ...tags });

	it("suggests the next number for an empty ref on the same level, from those confirmed", () => {
		const editor = editorWith([
			room("w1", "0"),
			room("w2", "0"),
			room("w3", "0"),
			room("w4", "1"),
		]);
		const ref = (id: `w${number}`) => editor.graph.entity(id);
		for (const [id, value] of [
			["w1", "101"],
			["w2", "103"],
		] as const) {
			editor.history.setTags(id, { indoor: "room", level: "0", ref: value });
			editor.confirmRef(ref(id) as Entity, "ref");
		}
		expect(editor.refSuggestion(ref("w3") as Entity, "ref")).toBe("105");
		// Not on another level, nor once the room has a number.
		expect(editor.refSuggestion(ref("w4") as Entity, "ref")).toBe(null);
		expect(editor.refSuggestion(ref("w2") as Entity, "ref")).toBe(null);
		// An undone number no longer counts.
		editor.history.undo();
		expect(editor.refSuggestion(ref("w3") as Entity, "ref")).toBe("102");
	});

	it("suggests nothing for features that aren't indoor spaces", () => {
		const editor = editorWith([
			node("n1", { amenity: "toilets", level: "0" }),
			node("n2", { amenity: "toilets", level: "0" }, [0.001, 0]),
		]);
		editor.history.setTags("n1", { amenity: "toilets", level: "0", ref: "1" });
		const n1 = editor.graph.entity("n1") as Entity;
		editor.confirmRef(n1, "ref");
		expect(
			editor.refSuggestion(editor.graph.entity("n2") as Entity, "ref"),
		).toBe(null);
	});
});
