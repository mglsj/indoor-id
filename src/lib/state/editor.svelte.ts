/**
 * The editor: its parts put together, and what the UI reads across them. `history` holds the
 * graph and its undo steps, `selection` the selected and hovered features, `sync` the OSM API,
 * `catalog` presets, tag upgrades and web services. Components get it with `getEditor()`;
 * edits made from the UI are in `commands.ts`.
 */

import { createContext } from "svelte";
import type { MapLoaderOptions } from "#lib/api/map-loader.ts";
import { scopeFloors } from "#lib/edit/scope.ts";
import type { UnmappedFloor } from "#lib/edit/unmapped-floor.ts";
import type { Levels } from "#lib/levels/levels.ts";
import { FeatureStore, type StoredFeatures } from "#lib/map/feature-store.ts";
import { AVAILABLE_ICONS } from "#lib/map/style/icons.ts";
import type { Entity, EntityId } from "#lib/osm/entity.ts";
import { Graph } from "#lib/osm/graph.ts";
import type { Preset, PresetGeometry } from "#lib/presets/presets.ts";
import { RefSequences } from "#lib/presets/sequence.ts";
import { uploadIssues } from "#lib/validation/upload-issues.ts";
import type { Issue } from "#lib/validation/validate.ts";
import { Validator } from "#lib/validation/validator.ts";
import { Catalog, type CatalogOptions } from "./catalog.svelte.ts";
import {
	DataSync,
	type DataSyncOptions,
	type SyncApi,
} from "./data-sync.svelte.ts";
import { EditHistory } from "./edit-history.svelte.ts";
import { BuildingScope } from "./scope.svelte.ts";
import { Selection } from "./selection.svelte.ts";

export type { LoadStatus } from "./data-sync.svelte.ts";

export interface EditorOptions {
	readonly api: SyncApi;
	/** Data is only downloaded from this zoom level. */
	readonly minZoom: number;
	/** Presets, upgrades and web services: given, or loaded from the schema. */
	readonly catalog?: Catalog | CatalogOptions;
	/** When downloaded data is handed over (the next frame by default). */
	readonly schedule?: MapLoaderOptions["schedule"];
	/** How tiles are downloaded (`DataSyncOptions.loader`). */
	readonly loader?: DataSyncOptions["loader"];
	/** What each upload changed on the server. */
	readonly onupload?: DataSyncOptions["onupload"];
	/** Map labels in this language where mapped (the viewer's UI language, R7.5). */
	readonly nameLocale?: string;
}

/** Indoor spaces numbered like rooms. */
const ROOM_SPACES = new Set(["room", "area", "corridor"]);

export class Editor {
	readonly selection = new Selection();
	/** Undo and redo select again what each step had selected. */
	readonly history = new EditHistory(Graph.fromEntities([]), {
		selection: this.selection,
	});
	readonly catalog: Catalog;
	readonly sync: DataSync;
	/** The building entered in building mode, or none in map mode (B). */
	readonly scope = new BuildingScope(() => this.graph);
	/** Room numbers typed in this session, for the next room's suggestion. */
	readonly #refs = new RefSequences();
	/**
	 * The drawn features shown unfaded (B.1): in a building, those in it; on the map, indoor
	 * features no building or level outline holds, which can't be entered; in the loose scope
	 * (B.3), those and the entrances.
	 */
	readonly inside: ReadonlySet<EntityId>;
	/**
	 * The floors of the building entered (its `building:levels` and its parts'), which the level
	 * switcher offers even where nothing is mapped; null in map mode.
	 */
	readonly floors: Levels | null;

	/** The map's features, built again only for what each change touched. */
	readonly features: StoredFeatures;
	/**
	 * The selected entity, or null when nothing, several features or something deleted is
	 * selected: the Inspector edits one feature.
	 */
	readonly selected = $derived(
		this.selection.single
			? (this.graph.entity(this.selection.single) ?? null)
			: null,
	);

	/**
	 * The unmapped floor selected (P5.4a): part of a level no room, corridor or area covers,
	 * not a feature yet. Selecting features drops it.
	 */
	floor = $state.raw<UnmappedFloor | null>(null);

	readonly #validator = new Validator();
	/** The same checks on the downloaded data, to tell the issues an edit made. */
	readonly #baseValidator = new Validator();

	constructor({
		api,
		minZoom,
		catalog,
		schedule,
		loader,
		onupload,
		nameLocale,
	}: EditorOptions) {
		this.catalog = catalog instanceof Catalog ? catalog : new Catalog(catalog);
		const store = new FeatureStore();
		this.features = $derived(
			store.update(this.graph, {
				icons: AVAILABLE_ICONS,
				presets: this.catalog.presets ?? undefined,
				...(nameLocale && { locale: nameLocale }),
			}),
		);
		this.inside = $derived(
			this.scope.current
				? this.scope.members(this.features.byId.keys() as Iterable<EntityId>)
				: (this.scope.unscoped(this.features.byId.values(), {
						entrances: this.scope.loose,
					}) as Set<EntityId>),
		);
		this.floors = $derived(
			this.scope.current
				? scopeFloors(this.graph, this.scope.current, this.inside)
				: null,
		);
		this.sync = new DataSync({
			api,
			minZoom,
			history: this.history,
			selection: this.selection,
			schedule,
			loader,
			onupload,
		});
	}

