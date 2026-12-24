/** Tags describing a changeset. See https://wiki.openstreetmap.org/wiki/Changeset#Tags_on_changesets */
import type { Tags } from "#lib/osm/tags.ts";
import { cleanValue } from "#lib/presets/text.ts";

/** OSM refuses a changeset with more changes (`changesets.maximum_elements`). */
export const MAX_CHANGESET_CHANGES = 10_000;

export interface ChangesetDescription {
	readonly comment: string;
	readonly source?: string;
	/** Names of the imagery shown while editing. */
	readonly imagery: readonly string[];
	/**
	 * Whether floor plans were shown: tagged as custom imagery (OSM wiki), never by their file
	 * names, which can carry private details.
	 */
	readonly floorPlans?: boolean;
	readonly reviewRequested: boolean;
}

export function changesetTags(description: ChangesetDescription): Tags {
	const tags: Record<string, string> = {};
	const set = (key: string, value: string | undefined) => {
		// Cut to the 255 characters OSM accepts, by code point: never half an emoji.
		const v = value === undefined ? "" : cleanValue(value);
		if (v) tags[key] = v;
	};
	set("comment", description.comment);
	const custom = description.floorPlans ?? false;
	set(
		"source",
		[description.source?.trim(), custom ? "custom imagery" : undefined]
			.filter(Boolean)
			.join(";"),
	);
	set(
		"imagery_used",
		[...description.imagery, ...(custom ? ["Custom"] : [])].join(";"),
	);
	set(
		"hashtags",
		(description.comment.match(/#[\p{L}\p{N}_-]+/gu) ?? []).join(";"),
	);
	if (description.reviewRequested) tags.review_requested = "yes";
	return tags;
}
