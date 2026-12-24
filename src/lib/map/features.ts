/**
 * Turns the OSM graph into the GeoJSON drawn by the map. Each feature carries its tags plus:
 * - `@id`: the entity id (`w12`), used as the MapLibre feature id;
 * - `@lv`: the known levels it is on, as `;-1;0;0.5;`, or `*` when it has no level, so that a
 *   level switch is a filter change (`levelFilter`) rather than a data rebuild.
 */

import type {
	Feature,
	FeatureCollection,
	Geometry,
	MultiPolygon,
	Position,
} from "geojson";
import polylabel from "polylabel";
import {
	featureLevels,
	isFromBuildingLevels,
	unionOfLevels,
} from "#lib/levels/feature-levels.ts";
import {
	isOnLevel,
	type Levels,
	MAX_LEVEL_SPAN,
	wholeLevels,
} from "#lib/levels/levels.ts";
import { entityGeometry, isArea } from "#lib/osm/area.ts";
import {
	type Entity,
	isNewId,
	type Node,
	type NodeId,
	type Relation,
	type Way,
} from "#lib/osm/entity.ts";
import { isClosedRing, pointInRing } from "#lib/osm/geometry.ts";
import type { Graph } from "#lib/osm/graph.ts";
import { hasInterestingTags, type Tags } from "#lib/osm/tags.ts";
import type { Preset, PresetIndex } from "#lib/presets/presets.ts";
import {
	arrowOf,
	classify,
	doorWidth,
	entranceLabel,
	type GeometryType,
	iconFor,
	isBuildingOutline,
	isIndoorFence,
	isOpeningBarrier,
	isRestricted,
	labelFor,
	trackGauge,
} from "./classify.ts";
import type { FilterSpecification } from "./maplibre.ts";

export type FeatureProperties = Tags & { "@id": string; "@lv": string };
export type IndoorFeature = Feature<Geometry, FeatureProperties>;

export interface IndoorFeatures {
	readonly collection: FeatureCollection<Geometry, FeatureProperties>;
	/** Every level present in the data, sorted, including levels inside ranges. */
	readonly levels: number[];
}

export interface BuildOptions {
	/** Names of the icons the map can show (see `iconFor`). */
	readonly icons?: ReadonlySet<string>;
	/** Presets, whose icons the map shows when it has them. */
	readonly presets?: Pick<PresetIndex, "match">;
	/** Labels in this language where mapped (`name:<locale>`; the viewer's, R7.5). */
	readonly locale?: string;
}

export function buildFeatures(
	graph: Graph,
	options: BuildOptions = {},
): IndoorFeatures {
	const drafts: FeatureDraft[] = [];
	for (const entity of graph.entities()) {
		const draft = draftOf(graph, entity, options);
		if (draft) drafts.push(draft);
	}
	const levels = knownLevels(drafts.map(listedLevels));
	const features = drafts.map((draft) => encodeFeature(draft, levels));
	return { collection: { type: "FeatureCollection", features }, levels };
}

/** A feature before its `@lv`, which depends on the levels of the whole data. */
export interface FeatureDraft {
	readonly id: string;
	readonly geometry: Geometry;
	readonly properties: Tags;
	readonly levels: Levels | null;
	/**
	 * Whether its levels are listed in the level switcher: not a building's
	 * `building:levels`, which may count 25 floors without a room mapped on any.
	 */
	readonly listed: boolean;
}

/** The levels a feature brings to the switcher. */
export function listedLevels(draft: FeatureDraft): Levels | null {
	return draft.listed ? draft.levels : null;
}

/** An entity's feature without its `@lv`, or null when it isn't drawn. */
export function draftOf(
	graph: Graph,
	entity: Entity,
	{ icons = NO_ICONS, presets, locale }: BuildOptions,
): FeatureDraft | null {
	const geometry = geometryOf(graph, entity);
	if (!geometry) return null;
	const preset = presets?.match(entity.tags, entityGeometry(graph, entity));
	const drawing = drawingProperties(
		entity.tags,
		geometry,
		icons,
		preset,
		locale,
	);
	if (drawing["@kind"] === "poi" && isGateInFence(graph, entity)) {
		drawing["@kind"] = "door";
	}
	return {
		id: entity.id,
		geometry,
		properties: { ...entity.tags, ...drawing },
		...levelsOf(graph, entity),
	};
}