	/** The current graph (the history's). */
	get graph(): Graph {
		return this.history.graph;
	}

	/** Selects features; a field being typed in no longer folds into the last step. */
	select(ids: EntityId | readonly EntityId[] | null): void {
		this.history.endTyping();
		this.floor = null;
		this.selection.select(ids);
	}

	/** Selects an unmapped floor instead of features, or nothing (null). */
	selectFloor(floor: UnmappedFloor | null): void {
		this.select(null);
		this.floor = floor;
	}

	geometryOf(entity: Entity): PresetGeometry {
		return this.catalog.geometryOf(this.graph, entity);
	}

	presetOf(entity: Entity): Preset | undefined {
		return this.catalog.presetOf(this.graph, entity);
	}

	/**
	 * Where a room's number counts towards a sequence: the building entered (or the map), the
	 * room's level and the key. Null for features that aren't indoor spaces.
	 */
	#refContext(entity: Entity, key: string): string | null {
		if (!ROOM_SPACES.has(entity.tags.indoor ?? "")) return null;
		const level = entity.tags.level;
		if (level === undefined) return null;
		return `${this.scope.current?.id ?? "map"}|${level}|${key}`;
	}

	/** A room's number typed and confirmed (left the field): the next room's suggestion. */
	confirmRef(entity: Entity, key: string): void {
		const value = entity.tags[key];
		const context = this.#refContext(entity, key);
		if (context && value) this.#refs.record(context, entity.id, value);
	}

	/**
	 * The number suggested for an indoor space's empty `key` (osm-simple3d-editor's room
	 * numbering), from the numbers confirmed on its level that are still there.
	 */
	refSuggestion(entity: Entity, key: string): string | null {
		if (entity.tags[key] !== undefined) return null;
		const context = this.#refContext(entity, key);
		if (!context) return null;
		return this.#refs.suggest(context, (id) => {
			const other = this.graph.entity(id as EntityId);
			return other && this.#refContext(other, key) === context
				? other.tags[key]
				: undefined;
		});
	}

	/**
	 * The vertex types a node's ways expect on it, for the type list before a search (Maid's
	 * "Expected here"): none for anything but a vertex.
	 */
	expectedVerticesOf(entity: Entity): Preset[] {
		const presets = this.catalog.presets;
		if (!presets || entity.type !== "node") return [];
		const ways = this.graph.parentWays(entity.id);
		if (ways.length === 0) return [];
		return presets.expectedAt(ways.map((w) => this.presetOf(w)));
	}

	/** Problems of one entity. */
	issuesOf(id: EntityId): Issue[] {
		return this.#validator.issues(this.graph, [id], this.catalog.upgrades);
	}

	/**
	 * Problems of the entities edited since the last upload, leaving out those the downloaded
	 * data already had (iD's base and head issues): a fix to one tag doesn't ask to fix the
	 * rest of the building.
	 */
	get editIssues(): Issue[] {
		const { created, modified } = this.graph.changes();
		const { upgrades } = this.catalog;
		const changed = new Set([...created, ...modified].map((e) => e.id));
		// A way edited can break the multipolygon it is in.
		for (const id of [...changed]) {
			for (const relation of this.graph.parentRelations(id)) {
				changed.add(relation.id);
			}
		}
		const head = [
			// Hints are shown on the feature only (`severityOf`).
			...this.#validator
				.issues(this.graph, changed, upgrades)
				.filter((i) => i.severity !== "hint"),
			// What the upload would refuse, before Save is pressed (R7.3). A new untagged way is
			// `missing-tags` already, with a fix.
			...uploadIssues(this.graph).filter(
				(i) => !i.id.endsWith(`:${i.entityId}:untagged-way`),
			),
		];
		// New entities (negative ids) have no downloaded issues.
		const downloaded = [...changed].filter((id) => !id.includes("-"));
		if (downloaded.length === 0) return head;
		const before = new Set(
			this.#baseValidator
				.issues(this.graph.base(), downloaded, upgrades)
				.map((i) => i.id),
		);
		// Errors stay: the upload would carry them.
		return head.filter((i) => i.severity === "error" || !before.has(i.id));
	}
}

const [getEditor, setEditorContext] = createContext<Editor>();

/** The editor of the page, for any component under the one that set it. */
export { getEditor };

/** Makes `editor` available to the components below with `getEditor()`. */
export function setEditor(editor: Editor): Editor {
	return setEditorContext(editor);
}
