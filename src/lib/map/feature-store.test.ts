import { describe, expect, it } from "vitest";
import type { Entity, NodeId } from "#lib/osm/entity.ts";
import { node, relation, way } from "#lib/osm/fixtures.ts";
import { Graph } from "#lib/osm/graph.ts";
import { diffFeatures, FeatureStore } from "./feature-store.ts";
import { buildFeatures, type IndoorFeature } from "./features.ts";

/** Node id n{prefix}{i}, e.g. n12. */
const nid = (prefix: number, i: number): NodeId => `n${prefix * 10 + i}`;

/** A square of nodes n{prefix}1..4 around (x, y). */
function square(prefix: number, x: number, y: number): Entity[] {
	return [
		node(nid(prefix, 1), {}, [x - 1, y - 1]),
		node(nid(prefix, 2), {}, [x + 1, y - 1]),
		node(nid(prefix, 3), {}, [x + 1, y + 1]),
		node(nid(prefix, 4), {}, [x - 1, y + 1]),
	];
}
const ring = (prefix: number) => [1, 2, 3, 4, 1].map((i) => nid(prefix, i));

const rooms = () =>
	Graph.fromEntities([
		...square(1, 0, 0),
		way("w1", ring(1), { indoor: "room", level: "0", name: "A" }),
		...square(2, 5, 0),
		way("w2", ring(2), { indoor: "room", level: "0-2" }),
	]);

const byId = (features: Iterable<IndoorFeature>) =>
	[...features].sort((a, b) =>
		a.properties["@id"].localeCompare(b.properties["@id"]),
	);

/** Updates the store, checking it gives what a full build of the graph gives. */
function update(store: FeatureStore, graph: Graph) {
	const features = store.update(graph);
	const full = buildFeatures(graph);
	expect(byId(features.byId.values())).toEqual(byId(full.collection.features));
	expect(features.levels).toEqual(full.levels);
	return features;
}

describe("FeatureStore: features rebuilt only for what changed", () => {
	it("keeps the features of entities left alone", () => {
		const store = new FeatureStore();
		const graph = rooms();
		const before = update(store, graph);
		const w2 = before.byId.get("w2");
		const after = update(
			store,
			graph.replace(
				way("w1", ring(1), { indoor: "room", level: "0", name: "B" }),
			),
		);
		expect(after.byId.get("w2")).toBe(w2);
		expect(after.byId.get("w1")?.properties.name).toBe("B");
	});

	it("redraws the ways and multipolygons using a moved node", () => {
		const store = new FeatureStore();
		const graph = rooms()
			.replace(way("w3", ring(2)))
			.replace(
				relation("r1", [{ ref: "w3", role: "outer" }], {
					type: "multipolygon",
					indoor: "area",
				}),
			);
		update(store, graph);
		const moved = update(store, graph.replace(node("n21", {}, [3, -2])));
		expect(moved.byId.get("w2")?.geometry).toMatchObject({
			coordinates: [expect.arrayContaining([[3, -2]])],
		});
		expect(JSON.stringify(moved.byId.get("r1")?.geometry)).toContain("[3,-2]");
	});

	it("gives a relation's level to its members without their own", () => {
		const store = new FeatureStore();
		const graph = rooms()
			.replace(way("w3", ring(2), { indoor: "corridor" }))
			.replace(
				relation("r1", [{ ref: "w3", role: "" }], {
					type: "level",
					level: "1",
				}),
			);
		update(store, graph);
		const retagged = update(
			store,
			graph.replace(
				relation("r1", [{ ref: "w3", role: "" }], {
					type: "level",
					level: "2",
				}),
			),
		);
		expect(retagged.byId.get("w3")?.properties["@lv"]).toBe(";2;");
	});

	it("follows a tagged node becoming a way's vertex, and features added or deleted", () => {
		const store = new FeatureStore();
		const graph = rooms().replace(node("n5", { door: "yes" }, [1, 0]));
		update(store, graph);
		const withWall = update(
			store,
			graph.replace(way("w4", ["n12", "n5", "n13"], { indoor: "wall" })),
		);
		expect(withWall.byId.has("w4")).toBe(true);
		const deleted = update(store, graph.remove("w1"));
		expect(deleted.byId.has("w1")).toBe(false);
		expect(deleted.byId.has("w4")).toBe(false);
	});

	it("encodes every feature's levels again when a new level appears", () => {
		const store = new FeatureStore();
		const graph = rooms();
		expect(update(store, graph).levels).toEqual([0, 1, 2]);
		const after = update(
			store,
			graph.replace(way("w1", ring(1), { indoor: "room", level: "1.5" })),
		);
		expect(after.levels).toEqual([0, 1, 1.5, 2]);
		// The range 0-2 now holds 1.5 too.
		expect(after.byId.get("w2")?.properties["@lv"]).toBe(";0;1;1.5;2;");
	});

	it("drops a level once no feature is on it, and keeps one still in use", () => {
		const store = new FeatureStore();
		const graph = rooms().replace(
			way("w1", ring(1), { indoor: "room", level: "3" }),
		);
		expect(update(store, graph).levels).toEqual([0, 1, 2, 3]);
		// w2 alone held 0 to 2; w1 still holds 3.
		const moved = graph.replace(
			way("w2", ring(2), { indoor: "room", level: "3" }),
		);
		expect(update(store, moved).levels).toEqual([3]);
		expect(update(store, moved.remove("w1")).levels).toEqual([3]);
		expect(update(store, moved.remove("w1").remove("w2")).levels).toEqual([]);
	});

	it("follows data downloaded under local edits", () => {
		const store = new FeatureStore();
		const edited = rooms().replace(
			way("w1", ring(1), { indoor: "room", level: "0", name: "B" }),
		);
		update(store, edited);
		const loaded = edited.rebaseOnto(
			edited.withBaseEntities([
				...square(3, 10, 0),
				way("w5", ring(3), { indoor: "room", level: "3" }),
			]),
		);
		expect(update(store, loaded).byId.has("w5")).toBe(true);
	});
});

