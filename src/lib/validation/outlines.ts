/**
 * The building and indoor outlines of a graph, by position, for the checks that depend on
 * where a feature is (inside a room, on the outer wall). Kept from one graph to the next like
 * the map's features: after an edit only the outlines it touched are indexed again.
 */
import RBush from "rbush";
import { featureLevels } from "#lib/levels/feature-levels.ts";
import { nonExistentLevels } from "#lib/levels/level-names.ts";
import type { Levels } from "#lib/levels/levels.ts";
import {
	type EntityId,
	entityType,
	type Loc,
	type Way,
	type WayId,
} from "#lib/osm/entity.ts";
import {
	distanceToLine,
	type Extent,
	extentOf,
	isClosedRing,
	type Point,
	pointInRing,
	wayLocs,
} from "#lib/osm/geometry.ts";
import type { Graph } from "#lib/osm/graph.ts";

/** Indoor values drawn as spaces a feature can be in. */
const INDOOR_SPACES = new Set(["room", "area", "corridor", "level"]);

export interface Outline {
	readonly id: WayId;
	/** Whether the way outlines a building (`building=*` other than `no`). */
	readonly building: boolean;
	/** Whether it outlines a building part (`building:part=*` other than `no`), W2. */
	readonly part?: boolean;
	/** Its `indoor=room|area|corridor|level`, if any. */
	readonly indoor?: string;
	readonly ring: readonly Loc[];
	readonly extent: Extent;
	/** Its levels (own tags or parent relations), or null without any. */
	readonly levels: Levels | null;
	/** A building's `non_existent_levels`, if readable. */
	readonly nonExistent?: Levels;
	/** A building's levels (`building:levels`, `min_level`/`max_level`…), if it says. */
	readonly buildingLevels?: Levels;
	/** An indoor space's number (`ref`), for `duplicate-ref`. */
	readonly ref?: string;
}

/**
 * A ring of a wall area: a closed `indoor=wall` + `area=yes` way, or a way of an `indoor=wall`
 * multipolygon (`id` is then the relation's). For `wall-twice`, R7.3.
 */
export interface WallRing {
	readonly id: EntityId;
	readonly ring: readonly Loc[];
	readonly levels: Levels | null;
}

interface WallItem {
	readonly minX: number;
	readonly minY: number;
	readonly maxX: number;
	readonly maxY: number;
	readonly wall: WallRing;
}

interface Item {
	readonly minX: number;
	readonly minY: number;
	readonly maxX: number;
	readonly maxY: number;
	readonly outline: Outline;
}

/** Degrees of latitude per metre, near enough for a search box. */
const DEGREES_PER_METRE = 1 / 111_000;

export class Outlines {
	#graph: Graph | null = null;
	readonly #index = new RBush<Item>();
	readonly #items = new Map<EntityId, Item>();
	readonly #walls = new RBush<WallItem>();
	readonly #wallItems = new Map<EntityId, WallItem[]>();

	/** The outlines of `graph`, indexed at once. */
	static of(graph: Graph): Outlines {
		const outlines = new Outlines();
		outlines.update(graph);
		return outlines;
	}