/**
 * A gate or turnstile without levels of its own on an indoor fence: an opening in it, on the
 * fence's levels, as a door in a wall is (P6).
 */
function isGateInFence(graph: Graph, entity: Entity): boolean {
	return (
		entity.type === "node" &&
		isOpeningBarrier(entity.tags) &&
		graph.parentWays(entity.id).some((way) => isIndoorFence(way.tags))
	);
}

/**
 * An entity's levels (see `featureLevels`); a vertex without any takes those of its ways (a
 * door on a level 1 wall is on level 1), but not a building's `building:levels`.
 */
function levelsOf(
	graph: Graph,
	entity: Entity,
): Pick<FeatureDraft, "levels" | "listed"> {
	const own = ownLevels(graph, entity);
	if (own || entity.type !== "node") {
		return { levels: own, listed: !isFromBuildingLevels(entity.tags) };
	}
	return { levels: wayLevels(graph, entity), listed: true };
}

function ownLevels(graph: Graph, entity: Entity): Levels | null {
	return featureLevels(entity.tags, () =>
		graph.parentRelations(entity.id).map((r) => r.tags),
	);
}

function wayLevels(graph: Graph, node: Node): Levels | null {
	return unionOfLevels(
		graph
			.parentWays(node.id)
			.filter((way) => !isFromBuildingLevels(way.tags))
			.map((way) => ownLevels(graph, way)),
	);
}

const NO_ICONS: ReadonlySet<string> = new Set();

/** The feature drawn, its levels among the `known` levels of the data. */
export function encodeFeature(
	{ id, geometry, properties, levels }: FeatureDraft,
	known: readonly number[],
): IndoorFeature {
	return {
		type: "Feature",
		geometry,
		properties: {
			...properties,
			"@id": id,
			"@lv": encodeLevels(levels, known),
		},
	};
}

/** MapLibre's tile size: a zoom level's world is 512 · 2^zoom pixels wide. */
const WORLD_AT_17 = 512 * 2 ** 17;
const EARTH_CIRCUMFERENCE = 2 * Math.PI * 6378137;

/**
 * A length on the ground in pixels at zoom 17, at a latitude in degrees: Web Mercator stretches
 * lengths by 1 / cos(latitude). The style scales it with the zoom.
 */
export function pixelsAtZ17(metres: number, lat: number): number {
	const stretch = 1 / Math.cos((lat * Math.PI) / 180);
	return (metres * stretch * WORLD_AT_17) / EARTH_CIRCUMFERENCE;
}

/**
 * Properties the style uses: `@kind`, and when relevant `@icon`, `@label`, `@entrance` (an
 * entrance's label in the viewer, P6), `@restricted`,
 * `@building` for the building outlines floor plans are placed against, `@part` for building
 * parts (drawn as buildings, in a colour of their own), `@arrow` for lines
 * with a direction (P5.3.8), `@door-r17`, a door's half width in pixels at zoom 17, and
 * `@rail-r17`, half a railway track's gauge in pixels at zoom 17 (its rails, V.3).
 */
function drawingProperties(
	tags: Tags,
	geometry: Geometry,
	icons: ReadonlySet<string>,
	preset: Preset | undefined,
	locale?: string,
): Record<string, string> {
	const type = geometry.type as GeometryType;
	const kind = classify(tags, type);
	const props: Record<string, string> = { "@kind": kind };
	const icon = iconFor(tags, icons, preset);
	if (icon) props["@icon"] = icon;
	const label = labelFor(tags, locale);
	if (label) props["@label"] = label;
	const entrance = type === "Point" ? entranceLabel(tags) : null;
	if (entrance) props["@entrance"] = entrance;
	if (isRestricted(tags)) props["@restricted"] = "yes";
	if (isBuildingOutline(tags, type)) props["@building"] = "yes";
	else if (kind === "building" && tags["building:part"] !== undefined) {
		props["@part"] = "yes";
	}
	if (type === "LineString") {
		const arrow = arrowOf(tags);
		if (arrow) props["@arrow"] = arrow;
	}
	const width =
		(kind === "door" || kind === "window") && type === "Point"
			? doorWidth(tags)
			: null;
	if (width !== null && geometry.type === "Point") {
		const lat = geometry.coordinates[1] ?? 0;
		props["@door-r17"] = pixelsAtZ17(width / 2, lat).toFixed(3);
	}
	const gauge = type === "LineString" ? trackGauge(tags) : null;
	if (gauge !== null && geometry.type === "LineString") {
		const lat = geometry.coordinates[0]?.[1] ?? 0;
		props["@rail-r17"] = pixelsAtZ17(gauge / 2, lat).toFixed(4);
	}
	return props;
}

