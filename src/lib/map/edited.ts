/**
 * Which features were edited, and how, for iD's "Highlight changes" (`svg/lines.js`,
 * `svg/areas.js`): added, retagged, or reshaped (moved nodes, nodes added or removed). A way
 * whose untagged nodes moved counts as reshaped, as do the ways using a moved tagged node.
 * Pure. `EditedTracker` follows a graph from edit to edit, working out again only what changed
 * (R8, P3): `editedFeatures` scans every local edit.
 */
import {
	type Entity,
	type EntityId,
	type NodeId,
	sameContent,
	sameTags,
} from "#lib/osm/entity.ts";
import type { Graph } from "#lib/osm/graph.ts";
import type { EditKind } from "./style/layers.ts";

export function editedFeatures(graph: Graph): Map<EntityId, EditKind> {
	const edited = new Map<EntityId, EditKind>();
	const base = graph.base();
	const { created, modified } = graph.changes();
	for (const entity of created) edited.set(entity.id, "added");
	const reshaped = (id: EntityId) => {
		if (!edited.has(id)) edited.set(id, "geometry");
	};
	for (const entity of modified) {
		const before = base.entity(entity.id);
		if (before && !sameTags(before.tags, entity.tags)) {
			edited.set(entity.id, "retagged");
		}
	}
	for (const entity of modified) {
		const before = base.entity(entity.id);
		if (entity.type === "node") {
			const moved =
				before?.type === "node" &&
				(before.loc[0] !== entity.loc[0] || before.loc[1] !== entity.loc[1]);
			if (!moved) continue;
			if (Object.keys(entity.tags).length > 0) reshaped(entity.id);
			for (const way of graph.parentWays(entity.id)) reshaped(way.id);
		} else if (
			before &&
			!sameContent({ ...entity, tags: before.tags }, before)
		) {
			reshaped(entity.id);
		}
	}
	return edited;
}

/** `editedFeatures`, kept from one graph to the next. */
export class EditedTracker {
	#graph: Graph | null = null;
	#edited: Map<EntityId, EditKind> = new Map();

	/** The features edited in `graph`; the same map as last time when none changed. */
	update(graph: Graph): ReadonlyMap<EntityId, EditKind> {
		const previous = this.#graph;
		this.#graph = graph;
		if (previous === graph) return this.#edited;
		if (!previous || previous.base() !== graph.base()) {
			this.#edited = editedFeatures(graph);
			return this.#edited;
		}
		const changed = graph.changedSince(previous);
		if (changed.size === 0) return this.#edited;
		// A node's ways, before and after: a moved node reshapes them.
		const affected = new Set<EntityId>(changed);
		for (const id of changed) {
			for (const g of [previous, graph]) {
				if (g.entity(id)?.type === "node") {
					for (const way of g.parentWays(id as NodeId)) affected.add(way.id);
				}
			}
		}
		let edited: Map<EntityId, EditKind> | null = null;
		for (const id of affected) {
			const kind = editKind(graph, id);
			if ((kind ?? undefined) === this.#edited.get(id)) continue;
			edited ??= new Map(this.#edited);
			if (kind) edited.set(id, kind);
			else edited.delete(id);
		}
		if (edited) this.#edited = edited;
		return this.#edited;
	}
}

/** How one entity was edited, as `editedFeatures` tells it; null when it wasn't. */
function editKind(graph: Graph, id: EntityId): EditKind | null {
	const entity = graph.entity(id);
	if (!entity) return null;
	const base = graph.base();
	const before = base.entity(id);
	if (!before) return "added";
	if (!sameTags(before.tags, entity.tags)) return "retagged";
	if (entity.type === "node") {
		return Object.keys(entity.tags).length > 0 && moved(before, entity)
			? "geometry"
			: null;
	}
	if (!sameContent({ ...entity, tags: before.tags }, before)) return "geometry";
	if (entity.type === "way") {
		for (const node of entity.nodes) {
			const now = graph.entity(node);
			const then = base.entity(node);
			if (now && then && moved(then, now)) return "geometry";
		}
	}
	return null;
}

function moved(before: Entity, after: Entity): boolean {
	return (
		before.type === "node" &&
		after.type === "node" &&
		(before.loc[0] !== after.loc[0] || before.loc[1] !== after.loc[1])
	);
}
