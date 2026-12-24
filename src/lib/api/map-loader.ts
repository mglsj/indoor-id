/**
 * Downloads OSM data for the visible area in zoom-16 tiles: each tile once, a few at a time,
 * so panning back and forth never downloads the same data twice. The tiles of the latest load
 * go first: after a fast pan, those in view don't wait behind those passed on the way (M7).
 */
import { type Tile, tileBounds, tilesCovering } from "#lib/map/tiles.ts";
import type { Entity } from "#lib/osm/entity.ts";
import type { Bbox } from "./osm-api.ts";

/** Downloads entities by default; the viewer's discovery downloads feature centres. */
export interface MapLoaderOptions<T = Entity> {
	/** Downloads one area, e.g. `(bbox) => api.loadMap(bbox)`. */
	readonly download: (bbox: Bbox) => Promise<T[]>;
	/**
	 * Receives downloaded entities: the tiles that arrived since the last call, at most once a
	 * frame, so loading a large area doesn't redraw the map after every tile.
	 */
	readonly onData: (entities: T[]) => void;
	/** Runs a function at the next frame (`requestAnimationFrame` by default). */
	readonly schedule?: (run: () => void) => void;
	readonly zoom?: number;
	readonly concurrency?: number;
	/** Areas needing more tiles are skipped: the view is zoomed out too far. */
	readonly maxTiles?: number;
	/**
	 * Whether a download failed because the area holds too much data (OSM's 400 for more than
	 * 50,000 nodes): the tile is then downloaded as its four quarters.
	 */
	readonly tooLarge?: (error: unknown) => boolean;
	/** Tiles aren't split past this zoom. */
	readonly maxSplitZoom?: number;
	/** The time in milliseconds (`Date.now` by default), for the backoff of failed tiles. */
	readonly now?: () => number;
}

/** The first wait before a failed tile is downloaded again, doubled after each failure. */
const FIRST_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 60_000;

export interface LoadResult {
	/** Tiles that failed; they are retried on the next load. */
	readonly failed: number;
	/** True when the area was too large to load. */
	readonly skipped: boolean;
}

/** Failed tiles remembered at most: a long session offline doesn't grow the map forever (R8). */
const MAX_FAILURES = 1_000;

export class MapLoader<T = Entity> {
	readonly #options: Required<MapLoaderOptions<T>>;
	readonly #loaded = new Set<string>();
	/** Tiles too large to download whole: their quarters are downloaded instead. */
	readonly #split = new Set<string>();
	/** Failed tiles, and when they may be downloaded again. */
	readonly #failures = new Map<string, { count: number; until: number }>();
	readonly #pending = new Map<
		string,
		{ readonly loading: Promise<boolean>; readonly rank: Rank }
	>();
	/** Downloads waiting for a turn: the highest rank goes first. */
	readonly #waiting: { readonly rank: Rank; readonly start: () => void }[] = [];
	#active = 0;
	/** Bumped by each load: its tiles' rank. */
	#loads = 0;
	/** Tiles downloaded but not handed over yet, and whether a frame is asked for. */
	#arrived: { key: string; entities: T[] }[] = [];
	#scheduled = false;
	/** Bumped by `reset`: answers to requests made before it are dropped. */
	#generation = 0;
	/** Resolves when `resume` is called; null while not paused. */
	#paused: Promise<void> | null = null;
	#resume: () => void = () => {};