describe("diffFeatures: what the map is sent", () => {
	const f = (id: string): IndoorFeature => ({
		type: "Feature",
		geometry: { type: "Point", coordinates: [0, 0] },
		properties: { "@id": id, "@lv": "*" },
	});

	it("adds new and changed features, removes those gone, and skips the same objects", () => {
		const [a, b, c] = [f("a"), f("b"), f("c")];
		const sent = new Map([
			["a", a],
			["b", b],
			["c", c],
		]);
		const b2 = f("b");
		const d = f("d");
		const next = new Map([
			["a", a],
			["b", b2],
			["d", d],
		]);
		expect(diffFeatures(sent, next)).toEqual({ add: [b2, d], remove: ["c"] });
		expect(diffFeatures(next, next)).toEqual({ add: [], remove: [] });
	});
});

describe("StoredFeatures.nodesNear: nodes to snap to, on the shown level", () => {
	const everywhere = { west: -100, south: -100, east: 100, north: 100 };
	const ids = (
		store: FeatureStore,
		graph: Graph,
		level: number,
		area = everywhere,
	) =>
		store
			.update(graph)
			.nodesNear(area, level)
			.map((n) => n.id)
			.sort();

	const graph = () =>
		rooms()
			// Without a level: on every level.
			.replace(node("n31", {}, [10, 10]))
			.replace(node("n32", {}, [11, 10]))
			.replace(way("w3", ["n31", "n32"], { indoor: "wall" }))
			// A tagged node on level 1, and a node no feature draws.
			.replace(node("n41", { door: "yes", level: "1" }, [20, 20]))
			.replace(node("n42", {}, [21, 21]));

	it("gives the nodes of the features drawn on the level", () => {
		const store = new FeatureStore();
		expect(ids(store, graph(), 0)).toEqual(
			[
				"n11",
				"n12",
				"n13",
				"n14",
				"n21",
				"n22",
				"n23",
				"n24",
				"n31",
				"n32",
			].sort(),
		);
		// w2 is on levels 0 to 2, w1 on 0 only.
		expect(ids(store, graph(), 1)).toEqual(
			["n21", "n22", "n23", "n24", "n31", "n32", "n41"].sort(),
		);
	});

	it("only those in the area, once each, with their position", () => {
		const store = new FeatureStore();
		const near = store
			.update(graph())
			.nodesNear({ west: 0.5, south: 0.5, east: 1.5, north: 1.5 }, 0);
		expect(near).toEqual([{ id: "n13", loc: [1, 1] }]);
	});

	it("leaves out a door on another level that a way without a level also holds", () => {
		// A door on level 0 in the facade of a building, which has no level.
		const g = graph()
			.replace(node("n51", {}, [30, 30]))
			.replace(node("n52", { door: "yes", level: "0" }, [31, 30]))
			.replace(node("n53", {}, [32, 30]))
			.replace(way("w5", ["n51", "n52", "n53"], { building: "yes" }));
		const store = new FeatureStore();
		const facade = { west: 29, south: 29, east: 33, north: 31 };
		expect(ids(store, g, 0, facade)).toEqual(["n51", "n52", "n53"]);
		expect(ids(store, g, 1, facade)).toEqual(["n51", "n53"]);
		const features = store.update(g);
		expect(features.nodeOnLevel("n52", 0)).toBe(true);
		expect(features.nodeOnLevel("n52", 1)).toBe(false);
		// An untagged node isn't a feature: it is on the levels of its ways.
		expect(features.nodeOnLevel("n51", 1)).toBe(true);
	});

	it("follows edits: a moved node, a way moved to another level", () => {
		const store = new FeatureStore();
		const start = graph();
		ids(store, start, 0);
		const moved = start.replace(node("n13", {}, [50, 50]));
		expect(
			store
				.update(moved)
				.nodesNear({ west: 49, south: 49, east: 51, north: 51 }, 0),
		).toEqual([{ id: "n13", loc: [50, 50] }]);
		const relevelled = moved.replace(
			way("w1", ring(1), { indoor: "room", level: "3" }),
		);
		expect(ids(store, relevelled, 0)).toEqual(
			["n21", "n22", "n23", "n24", "n31", "n32"].sort(),
		);
		expect(ids(store, relevelled, 3)).toEqual(
			["n11", "n12", "n13", "n14", "n31", "n32"].sort(),
		);
	});
});

