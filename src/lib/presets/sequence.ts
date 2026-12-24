/**
 * Room-number suggestions (after osm-simple3d-editor's `SequentialSuggestions`, ISC,
 * `docs/room-numbering.md`, 2026-12-11): once rooms of a floor are numbered, the next room's
 * empty `ref` shows the next number, accepted with Tab or Enter and never written unasked.
 * Pure; kept in memory only, until a reload.
 */

/**
 * The number after the last of `values` (oldest first): one number steps by 1, two by their
 * difference (`101, 103` → `105`, `110, 109` → `108`); the same twice steps by 1. Leading
 * zeros are kept (`009` → `010`). Null unless the last two are whole numbers, or below zero.
 */
export function nextNumber(values: readonly string[]): string | null {
	const last = values.at(-1);
	if (last === undefined || !/^\d+$/.test(last)) return null;
	const before = values.at(-2);
	if (before !== undefined && !/^\d+$/.test(before)) return null;
	const step =
		before === undefined || Number(before) === Number(last)
			? 1
			: Number(last) - Number(before);
	const next = Number(last) + step;
	if (next < 0 || !Number.isSafeInteger(next)) return null;
	const text = String(next);
	return last.startsWith("0") ? text.padStart(last.length, "0") : text;
}

/** Numbers confirmed per context (building, level and key), by feature. */
export class RefSequences {
	readonly #confirmed = new Map<string, Map<string, string>>();

	/** A number confirmed on a feature; a feature corrected again keeps its place. */
	record(context: string, id: string, value: string): void {
		let entries = this.#confirmed.get(context);
		if (!entries) {
			entries = new Map();
			this.#confirmed.set(context, entries);
		}
		entries.set(id, value);
	}

	/**
	 * The next number in `context`, from its features that still have the number they were
	 * given (`current` gives a feature's value now, undefined when gone or moved away).
	 */
	suggest(
		context: string,
		current: (id: string) => string | undefined,
	): string | null {
		const entries = this.#confirmed.get(context);
		if (!entries) return null;
		const live = [...entries].filter(([id, value]) => current(id) === value);
		return nextNumber(live.slice(-2).map(([, value]) => value));
	}
}