	/**
	 * Follows `graph`, indexing again only the ways an edit since the last call touched (all
	 * of them the first time, or after most of the data changed). Returns the extents of the
	 * outlines that changed, as they were and as they are.
	 */
	update(graph: Graph): Extent[] {
		const previous = this.#graph;
		this.#graph = graph;
		if (previous === graph) return [];
		const changed = previous ? graph.changedSince(previous) : null;
		if (!previous || !changed || changed.size > this.#items.size / 2 + 100) {
			const extents = [
				...[...this.#items.values()].map((i) => i.outline.extent),
				...[...this.#wallItems.values()].flat().map(extentOfItem),
			];
			this.#index.clear();
			this.#items.clear();
			this.#walls.clear();
			this.#wallItems.clear();
			const items: Item[] = [];
			const walls: WallItem[] = [];
			for (const entity of graph.entities()) {
				if (entity.type !== "way") continue;
				const wallItems = wallItemsOf(graph, entity);
				if (wallItems.length > 0) {
					walls.push(...wallItems);
					this.#wallItems.set(entity.id, wallItems);
				}
				const item = itemOf(graph, entity);
				if (!item) continue;
				items.push(item);
				this.#items.set(entity.id, item);
			}
			this.#index.load(items);
			this.#walls.load(walls);
			return [
				...extents,
				...items.map((i) => i.outline.extent),
				...walls.map(extentOfItem),
			];
		}
		const ways = new Set<WayId>();
		for (const id of changed) {
			for (const g of [previous, graph]) {
				const entity = g.entity(id);
				if (entity?.type === "way") ways.add(entity.id);
				else if (entity?.type === "node") {
					for (const way of g.parentWays(entity.id)) ways.add(way.id);
				} else if (entity?.type === "relation") {
					// A multipolygon's level is its outer ways'.
					for (const m of entity.members) {
						if (entityType(m.ref) === "way") ways.add(m.ref as WayId);
					}
				}
			}
		}
		const extents: Extent[] = [];
		for (const id of ways) {
			const old = this.#items.get(id);
			// A room's number is compared with the other rooms of its building (duplicate-ref).
			if (old?.outline.ref !== undefined)
				extents.push(...this.#buildingsOf(old));
			if (old) {
				this.#index.remove(old);
				this.#items.delete(id);
				extents.push(old.outline.extent);
			}
			const way = graph.entity(id);
			const item = way?.type === "way" ? itemOf(graph, way) : null;
			if (item) {
				this.#index.insert(item);
				this.#items.set(id, item);
				extents.push(item.outline.extent);
				if (item.outline.ref !== undefined)
					extents.push(...this.#buildingsOf(item));
			}
			for (const old of this.#wallItems.get(id) ?? []) {
				this.#walls.remove(old);
				extents.push(extentOfItem(old));
			}
			const walls = way?.type === "way" ? wallItemsOf(graph, way) : [];
			if (walls.length > 0) this.#wallItems.set(id, walls);
			else this.#wallItems.delete(id);
			for (const wall of walls) {
				this.#walls.insert(wall);
				extents.push(extentOfItem(wall));
			}
		}
		return extents;
	}

	/** The extents of the buildings an outline lies in. */
	#buildingsOf(item: Item): Extent[] {
		const { extent } = item.outline;
		return this.#index
			.search(item)
			.filter(
				(b) =>
					b.outline.building &&
					b.minX <= extent.west &&
					b.minY <= extent.south &&
					b.maxX >= extent.east &&
					b.maxY >= extent.north,
			)
			.map((b) => b.outline.extent);
	}

	/** The outline of a way, if it is one. */
	get(id: EntityId): Outline | undefined {
		return this.#items.get(id)?.outline;
	}

	/** The outlines whose area holds `point`. */
	at(point: Point): Outline[] {
		const [x = 0, y = 0] = point;
		return this.#index
			.search({ minX: x, minY: y, maxX: x, maxY: y })
			.map((i) => i.outline)
			.filter((o) => pointInRing(point, o.ring));
	}

	/** The outlines whose line passes within `metres` of `point`. */
	near(point: Point, metres: number): Outline[] {
		const [x = 0, y = 0] = point;
		const dy = metres * DEGREES_PER_METRE;
		const dx = dy / Math.max(Math.cos((y * Math.PI) / 180), 0.01);
		return this.#index
			.search({ minX: x - dx, minY: y - dy, maxX: x + dx, maxY: y + dy })
			.map((i) => i.outline)
			.filter((o) => distanceToLine(point, o.ring) <= metres);
	}

	/** The rings of wall areas whose extent overlaps `extent` (R7.3). */
	wallsWithin(extent: Extent): WallRing[] {
		return this.#walls
			.search({
				minX: extent.west,
				minY: extent.south,
				maxX: extent.east,
				maxY: extent.north,
			})
			.map((i) => i.wall);
	}

	/** The outlines whose extent overlaps `extent`. */
	within(extent: Extent): Outline[] {
		return this.#index
			.search({
				minX: extent.west,
				minY: extent.south,
				maxX: extent.east,
				maxY: extent.north,
			})
			.map((i) => i.outline);
	}
}

function extentOfItem(item: {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
}): Extent {
	return {
		west: item.minX,
		south: item.minY,
		east: item.maxX,
		north: item.maxY,
	};
}

/** The wall rings a way is: its own as a wall area, and one per wall multipolygon holding it. */
function wallItemsOf(graph: Graph, way: Way): WallItem[] {
	const walls: WallRing[] = [];
	const { tags } = way;
	if (tags.indoor === "wall" && tags.area === "yes" && isClosedRing(way)) {
		walls.push({
			id: way.id,
			ring: wayLocs(graph, way),
			levels: featureLevels(tags),
		});
	}
	for (const relation of graph.parentRelations(way.id)) {
		const { tags: r } = relation;
		if (r.type !== "multipolygon" || r.indoor !== "wall") continue;
		walls.push({
			id: relation.id,
			ring: wayLocs(graph, way),
			levels: featureLevels(r),
		});
	}
	return walls.flatMap((wall) => {
		const extent = extentOf(wall.ring);
		return extent && wall.ring.length >= 2
			? [
					{
						minX: extent.west,
						minY: extent.south,
						maxX: extent.east,
						maxY: extent.north,
						wall,
					},
				]
			: [];
	});
}

function itemOf(graph: Graph, way: Way): Item | null {
	const { tags } = way;
	const building = tags.building !== undefined && tags.building !== "no";
	const part =
		!building &&
		tags["building:part"] !== undefined &&
		tags["building:part"] !== "no";
	const indoor =
		tags.indoor !== undefined && INDOOR_SPACES.has(tags.indoor)
			? tags.indoor
			: undefined;
	if ((!building && !part && !indoor) || !isClosedRing(way)) return null;
	const ring = wayLocs(graph, way);
	const extent = extentOf(ring);
	if (!extent || ring.length < 4) return null;
	const nonExistent = building ? nonExistentLevels(tags) : null;
	// A building's own `level` says where it is drawn, not which levels it has. A part's
	// levels count too: an underground part may reach beyond the outline (forum t/137537).
	const buildingLevels =
		(building || part) &&
		tags.level === undefined &&
		tags.repeat_on === undefined
			? featureLevels(tags)
			: null;
	const outline: Outline = {
		id: way.id,
		building,
		...(part && { part }),
		indoor,
		ring,
		extent,
		levels: indoor
			? featureLevels(tags, () =>
					graph.parentRelations(way.id).map((r) => r.tags),
				)
			: null,
		...(nonExistent && { nonExistent }),
		...(buildingLevels && { buildingLevels }),
		...(indoor && tags.ref !== undefined && { ref: tags.ref }),
	};
	return {
		minX: extent.west,
		minY: extent.south,
		maxX: extent.east,
		maxY: extent.north,
		outline,
	};
}