describe("FeatureStore without levels", () => {
	it("draws data where nothing has a level, built whole or changed", () => {
		const store = new FeatureStore();
		const graph = Graph.fromEntities([
			...square(1, 0, 0),
			way("w1", ring(1), { indoor: "room" }),
		]);
		expect(update(store, graph).byId.get("w1")?.properties["@lv"]).toBe("*");
		const empty = new FeatureStore();
		update(empty, Graph.fromEntities([]));
		expect(update(empty, graph).byId.has("w1")).toBe(true);
	});
});

describe("FeatureStore: the levels in view", () => {
	const everywhere = { west: -100, south: -100, east: 100, north: 100 };
	const levels = (
		graph: Graph,
		extent = everywhere,
		store = new FeatureStore(),
	) => store.update(graph).levelsIn(extent);

	it("lists the levels of the features in view only", () => {
		const graph = Graph.fromEntities([
			...square(1, 0, 0),
			way("w1", ring(1), { indoor: "room", level: "0" }),
			...square(2, 50, 0),
			way("w2", ring(2), { indoor: "room", level: "4" }),
		]);
		expect(levels(graph).map((e) => e.level)).toEqual([0, 1, 2, 3, 4]);
		expect(
			levels(graph, { west: -2, south: -2, east: 2, north: 2 }).map(
				(e) => e.level,
			),
		).toEqual([0]);
		// Nothing on a level in view: no list.
		expect(levels(graph, { west: 20, south: 20, east: 30, north: 30 })).toEqual(
			[],
		);
	});

	it("doesn't list a building's building:levels, nor a building alone", () => {
		const graph = Graph.fromEntities([
			...square(1, 0, 0),
			way("w1", ring(1), { building: "yes", "building:levels": "25" }),
		]);
		expect(levels(graph)).toEqual([]);
	});

	it("adds the floors given (a building entered) to the levels in view", () => {
		// Himalaya D Block (w1578309122): 7 floors, points mapped on levels 4 and 6 only.
		const graph = Graph.fromEntities([
			...square(1, 0, 0),
			way("w1", ring(1), { building: "yes", "building:levels": "7" }),
			node("n9", { office: "research", level: "4" }, [0.5, 0.5]),
			node("n10", { amenity: "university", level: "6" }, [0.5, 0.6]),
		]);
		const store = new FeatureStore().update(graph);
		expect(store.levelsIn(everywhere).map((e) => e.level)).toEqual([4, 5, 6]);
		expect(
			store.levelsIn(everywhere, [{ min: 0, max: 6 }]).map((e) => e.level),
		).toEqual([0, 1, 2, 3, 4, 5, 6]);
		// A building with nothing mapped in it still lists its floors.
		expect(
			new FeatureStore()
				.update(Graph.fromEntities([...square(1, 0, 0)]))
				.levelsIn(everywhere, [{ min: 0, max: 2 }])
				.map((e) => e.level),
		).toEqual([0, 1, 2]);
	});

	it("names levels from indoor=level outlines, then building:levels:ref", () => {
		const graph = Graph.fromEntities([
			...square(1, 0, 0),
			way("w1", ring(1), {
				building: "yes",
				"building:levels": "2",
				"building:levels:underground": "1",
				"building:levels:ref": "UG;EG;OG",
			}),
			...square(2, 0, 0.5),
			way("w2", ring(2), {
				indoor: "level",
				level: "0",
				"level:ref": "E0",
				name: "Erdgeschoss",
			}),
			...square(3, 0, -0.5),
			way("w3", ring(3), { indoor: "room", level: "-1" }),
		]);
		expect(levels(graph)).toEqual([
			{ level: -1, ref: "UG" },
			{ level: 0, ref: "E0", name: "Erdgeschoss" },
		]);
	});

	it("takes the names of the building nearest the middle of the view", () => {
		const building = (prefix: number, x: number, ref: string) => [
			...square(prefix, x, 0),
			way(`w${prefix}`, ring(prefix), {
				building: "yes",
				"building:levels:ref:equivalent": `${ref}=level 0`,
			}),
			...square(prefix + 1, x, 0),
			way(`w${prefix + 1}`, ring(prefix + 1), { indoor: "room", level: "0" }),
		];
		const graph = Graph.fromEntities([
			...building(1, 0, "A"),
			...building(3, 10, "B"),
		]);
		const view = (x: number) => ({
			west: x - 12,
			south: -5,
			east: x + 12,
			north: 5,
		});
		expect(levels(graph, view(1))).toEqual([{ level: 0, ref: "A" }]);
		expect(levels(graph, view(9))).toEqual([{ level: 0, ref: "B" }]);
	});

	it("skips a building's non-existent levels", () => {
		const graph = Graph.fromEntities([
			...square(1, 0, 0),
			way("w1", ring(1), { building: "yes", non_existent_levels: "13" }),
			...square(2, 0, 0),
			way("w2", ring(2), {
				indoor: "room",
				highway: "elevator",
				level: "12-14",
			}),
		]);
		expect(levels(graph).map((e) => e.level)).toEqual([12, 14]);
	});

	it("follows edits", () => {
		const store = new FeatureStore();
		const graph = Graph.fromEntities([
			...square(1, 0, 0),
			way("w1", ring(1), { indoor: "room", level: "0" }),
		]);
		expect(levels(graph, everywhere, store)).toEqual([{ level: 0 }]);
		const named = graph.replace(
			way("w1", ring(1), { indoor: "level", level: "1", "level:ref": "M" }),
		);
		expect(levels(named, everywhere, store)).toEqual([{ level: 1, ref: "M" }]);
		const moved = named.replace(node(nid(1, 1), {}, [80, 80]));
		expect(
			levels(moved, { west: 70, south: 70, east: 90, north: 90 }, store),
		).toEqual([{ level: 1, ref: "M" }]);
	});
});