/**
 * Where a feature's label and icon go, or null when it has neither: a point where it is, an
 * area at the point of its largest polygon farthest from its edges (polylabel). MapLibre would
 * put one at that point of each tile's piece of an area, so a room crossing a tile edge got two
 * labels that moved as the map zoomed; label points, sent as a source of their own, get one.
 */
export function labelPoint(feature: IndoorFeature): IndoorFeature | null {
	const p = feature.properties;
	if (
		p["@label"] === undefined &&
		p["@icon"] === undefined &&
		p["@entrance"] === undefined
	)
		return null;
	const { geometry } = feature;
	if (geometry.type === "Point") return feature;
	const polygons =
		geometry.type === "Polygon"
			? [geometry.coordinates]
			: geometry.type === "MultiPolygon"
				? geometry.coordinates
				: [];
	const largest = polygons
		.map((polygon) => ({ polygon, area: Math.abs(ringArea(polygon[0] ?? [])) }))
		.sort((a, b) => b.area - a.area)[0]?.polygon;
	if (!largest?.[0]?.length) return null;
	return {
		type: "Feature",
		geometry: { type: "Point", coordinates: poleOf(largest) },
		properties: { ...p, "@area": "yes" },
	};
}

/** Twice the signed area of a ring, in degrees². */
function ringArea(ring: readonly Position[]): number {
	let sum = 0;
	for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
		const [x1 = 0, y1 = 0] = ring[j] ?? [];
		const [x2 = 0, y2 = 0] = ring[i] ?? [];
		sum += (x1 - x2) * (y1 + y2);
	}
	return sum;
}

/** About 5 cm in degrees of latitude: finer than any room. */
const LABEL_PRECISION = 5e-7;

/** polylabel's pole, with longitudes scaled so that a degree east is as long as one north. */
function poleOf(polygon: readonly Position[][]): Position {
	const lat = ((polygon[0]?.[0]?.[1] ?? 0) * Math.PI) / 180;
	const scale = Math.cos(lat) || 1;
	const rings = polygon.map((ring) =>
		ring.map(([x = 0, y = 0]): [number, number] => [x * scale, y]),
	);
	const [x, y] = polylabel(rings, LABEL_PRECISION);
	return [x / scale, y];
}

/** MapLibre filter keeping the features on `level`, and those without level information. */
export function levelFilter(level: number): FilterSpecification {
	return [
		"any",
		["==", ["get", "@lv"], "*"],
		["in", `;${String(level)};`, ["get", "@lv"]],
	];
}

/**
 * The known levels a feature is on, plus the whole levels inside its own ranges: the shown
 * level may be one no listed feature is on (a building's `building:levels`, a level the
 * switcher fills between others, or one stepped to with nothing listed in view), and a
 * building counting 6 floors is still drawn on its 5th.
 */
function encodeLevels(levels: Levels | null, known: readonly number[]): string {
	if (!levels) return "*";
	const on = new Set(known.filter((l) => isOnLevel(levels, l)));
	for (const range of levels) {
		// A stray huge range (`building:levels=100000`) is drawn on the known levels it covers.
		if (range.max - range.min > MAX_LEVEL_SPAN) continue;
		for (const l of wholeLevels(range)) on.add(l);
	}
	return `;${[...on]
		.map((l) => (Object.is(l, -0) ? 0 : l))
		.sort((a, b) => a - b)
		.map(String)
		.join(";")};`;
}

/** Single levels and range ends, plus whole levels inside ranges (see `wholeLevels`). */
export function knownLevels(all: readonly (Levels | null)[]): number[] {
	const set = new Set<number>();
	for (const levels of all) {
		for (const range of levels ?? []) {
			for (const l of wholeLevels(range)) set.add(l);
		}
	}
	return [...set].map((l) => (Object.is(l, -0) ? 0 : l)).sort((a, b) => a - b);
}

