import { describe, expect, it } from "vitest";
import type { SnapTarget } from "#lib/edit/precision/snap.ts";
import { msg } from "#lib/i18n/messages.ts";
import { node, way } from "#lib/osm/fixtures.ts";
import { Graph } from "#lib/osm/graph.ts";
import { placePoint } from "./place-point.ts";

/**
 * A building n1–n2–n3–n4, a room on level 0 sharing its side n1–n2, and a wall n5–n6 inside.
 */
const graph = () =>
	Graph.fromEntities([
		node("n1", {}, [0, 0]),
		node("n2", {}, [2, 0]),
		node("n3", {}, [2, 2]),
		node("n4", {}, [0, 2]),
		node("n5", {}, [1, 0]),
		node("n6", {}, [1, 2]),
		node("n7", { amenity: "toilets" }, [1.5, 1]),
		way("w1", ["n1", "n2", "n3", "n4", "n1"], { building: "yes" }),
		way("w2", ["n1", "n2", "n6", "n5", "n1"], { indoor: "room", level: "0" }),
		way("w3", ["n5", "n6"], { indoor: "wall", level: "0" }),
	]);

const side = (
	a: "n1" | "n5",
	b: "n2" | "n6",
	loc: [number, number],
): SnapTarget => ({
	kind: "segment",
	segment: {
		way: "w3",
		a: { id: a, loc: [0, 0] },
		b: { id: b, loc: [0, 0] },
	},
	loc,
});

describe("placePoint", () => {
	it("makes a door on an indoor side, in every way with that side", () => {
		const g = graph();
		const placed = placePoint(g, [1.01, 1], side("n5", "n6", [1, 1]), 0);
		expect(placed?.kind).toBe("door");
		expect(placed?.annotation).toEqual(msg("undo_add_door"));
		const after = placed?.action(g);
		const id = placed?.id ?? "n0";
		expect(after?.entity(id)).toMatchObject({
			loc: [1, 1],
			tags: { indoor: "door", door: "yes", level: "0" },
		});
		expect(after?.entity("w3")).toMatchObject({ nodes: ["n5", id, "n6"] });
		expect(after?.entity("w2")).toMatchObject({
			nodes: ["n1", "n2", "n6", id, "n5", "n1"],
		});
	});

	it("makes a gate in an indoor fence, which the user can make a turnstile (P6)", () => {
		const g = Graph.fromEntities([
			...graph().entities(),
			node("n8", {}, [0.2, 0.2]),
			node("n9", {}, [0.2, 1.8]),
			way("w4", ["n8", "n9"], { barrier: "fence", indoor: "yes", level: "0" }),
		]);
		const placed = placePoint(
			g,
			[0.2, 1],
			{
				kind: "segment",
				segment: {
					way: "w4",
					a: { id: "n8", loc: [0.2, 0.2] },
					b: { id: "n9", loc: [0.2, 1.8] },
				},
				loc: [0.2, 1],
			},
			0,
		);
		expect(placed?.kind).toBe("gate");
		expect(placed?.annotation).toEqual(msg("undo_add_gate"));
		const after = placed?.action(g);
		const id = placed?.id ?? "n0";
		// On the shown level, as osm-simple3d-editor needs to draw it.
		expect(after?.entity(id)?.tags).toEqual({ barrier: "gate", level: "0" });
		expect(after?.entity("w4")).toMatchObject({ nodes: ["n8", id, "n9"] });
	});

	it("makes an entrance on the building's outline, on the shown level", () => {
		// SIT (2026) tags entrances with entrance=* instead of indoor=door; indoor=door is kept
		// for viewers that only find doors by it (decided with the user, W4).
		const g = graph();
		const placed = placePoint(g, [0.5, 0], side("n1", "n2", [0.5, 0]), 0);
		expect(placed?.kind).toBe("entrance");
		const after = placed?.action(g);
		const id = placed?.id ?? "n0";
		expect(after?.entity(id)?.tags).toEqual({
			entrance: "yes",
			door: "yes",
			indoor: "door",
			level: "0",
		});
		// In the building and in the room along it.
		expect(after?.parentWays(id).map((w) => w.id)).toEqual(["w1", "w2"]);
	});

	it("turns an untagged corner into the door", () => {
		const g = graph();
		const placed = placePoint(
			g,
			[1, 0],
			{ kind: "node", id: "n5", loc: [1, 0] },
			0,
		);
		expect(placed?.id).toBe("n5");
		expect(placed?.action(g).entity("n5")?.tags).toEqual({
			indoor: "door",
			door: "yes",
			level: "0",
		});
	});

	it("makes a window instead of a door or entrance when asked (R7.4)", () => {
		const g = graph();
		const onWall = placePoint(g, [1.01, 1], side("n5", "n6", [1, 1]), 1, {
			window: true,
		});
		expect(onWall?.kind).toBe("window");
		expect(onWall?.annotation).toEqual(msg("undo_add_window"));
		const after = onWall?.action(g);
		expect(after?.entity(onWall?.id ?? "n0")).toMatchObject({
			loc: [1, 1],
			tags: { window: "yes", level: "1" },
		});
		expect(
			after?.entity("w3")?.type === "way" && after.entity("w3"),
		).toMatchObject({
			nodes: ["n5", onWall?.id, "n6"],
		});
		const corner = placePoint(
			g,
			[1, 0],
			{ kind: "node", id: "n5", loc: [1, 0] },
			0,
			{ window: true },
		);
		expect(corner?.action(g).entity("n5")?.tags).toEqual({
			window: "yes",
			level: "0",
		});
		// Off a wall a window means nothing: a point as usual.
		expect(placePoint(g, [5, 5], null, 0, { window: true })?.kind).toBe(
			"point",
		);
	});

	it("makes nothing on a node already tagged", () => {
		expect(
			placePoint(
				graph(),
				[1.5, 1],
				{ kind: "node", id: "n7", loc: [1.5, 1] },
				0,
			),
		).toBeNull();
	});

	it("makes a point on the shown level elsewhere, at a plan vertex when snapped to one", () => {
		const g = graph();
		const free = placePoint(g, [1.5, 1.5], null, 2);
		expect(free?.kind).toBe("point");
		expect(free?.action(g).entity(free.id)).toMatchObject({
			loc: [1.5, 1.5],
			tags: { level: "2" },
		});
		const onPlan = placePoint(
			g,
			[1.5, 1.5],
			{ kind: "plan", loc: [1.6, 1.6] },
			2,
		);
		expect(onPlan?.action(g).entity(onPlan.id)).toMatchObject({
			loc: [1.6, 1.6],
		});
	});
});