describe("StoredFeatures.segmentsNear: sides to snap onto, on the shown level", () => {
	const sides = (store: FeatureStore, graph: Graph, level: number) =>
		store
			.update(graph)
			.segmentsNear({ west: -100, south: -100, east: 100, north: 100 }, level)
			.map((s) => `${s.a.id}-${s.b.id}`)
			.sort();

	it("gives each side of the ways drawn on the level once, even when shared", () => {
		// A wall along w1's side n11–n12, both on level 0.
		const graph = rooms().replace(
			way("w5", ["n12", "n11"], { indoor: "wall", level: "0" }),
		);
		const store = new FeatureStore();
		expect(sides(store, graph, 0)).toEqual(
			[
				"n11-n12",
				"n12-n13",
				"n13-n14",
				"n14-n11",
				"n21-n22",
				"n22-n23",
				"n23-n24",
				"n24-n21",
			].sort(),
		);
		// Only w2 is on level 1.
		expect(sides(store, graph, 1)).toEqual(
			["n21-n22", "n22-n23", "n23-n24", "n24-n21"].sort(),
		);
	});

	it("follows a moved node, and gives the way the side belongs to", () => {
		const store = new FeatureStore();
		sides(store, rooms(), 0);
		const moved = rooms().replace(node("n13", {}, [50, 50]));
		const near = store
			.update(moved)
			.segmentsNear({ west: 49, south: 49, east: 51, north: 51 }, 0);
		expect(near.map((s) => [s.way, s.a.id, s.b.id])).toEqual([
			["w1", "n12", "n13"],
			["w1", "n13", "n14"],
		]);
		expect(near[0]?.b.loc).toEqual([50, 50]);
	});
});

