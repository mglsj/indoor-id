import type { IssueRule } from "./validate.ts";

/**
 * Rules whose findings change nothing about what the data means (Maid's "Hint" level,
 * 2026-11-28): shown on the feature, left out of the toolbar's count and the save dialog.
 */
const HINT_RULES: ReadonlySet<IssueRule> = new Set<IssueRule>([
	"unordered-level",
	"repeat-on-way",
	"one-based-levels",
	"small-level-outline",
]);

/** How much an issue of a rule matters: `hint` for `HINT_RULES`, else `warning`. */
export function severityOf(rule: IssueRule): "hint" | "warning" {
	return HINT_RULES.has(rule) ? "hint" : "warning";
}
