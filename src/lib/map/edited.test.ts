import { describe, expect, it } from "vitest";
import { node, way } from "#lib/osm/fixtures.ts";
import { Graph } from "#lib/osm/graph.ts";
import { EditedTracker, editedFeatures } from "./edited.ts";

const base = () =>
	Graph.fromEntities([
		node("n1", {}, [0, 0]),
		node("n2", {}, [1, 0]),
		node("n3", {}, [1, 1]),
		node("n4", { amenity: "toilets" }, [2, 2]),
		way("w1", ["n1", "n2", "n3", "n1"], { indoor: "room" }),
		way("w2", ["n3", "n2"], { indoor: "wall" }),
	]);

describe("editedFeatures", () => {
	it("lists nothing without edits", () => {
		expect(editedFeatures(base())).toEqual(new Map());
	});

	it("tells added, retagged and reshaped features apart, as iD", () => {
		let graph = base();
		const n1 = graph.entity("n1");
		const w2 = graph.entity("w2");
		if (n1?.type !== "node" || w2?.type !== "way") throw new Error();
		graph = graph
			.replace({ ...n1, loc: [0, -1] })
			.replace({ ...w2, tags: { indoor: "wall", name: "East" } })
			.replace(node("n-1", { shop: "kiosk" }, [3, 3]));
		expect(editedFeatures(graph)).toEqual(
			new Map([
				["n-1", "added"],
				["w2", "retagged"],
				// Its untagged node moved.
				["w1", "geometry"],
			]),
		);
	});

	it("marks a moved tagged node, and a way whose nodes changed", () => {
		let graph = base();
		const n4 = graph.entity("n4");
		const w2 = graph.entity("w2");
		if (n4?.type !== "node" || w2?.type !== "way") throw new Error();
		graph = graph
			.replace({ ...n4, loc: [5, 5] })
			.replace({ ...w2, nodes: ["n3", "n2", "n1"] });
		expect(editedFeatures(graph)).toEqual(
			new Map([
				["n4", "geometry"],
				["w2", "geometry"],
			]),
		);
	});
});

describe("EditedTracker (R8, P3)", () => {
	it("follows the edits as editedFeatures tells them, step by step", () => {
		const tracker = new EditedTracker();
		let graph = base();
		const first = tracker.update(graph);
		expect(first).toEqual(new Map());
		const n1 = graph.entity("n1");
		const n4 = graph.entity("n4");
		const w2 = graph.entity("w2");
		if (n1?.type !== "node" || n4?.type !== "node" || w2?.type !== "way")
			throw new Error();
		const steps: ((g: Graph) => Graph)[] = [
			(g) => g.replace({ ...n1, loc: [0, -1] }),
			(g) => g.replace({ ...w2, tags: { indoor: "wall", name: "East" } }),
			(g) => g.replace(node("n-1", { shop: "kiosk" }, [3, 3])),
			(g) => g.replace({ ...n4, loc: [5, 5] }),
			// Put back: no longer edited.
			(g) => g.replace(n1),
			(g) => g.replace(n4),
			(g) => g.remove("n-1"),
		];
		for (const step of steps) {
			graph = step(graph);
			expect(tracker.update(graph)).toEqual(editedFeatures(graph));
		}
		expect(tracker.update(graph)).toEqual(new Map([["w2", "retagged"]]));
	});

	it("gives the same map when an edit changes no feature's kind", () => {
		const tracker = new EditedTracker();
		const graph = base();
		const n1 = graph.entity("n1");
		if (n1?.type !== "node") throw new Error();
		const one = graph.replace({ ...n1, loc: [0, -1] });
		const edited = tracker.update(one);
		// Moved again: w1 is still reshaped.
		expect(tracker.update(one.replace({ ...n1, loc: [0, -2] }))).toBe(edited);
	});
});