	constructor(options: MapLoaderOptions<T>) {
		this.#options = {
			...options,
			// Options given as undefined keep their default.
			zoom: options.zoom ?? 16,
			concurrency: options.concurrency ?? 4,
			maxTiles: options.maxTiles ?? 64,
			schedule: options.schedule ?? nextFrame,
			tooLarge: options.tooLarge ?? isBadRequest,
			maxSplitZoom: options.maxSplitZoom ?? 19,
			now: options.now ?? Date.now,
		};
	}

	async load(bounds: Bbox): Promise<LoadResult> {
		const tiles = tilesCovering(bounds, this.#options.zoom);
		if (tiles.length > this.#options.maxTiles)
			return { failed: 0, skipped: true };
		const rank = ++this.#loads;
		const results = await Promise.all(
			tiles.map((tile) => this.#loadTile(tile, rank)),
		);
		// Everything is handed over once the load resolves.
		this.#flush();
		return { failed: results.filter((ok) => !ok).length, skipped: false };
	}

	/**
	 * Holds downloads (while uploading): none starts and nothing is handed over until `resume`.
	 * Answers to downloads already on their way are kept for then, unless `reset` drops them.
	 */
	pause(): void {
		if (this.#paused) return;
		this.#paused = new Promise((resolve) => {
			this.#resume = resolve;
		});
	}

	resume(): void {
		if (!this.#paused) return;
		this.#paused = null;
		this.#resume();
		this.#flush();
	}

	/**
	 * The data changed under the loader (an upload's new base): answers not handed over yet
	 * are dropped and their tiles downloaded again, now for those on their way, on the next
	 * load for the others.
	 */
	reset(): void {
		this.#generation++;
		for (const { key } of this.#arrived) this.#loaded.delete(key);
		this.#arrived = [];
	}

	/**
	 * The server's data changed beyond what the loader handed over (someone else's edits found
	 * by an upload's rebase): every tile is downloaded again on the next load. Downloads on
	 * their way are kept.
	 */
	invalidate(): void {
		this.#loaded.clear();
	}

	#loadTile(tile: Tile, rank: number): Promise<boolean> {
		const key = `${tile.z}/${tile.x}/${tile.y}`;
		if (this.#loaded.has(key)) return Promise.resolve(true);
		if (this.#split.has(key)) return this.#loadQuarters(tile, rank);
		const pending = this.#pending.get(key);
		if (pending) {
			// Wanted again: it waits with the latest load's tiles.
			pending.rank.value = Math.max(pending.rank.value, rank);
			return pending.loading;
		}
		// Failed lately: not asked again on every move.
		const failure = this.#failures.get(key);
		if (failure && this.#options.now() < failure.until) {
			return Promise.resolve(false);
		}

		const entry = { rank: { value: rank } };
		const loading = this.#download(tile, key, entry.rank).finally(() =>
			this.#pending.delete(key),
		);
		this.#pending.set(key, { ...entry, loading });
		return loading;
	}

	async #download(tile: Tile, key: string, rank: Rank): Promise<boolean> {
		for (;;) {
			let generation = this.#generation;
			let entities: T[];
			try {
				entities = await this.#limited(rank, async () => {
					while (this.#paused) await this.#paused;
					generation = this.#generation;
					return this.#options.download(tileBounds(tile));
				});
			} catch (error) {
				if (generation !== this.#generation) continue;
				if (
					tile.z < this.#options.maxSplitZoom &&
					this.#options.tooLarge(error)
				) {
					this.#split.add(key);
					return this.#loadQuarters(tile, rank.value);
				}
				const count = (this.#failures.get(key)?.count ?? 0) + 1;
				const wait = Math.min(
					FIRST_BACKOFF_MS * 2 ** (count - 1),
					MAX_BACKOFF_MS,
				);
				// Kept last (a Map keeps insertion order), so the oldest goes first past the cap.
				this.#failures.delete(key);
				this.#failures.set(key, { count, until: this.#options.now() + wait });
				if (this.#failures.size > MAX_FAILURES) {
					const oldest = this.#failures.keys().next().value;
					if (oldest !== undefined) this.#failures.delete(oldest);
				}
				return false;
			}
			// Asked for before a reset: the answer may hold what the new base deleted.
			if (generation !== this.#generation) continue;
			this.#failures.delete(key);
			this.#loaded.add(key);
			this.#arrive(key, entities);
			return true;
		}
	}

	/** A tile too large, as its four quarters: true once all four are in. */
	async #loadQuarters({ x, y, z }: Tile, rank: number): Promise<boolean> {
		const quarters = [0, 1].flatMap((dy) =>
			[0, 1].map((dx) => ({ x: 2 * x + dx, y: 2 * y + dy, z: z + 1 })),
		);
		const results = await Promise.all(
			quarters.map((quarter) => this.#loadTile(quarter, rank)),
		);
		return results.every(Boolean);
	}

	#arrive(key: string, entities: T[]): void {
		this.#arrived.push({ key, entities });
		if (this.#scheduled) return;
		this.#scheduled = true;
		this.#options.schedule(() => this.#flush());
	}

	#flush(): void {
		this.#scheduled = false;
		if (this.#paused || this.#arrived.length === 0) return;
		const entities = this.#arrived.flatMap((tile) => tile.entities);
		this.#arrived = [];
		this.#options.onData(entities);
	}

	/**
	 * Runs `task` once fewer than `concurrency` tasks are running, the waiting task of the
	 * highest rank first. A task ending hands its turn straight to the next, so no task
	 * started meanwhile can run past the limit.
	 */
	async #limited<R>(rank: Rank, task: () => Promise<R>): Promise<R> {
		if (this.#active >= this.#options.concurrency) {
			await new Promise<void>((start) => this.#waiting.push({ rank, start }));
		} else {
			this.#active++;
		}
		try {
			return await task();
		} finally {
			const next = this.#nextWaiting();
			if (next) next.start();
			else this.#active--;
		}
	}

	#nextWaiting(): { readonly start: () => void } | undefined {
		let best = -1;
		for (const [i, waiting] of this.#waiting.entries()) {
			const bestRank = this.#waiting[best]?.rank.value ?? -1;
			if (waiting.rank.value > bestRank) best = i;
		}
		return best < 0 ? undefined : this.#waiting.splice(best, 1)[0];
	}
}

/** A download's place in the queue: the latest load wanting its tile. */
interface Rank {
	value: number;
}

function isBadRequest(error: unknown): boolean {
	return (error as { status?: unknown } | null)?.status === 400;
}

function nextFrame(run: () => void): void {
	if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
	else setTimeout(run, 0);
}