function geometryOf(graph: Graph, entity: Entity): Geometry | null {
	// An untagged vertex is its way's geometry, and an untagged member way is drawn as its
	// relation. A point or way with no tags but its `level` and nothing holding it (just
	// placed or drawn) is drawn plainly, as iD does, so it can be seen, selected and tagged.
	if (!hasInterestingTags(entity.tags) && !isLoose(graph, entity)) return null;
	switch (entity.type) {
		case "node":
			return { type: "Point", coordinates: [...entity.loc] };
		case "way": {
			const coordinates = coordinatesOf(graph, entity.nodes);
			if (!coordinates || coordinates.length < 2) return null;
			return isClosedRing(entity) && isArea(entity.tags)
				? { type: "Polygon", coordinates: [coordinates] }
				: { type: "LineString", coordinates };
		}
		case "relation":
			// A bare multipolygon (`type` only, the tags on its outer way) is drawn as that way.
			return entity.tags.type === "multipolygon" &&
				Object.keys(entity.tags).some((key) => key !== "type")
				? multipolygon(graph, entity)
				: null;
	}
}

/**
 * A point or way that nothing holds (a node in no way, a way in no relation) and that was
 * placed in this session or still has a tag (its `level`): bare leftovers in downloaded data
 * stay hidden.
 */
function isLoose(graph: Graph, entity: Entity): boolean {
	if (!isNewId(entity.id) && Object.keys(entity.tags).length === 0)
		return false;
	switch (entity.type) {
		case "node":
			return graph.parentWays(entity.id).length === 0;
		case "way":
			return graph.parentRelations(entity.id).length === 0;
		case "relation":
			return false;
	}
}

function coordinatesOf(
	graph: Graph,
	nodes: readonly NodeId[],
): Position[] | null {
	const coordinates: Position[] = [];
	for (const id of nodes) {
		const node = graph.entity(id);
		if (node?.type !== "node") return null;
		coordinates.push([...node.loc]);
	}
	return coordinates;
}

function multipolygon(graph: Graph, relation: Relation): MultiPolygon | null {
	const ringsOf = (role: string) =>
		joinRings(
			relation.members
				.filter((m) => m.role === role || (role === "outer" && m.role === ""))
				.map((m) => graph.entity(m.ref))
				.filter((e): e is Way => e?.type === "way")
				.map((w) => w.nodes),
		)
			.map((ring) => coordinatesOf(graph, ring))
			.filter((ring): ring is Position[] => ring !== null);

	const outers = ringsOf("outer");
	if (outers.length === 0) return null;
	const polygons: Position[][][] = outers.map((outer) => [outer]);
	// An inner ring goes in the outer holding most of its nodes: a node on the outer itself
	// (an inner touching it) can test either way, so one node can't decide.
	for (const inner of ringsOf("inner")) {
		let container = polygons[0];
		let most = 0;
		for (const polygon of polygons) {
			const outer = polygon[0];
			if (!outer) continue;
			const count = inner.filter((point) => pointInRing(point, outer)).length;
			if (count > most) [container, most] = [polygon, count];
		}
		container?.push(inner);
	}
	return { type: "MultiPolygon", coordinates: polygons };
}

/** Joins way node lists end to end into closed rings; unclosable pieces are dropped. */
function joinRings(ways: readonly (readonly NodeId[])[]): NodeId[][] {
	const remaining = ways.filter((w) => w.length > 1).map((w) => [...w]);
	const rings: NodeId[][] = [];
	while (remaining.length > 0) {
		const ring = remaining.shift() as NodeId[];
		while (ring[0] !== ring.at(-1)) {
			const end = ring.at(-1);
			const next = remaining.findIndex((w) => w[0] === end || w.at(-1) === end);
			if (next < 0) break;
			const [way] = remaining.splice(next, 1) as [NodeId[]];
			ring.push(...(way[0] === end ? way : way.reverse()).slice(1));
		}
		if (ring.length > 3 && ring[0] === ring.at(-1)) rings.push(ring);
	}
	return rings;
}
