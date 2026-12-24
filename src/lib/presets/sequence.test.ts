import { describe, expect, it } from "vitest";
import { nextNumber, RefSequences } from "./sequence.ts";

// Worked examples from osm-simple3d-editor's docs/room-numbering.md (2026-12-11).
describe("nextNumber", () => {
	it.each([
		[[], null],
		[["101"], "102"],
		[["101", "103"], "105"],
		[["110", "109"], "108"],
		[["001"], "002"],
		[["009"], "010"],
		[["5", "5"], "6"],
		[["A1"], null],
		[["101", "1a"], null],
		[["2", "1"], "0"],
		[["1", "0"], null],
	])("after %j suggests %j", (values, expected) => {
		expect(nextNumber(values)).toBe(expected);
	});
});

describe("RefSequences", () => {
	const current = (tags: Record<string, string>) => (id: string) => tags[id];

	it("suggests from the numbers confirmed in a context, newest last", () => {
		const seq = new RefSequences();
		seq.record("b1|0|ref", "w1", "101");
		seq.record("b1|0|ref", "w2", "103");
		const now = current({ w1: "101", w2: "103" });
		expect(seq.suggest("b1|0|ref", now)).toBe("105");
		// Other contexts have their own sequences.
		expect(seq.suggest("b1|1|ref", now)).toBe(null);
	});

	it("updates a room corrected again in place, keeping the order", () => {
		const seq = new RefSequences();
		seq.record("c", "w1", "101");
		seq.record("c", "w2", "102");
		seq.record("c", "w1", "100");
		expect(seq.suggest("c", current({ w1: "100", w2: "102" }))).toBe("104");
	});

	it("leaves out rooms whose number has changed or gone since (undone, deleted, moved)", () => {
		const seq = new RefSequences();
		seq.record("c", "w1", "101");
		seq.record("c", "w2", "103");
		expect(seq.suggest("c", current({ w1: "101" }))).toBe("102");
		expect(seq.suggest("c", current({}))).toBe(null);
	});
});
