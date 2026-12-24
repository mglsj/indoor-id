/**
 * Which drawn features are "inside" (R8, P1): in building mode those in the scope entered, in
 * map mode the indoor features that no building or level outline holds. Kept from one graph
 * to the next: only the features the feature store built again are checked again, so a drag
 * frame costs what it moved, not what is loaded.
 */
import type { IndoorFeature } from "#lib/map/features.ts";
import type { EntityId, Loc } from "#lib/osm/entity.ts";
import type { Extent } from "#lib/osm/geometry.ts";
import type { Graph } from "#lib/osm/graph.ts";
import { Outlines } from "#lib/validation/outlines.ts";
import { extentOfGeometry } from "#lib/view/geometry.ts";
import { inScope, isMapFeature, type Scope } from "./scope.ts";

/** What "inside" means: in a scope entered, or held by no outline (map mode, loose data). */
export type InsideRule =
	| { readonly scope: Scope }
	| { readonly scope: null; readonly entrances: boolean };

/** Outlines changed in one edit past which every feature is checked again. */
const MANY_OUTLINES = 64;

export class InsideTracker {
	/** The feature each id had when last checked (the store keeps unchanged ones). */
	readonly #seen = new Map<string, IndoorFeature>();
	/** Map mode: the middle each feature was checked at, null when it has none. */
	readonly #middles = new Map<string, Loc | null>();
	readonly #inside = new Set<string>();
	readonly #outlines = new Outlines();
	#result: ReadonlySet<EntityId> = new Set();
	#rule: InsideRule | null = null;

	/**
	 * The ids inside, for `features` (the feature store's, by id) of `graph`. The same set as
	 * last time when none changed, so a consumer comparing sets does nothing.
	 */
	update(
		graph: Graph,
		features: ReadonlyMap<string, IndoorFeature>,
		rule: InsideRule,
	): ReadonlySet<EntityId> {
		let recheck: ((id: string) => boolean) | null = null;
		if (!this.#rule || !sameRule(this.#rule, rule)) this.#reset();
		this.#rule = rule;
		if (!rule.scope) {
			// An outline changed: what it covered, before or after, is checked again.
			const extents = this.#outlines.update(graph);
			if (extents.length > MANY_OUTLINES) this.#reset();
			else if (extents.length > 0) {
				recheck = (id) => {
					const middle = this.#middles.get(id);
					return !!middle && extents.some((e) => contains(e, middle));
				};
			}
		}

		let changed = false;
		for (const [id, feature] of features) {
			if (this.#seen.get(id) === feature && !recheck?.(id)) continue;
			this.#seen.set(id, feature);
			const inside = rule.scope
				? inScope(graph, rule.scope, id as EntityId)
				: this.#unscoped(id, feature, rule.entrances);
			if (inside !== this.#inside.has(id)) {
				changed = true;
				if (inside) this.#inside.add(id);
				else this.#inside.delete(id);
			}
		}
		if (this.#seen.size > features.size) {
			for (const id of this.#seen.keys()) {
				if (features.has(id)) continue;
				this.#seen.delete(id);
				this.#middles.delete(id);
				if (this.#inside.delete(id)) changed = true;
			}
		}
		if (changed) this.#result = new Set(this.#inside) as Set<EntityId>;
		return this.#result;
	}

	#unscoped(id: string, feature: IndoorFeature, entrances: boolean): boolean {
		const { properties } = feature;
		const skipped = entrances
			? properties["@kind"] === "building"
			: isMapFeature(properties);
		const extent = skipped ? null : extentOfGeometry(feature.geometry);
		const middle: Loc | null = extent
			? [(extent.west + extent.east) / 2, (extent.south + extent.north) / 2]
			: null;
		this.#middles.set(id, middle);
		if (!middle) return false;
		return !this.#outlines
			.at(middle)
			.some((o) => o.building || o.indoor === "level");
	}

	#reset(): void {
		this.#seen.clear();
		this.#middles.clear();
	}
}

function contains(extent: Extent, [x, y]: Loc): boolean {
	return (
		x >= extent.west &&
		x <= extent.east &&
		y >= extent.south &&
		y <= extent.north
	);
}

/** Whether two rules pick the same features, given the same features (a scope by its rings). */
function sameRule(a: InsideRule, b: InsideRule): boolean {
	if (!a.scope || !b.scope) {
		return (
			!a.scope &&
			!b.scope &&
			(a as { entrances: boolean }).entrances ===
				(b as { entrances: boolean }).entrances
		);
	}
	if (a.scope === b.scope) return true;
	if (a.scope.id !== b.scope.id) return false;
	const ra = a.scope.rings;
	const rb = b.scope.rings;
	if (ra.length !== rb.length) return false;
	return ra.every((ring, i) => {
		const other = rb[i] as readonly Loc[];
		return (
			ring.length === other.length &&
			ring.every(
				(loc, j) =>
					loc[0] === (other[j] as Loc)[0] && loc[1] === (other[j] as Loc)[1],
			)
		);
	});
}