describe("StoredFeatures.labels: the label points sent to the map", () => {
	it("follows the features: one per labelled feature, kept while it is", () => {
		const store = new FeatureStore();
		const graph = rooms();
		const first = store.update(graph);
		expect([...first.labels.keys()]).toEqual(["w1"]);
		const label = first.labels.get("w1");

		const moved = graph.replace({
			...(graph.entity("w2") as Entity),
			tags: { indoor: "room", level: "0-2", ref: "B" },
		} as Entity);
		const next = store.update(moved);
		expect(next.labels.get("w1")).toBe(label);
		expect(next.labels.get("w2")?.properties["@label"]).toBe("B");
	});
});

describe("StoredFeatures.containersAt (M6)", () => {
	it("gives the level outlines and buildings whose extent holds a position, from an index", () => {
		const store = new FeatureStore();
		const graph = Graph.fromEntities([
			...square(1, 0, 0),
			way("w1", ring(1), { indoor: "room", level: "0" }),
			...square(2, 0, 0.5),
			way("w2", ring(2), { indoor: "level", level: "0" }),
			...square(3, 0, -0.5),
			way("w3", ring(3), { building: "yes" }),
			...square(4, 10, 0),
			way("w4", ring(4), { building: "yes" }),
			...square(5, 0, 0),
			way("w5", ring(5), { building: "no" }),
		]);
		const ids = (features: readonly IndoorFeature[]) =>
			features.map((f) => f.properties["@id"]).sort();
		expect(ids(store.update(graph).containersAt([0, 0]))).toEqual(["w2", "w3"]);
		// A building moved away is found no more.
		const moved = graph
			.replace(node(nid(3, 1), {}, [19, -1]))
			.replace(node(nid(3, 2), {}, [21, -1]))
			.replace(node(nid(3, 3), {}, [21, 1]))
			.replace(node(nid(3, 4), {}, [19, 1]));
		expect(ids(store.update(moved).containersAt([0, 0]))).toEqual(["w2"]);
		expect(ids(store.update(moved).containersAt([20, 0]))).toEqual(["w3"]);
	});
});

describe("FeatureStore: the areas in view", () => {
	it("gives the areas meeting an extent, kept up to date across edits", () => {
		const store = new FeatureStore();
		const graph = Graph.fromEntities([
			...rooms().entities(),
			node("n9", { amenity: "toilets", level: "0" }, [0.5, 0.5]),
		]);
		const ids = (features: { properties: { "@id": string } }[]) =>
			features.map((f) => f.properties["@id"]);
		const around = (x: number) => ({
			west: x - 2,
			south: -2,
			east: x + 2,
			north: 2,
		});

		const first = store.update(graph);
		expect(ids(first.areasIn(around(0)))).toEqual(["w1"]);
		expect(
			ids(first.areasIn({ west: -9, south: -9, east: 9, north: 9 })),
		).toEqual(["w1", "w2"]);
		const moved = store.update(
			graph
				.replace(node("n11", {}, [4.5, -1]))
				.replace(node("n14", {}, [4.5, 1])),
		);
		expect(ids(moved.areasIn(around(5)))).toEqual(["w1", "w2"]);
		expect(ids(store.update(graph.remove("w2")).areasIn(around(5)))).toEqual(
			[],
		);
	});
});
