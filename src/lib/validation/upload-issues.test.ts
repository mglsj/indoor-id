import { describe, expect, it } from "vitest";
import { msg } from "#lib/i18n/messages.ts";
import { node, way } from "#lib/osm/fixtures.ts";
import { Graph } from "#lib/osm/graph.ts";
import { uploadIssues } from "./upload-issues.ts";

describe("uploadIssues: what the upload would refuse, as errors", () => {
	it("gives none for edits the upload takes", () => {
		const graph = Graph.fromEntities([
			node("n1", {}, [0, 0]),
			node("n2", {}, [1, 0]),
		]).replace(way("w-1", ["n1", "n2"], { indoor: "wall", level: "0" }));
		expect(uploadIssues(graph)).toEqual([]);
	});

	it("names a new line with no tags", () => {
		const graph = Graph.fromEntities([
			node("n1", {}, [0, 0]),
			node("n2", {}, [1, 0]),
		]).replace(way("w-1", ["n1", "n2"]));
		expect(uploadIssues(graph)).toEqual([
			{
				id: "upload-problem:w-1:untagged-way",
				rule: "upload-problem",
				severity: "error",
				entityId: "w-1",
				message: msg("upload_problem_untagged_way", { id: "w-1" }),
			},
		]);
	});

	it("points at the way still using a deleted node, not at the node", () => {
		const graph = Graph.fromEntities([
			node("n1", {}, [0, 0]),
			node("n2", {}, [1, 0]),
			node("n3", {}, [1, 1]),
			way("w1", ["n1", "n2", "n3"], { indoor: "wall" }),
		]).remove("n2");
		const [issue] = uploadIssues(graph);
		expect(issue).toMatchObject({
			rule: "upload-problem",
			entityId: "w1",
			message: msg("upload_problem_still_used", { id: "n2", other: "w1" }),
		});
	});
});
