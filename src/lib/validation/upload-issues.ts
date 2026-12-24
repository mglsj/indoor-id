/**
 * The pre-upload check (`osm/upload-check.ts`, W3) as issues, run with the edits' other issues
 * in idle time (R7.3, osm-simple3d-editor `9ed266f`): what the upload would refuse shows in the
 * issues list and the save dialog before Save is pressed, not only as a refused upload.
 */
import { type Message, msg } from "#lib/i18n/messages.ts";
import type { Changes, Graph } from "#lib/osm/graph.ts";
import { type UploadProblem, uploadProblems } from "#lib/osm/upload-check.ts";
import type { Issue } from "./validate.ts";

/** A problem in words. */
export function problemMessage(p: UploadProblem): Message {
	const other = p.other ?? "";
	switch (p.kind) {
		case "twice":
			return msg("upload_problem_twice", { id: p.id });
		case "refers-to-deleted":
			return msg("upload_problem_refers_to_deleted", { id: p.id, other });
		case "refers-to-missing":
			return msg("upload_problem_refers_to_missing", { id: p.id, other });
		case "short-way":
			return msg("upload_problem_short_way", { id: p.id });
		case "repeated-node":
			return msg("upload_problem_repeated_node", { id: p.id, other });
		case "untagged-way":
			return msg("upload_problem_untagged_way", { id: p.id });
		case "still-used":
			return msg("upload_problem_still_used", { id: p.id, other });
		default:
			return p.kind satisfies never;
	}
}

/**
 * The upload's problems as errors, on the feature to look at: for an element deleted while
 * still used, the one using it (the deleted one can't be shown).
 */
export function uploadIssues(
	graph: Graph,
	changes: Changes = graph.changes(),
): Issue[] {
	return uploadProblems(graph, changes).map((p) => {
		const entityId = p.kind === "still-used" && p.other ? p.other : p.id;
		return {
			id: `upload-problem:${p.id}:${p.kind}${p.other ? `:${p.other}` : ""}`,
			rule: "upload-problem",
			severity: "error",
			entityId,
			message: problemMessage(p),
		};
	});
}
