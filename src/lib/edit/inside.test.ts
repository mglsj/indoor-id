import { describe, expect, it } from "vitest";
import { FeatureStore } from "#lib/map/feature-store.ts";
import type { EntityId, Loc } from "#lib/osm/entity.ts";
import { node, way } from "#lib/osm/fixtures.ts";
import { fromLocal } from "#lib/osm/geometry.ts";
import { Graph } from "#lib/osm/graph.ts";
import { InsideTracker } from "./inside.ts";
import { scopeOf } from "./scope.ts";

const at = (east: number, north: number): Loc =>
	fromLocal([13.4, 52.5], [east, north]);

/** A 20 × 10 m building w1 with a room w2 inside; a shop n9 outside. */
function data(): Graph {
	return Graph.fromEntities([
		node("n1", {}, at(0, 0)),
		node("n2", {}, at(20, 0)),
		node("n3", {}, at(20, 10)),
		node("n4", {}, at(0, 10)),
		way("w1", ["n1", "n2", "n3", "n4", "n1"], { building: "yes" }),
		node("n5", {}, at(1, 1)),
		node("n6", {}, at(5, 1)),
		node("n7", {}, at(5, 5)),
		way("w2", ["n5", "n6", "n7", "n5"], { indoor: "room", level: "0" }),
		node("n9", { shop: "bakery", level: "0" }, at(50, 50)),
	]);
}

const move = (id: EntityId, loc: Loc) => (graph: Graph) =>
	graph.replace({ ...(graph.entity(id) as ReturnType<typeof node>), loc });

describe("InsideTracker (R8, P1)", () => {
	it("follows a building's members from one edit to the next", () => {
		const store = new FeatureStore();
		const tracker = new InsideTracker();
		let graph = data();
		const inside = (g: Graph) => {
			const scope = scopeOf(g, "w1");
			if (!scope) throw new Error("no scope");
			return tracker.update(g, store.update(g).byId, { scope });
		};
		const first = inside(graph);
		expect([...first].sort()).toEqual(["w1", "w2"]);
		// Moved into the building.
		graph = graph.update(move("n9", at(10, 5)));
		expect([...inside(graph)].sort()).toEqual(["n9", "w1", "w2"]);
		// Moved out again, and the room deleted.
		graph = graph.update(move("n9", at(50, 50)));
		graph = graph.remove("w2");
		expect([...inside(graph)]).toEqual(["w1"]);
	});

	it("gives the same set when an edit changes nothing inside", () => {
		const store = new FeatureStore();
		const tracker = new InsideTracker();
		let graph = data();
		const rule = () => {
			const scope = scopeOf(graph, "w1");
			if (!scope) throw new Error("no scope");
			return { scope };
		};
		const first = tracker.update(graph, store.update(graph).byId, rule());
		graph = graph.update(move("n9", at(60, 60)));
		expect(tracker.update(graph, store.update(graph).byId, rule())).toBe(first);
	});

	it("checks again what a moved outline covered, in map mode", () => {
		const store = new FeatureStore();
		const tracker = new InsideTracker();
		let graph = data();
		const loose = (g: Graph) =>
			tracker.update(g, store.update(g).byId, {
				scope: null,
				entrances: false,
			});
		expect([...loose(graph)]).toEqual(["n9"]);
		// The building moved away from its room: the room is held by none now.
		for (const [id, [e, n]] of [
			["n1", [100, 0]],
			["n2", [120, 0]],
			["n3", [120, 10]],
			["n4", [100, 10]],
		] as const) {
			graph = graph.update(move(id, at(e, n)));
		}
		expect([...loose(graph)].sort()).toEqual(["n9", "w2"]);
	});

	it("starts again when another building is entered", () => {
		const store = new FeatureStore();
		const tracker = new InsideTracker();
		const graph = data();
		const features = store.update(graph).byId;
		const scope = scopeOf(graph, "w1");
		if (!scope) throw new Error("no scope");
		expect(tracker.update(graph, features, { scope }).size).toBe(2);
		expect([
			...tracker.update(graph, features, { scope: null, entrances: false }),
		]).toEqual(["n9"]);
	});
});
