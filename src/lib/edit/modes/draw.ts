/**
 * Drawing modes (P5.3.4). `drawWayMode`: clicks add corners to a line or an area
 * (`WayDrawing`), the pointer drags the last side along, Enter or a click on the last corner
 * (or an area's first) finishes, Backspace takes the last corner back, Escape finishes when
 * there are enough corners and stops otherwise; Mod+Z takes the last corner back too (and stops
 * once none is left), as the history's undo waits until the drawing ends; `T` turns tracing
 * along existing ways on or off (P6). `drawPointMode`: one click places a point
 * whose role comes from where it snaps (`placePoint`). Both show what they draw through
 * `EditHistory.preview`, end in one undo step, and hand the new feature to `onfinish`.
 */

import { angleLines } from "#lib/edit/precision/angles.ts";
import {
	type ShowFeedback,
	sideMeasure,
} from "#lib/edit/precision/feedback.ts";
import { bearingOf, type Frame } from "#lib/edit/precision/frame.ts";
import { hoveredOf, type Inferences } from "#lib/edit/precision/inference.ts";
import {
	type DirectionLine,
	footOn,
	type SnapTarget,
} from "#lib/edit/precision/snap.ts";
import {
	EMPTY_INPUT,
	isTyping,
	parseAngle,
	parseTyped,
	type TypedInput,
	typedCorner,
	typeKey,
} from "#lib/edit/precision/typed.ts";
import { type Message, msg } from "#lib/i18n/messages.ts";
import type { Segment } from "#lib/map/feature-store.ts";
import type { EntityId, Loc, NodeId } from "#lib/osm/entity.ts";
import { fromLocal, local } from "#lib/osm/geometry.ts";
import type { Action } from "#lib/osm/history.ts";
import type { Units } from "#lib/units/length.ts";
import { type DrawKind, type Trace, WayDrawing } from "../draw-way.ts";
import { isMac, matches } from "../keys.ts";
import type { MapPoint, Mode } from "../mode.ts";
import type { DragHistory } from "../node-drag.ts";
import { placePoint } from "../place-point.ts";

/**
 * Direction constraints for a snap: lines to snap to, or one locked direction; `from`, the
 * corner the side is drawn from, for the feet of perpendiculars onto sides (C.4).
 */
export interface SnapConstraints {
	readonly lines?: readonly DirectionLine[];
	readonly lock?: DirectionLine;
	readonly from?: Loc;
}

/**
 * Snaps a pointer position, leaving out the nodes `exclude` and the sides `keepSide` refuses,
 * with direction constraints from the drawing.
 */
export type DrawSnap = (
	at: MapPoint,
	exclude: ReadonlySet<NodeId>,
	keepSide?: (side: Segment) => boolean,
	constraints?: SnapConstraints,
) => SnapTarget | null;

/** Precise drawing (C.1): the frame angles are measured in, the angle step, the feedback. */
export interface DrawPrecision {
	/** The drawing frame at a position (its building's, or north). */
	frameAt(loc: Loc): Frame;
	/** Degrees between snapped directions, or null without angle snapping (read each move). */
	step(): number | null;
	/** The units a bare typed number is in (read when typing). */
	units(): Units;
	show: ShowFeedback;
	/** Sides and corners armed by hovering them (C.4), shared between drawings. */
	readonly inferences?: Inferences;
	/** Whether lengths and angles can be typed (C.2); not on the map (B.3). True when unset. */
	readonly typed?: boolean;
}

export interface DrawOptions {
	readonly history: DragHistory & {
		perform(action: Action, annotation: Message): void;
	};
	readonly level: number;
	readonly snap: DrawSnap;
	/** Drawing ended: the feature made, or null when nothing was. */
	readonly onfinish: (id: EntityId | null) => void;
	/** The feature being drawn, from the start, then null once the drawing ends either way. */
	readonly ondrawing?: (id: EntityId | null) => void;
	readonly precision?: DrawPrecision;
	/** Tracing along existing ways (P6), toggled with `T`; none where it isn't offered. */
	readonly tracing?: DrawTracing;
	/** The point tool's windows instead of doors (R7.4), toggled with `O`. */
	readonly windows?: { on(): boolean; toggle(): void };
}

export interface DrawTracing {
	/** Whether tracing is on (read at each click). */
	on(): boolean;
	toggle(): void;
	/** The existing nodes between two along the ways drawn on the level. */
	readonly path: Trace;
}

const ANNOTATIONS = {
	line: msg("undo_add_line"),
	area: msg("undo_add_area"),
};

export function drawWayMode(
	kind: DrawKind,
	{
		history,
		level,
		snap,
		onfinish,
		ondrawing,
		precision,
		tracing,
	}: DrawOptions,
): Mode {
	const drawing = new WayDrawing(history.graph, kind, level);
	ondrawing?.(drawing.wayId);
	let ended = false;
	const cursor = new Set([drawing.cursorId]);
	/** The drawing's own sides can't be snapped onto (only its corners, to finish). */
	const keepSide = (side: Segment) =>
		!(drawing.has(side.a.id) && drawing.has(side.b.id)) &&
		side.a.id !== drawing.cursorId &&
		side.b.id !== drawing.cursorId;
	/** The frame, from the first corner on. */
	let frame: Frame | null = null;
	/** The direction Shift locked, while it is held. */
	let lock: DirectionLine | null = null;
	/** What was typed (C.2), and where the pointer last was and pointed. */
	let typed: TypedInput = EMPTY_INPUT;
	let pointer: MapPoint | null = null;
	let aim: Loc | null = null;
	/** What the pointer last snapped to. */
	let target: SnapTarget | null = null;
	const inferences = precision?.inferences;
	/** Looks again when something arms or is forgotten, as that happens with the pointer still. */
	let timer: ReturnType<typeof setTimeout> | undefined;
	const schedule = () => {
		clearTimeout(timer);
		const wait = inferences?.nextChange();
		if (wait != null && !ended)
			timer = setTimeout(() => update(pointer), wait + 1);
	};
	/** Where the typed value puts the next corner, or null (nothing typed, or not a value). */
	const typedLoc = (): Loc | null => {
		if (!precision || !frame || !isTyping(typed)) return null;
		const corners = drawing.locs(history.graph);
		const from = corners.at(-1);
		const value = parseTyped(typed.length, precision.units());
		if (!from || !value) return null;
		// On a line in line with a corner: the distance from that corner, along it (C.4).
		const tracked =
			target?.kind === "angle" && target.guides[0]?.kind === "tracking"
				? target.guides[0]
				: null;
		if (tracked && aim && value.kind === "length" && !typed.angle) {
			const [x, y] = local(tracked.from, aim);
			const length = Math.hypot(x, y);
			if (length > 0) {
				const k = value.metres / length;
				return fromLocal(tracked.from, [x * k, y * k]);
			}
		}
		return typedCorner({
			value,
			angle: parseAngle(typed.angle),
			from,
			previous: corners.at(-2),
			frame,
			toward: lock ? footOn(lock, aim ?? from) : (aim ?? from),
		});
	};
	/** Where the pointer snaps, under the drawing's direction constraints. */
	const snapped = (at: MapPoint): SnapTarget | null => {
		const found = snapLines(at);
		inferences?.hover(hoveredOf(history.graph, found));
		if (found && "guides" in found && found.guides?.some((g) => g.kind))
			inferences?.used();
		return found;
	};
	const snapLines = (at: MapPoint): SnapTarget | null => {
		const corners = drawing.locs(history.graph);
		const last = corners.at(-1);
		if (!precision || at.altKey) {
			lock = null;
			return snap(at, cursor, keepSide);
		}
		if (!frame || !last) {
			// The first corner: in line with armed corners, on armed sides' extensions.
			lock = null;
			const lines = inferences?.lines({ frame: precision.frameAt(at.lngLat) });
			return snap(at, cursor, keepSide, lines?.length ? { lines } : {});
		}
		const step = precision.step();
		const angles = step
			? angleLines({
					from: last,
					previous: corners.at(-2),
					firstSide:
						corners.length >= 3
							? [corners[0] as Loc, corners[1] as Loc]
							: undefined,
					frame,
					step,
				})
			: [];
		const lines = [
			...angles,
			...(inferences?.lines({ from: last, frame }) ?? []),
		];
		if (!at.shiftKey) lock = null;
		else if (!lock) {
			// Shift pressed: lock the direction the side has now.
			const free = snap(at, cursor, keepSide, { lines, from: last });
			const to = free?.loc ?? at.lngLat;
			if (to[0] !== last[0] || to[1] !== last[1])
				lock = { origin: last, angle: bearingOf(last, to) };
		}
		return snap(at, cursor, keepSide, lock ? { lock } : { lines, from: last });
	};
	/** Shows what the pointer snapped to, the side being drawn, and what was typed. */
	const feedback = (target: SnapTarget | null, loc: Loc) => {
		if (!precision) return;
		const corners = drawing.locs(history.graph);
		const last = corners.at(-1);
		precision.show({
			snap: target,
			measures:
				last && frame && (loc[0] !== last[0] || loc[1] !== last[1])
					? [sideMeasure(last, loc, frame, corners.at(-2))]
					: [],
			input: isTyping(typed) ? typed : undefined,
			armed: inferences?.corners(),
		});
	};
	/** Shows the drawing to the pointer, or to where the typed value puts the next corner. */
	const update = (at: MapPoint | null) => {
		target = at ? snapped(at) : null;
		aim = target?.loc ?? at?.lngLat ?? aim;
		const placed = typedLoc();
		const shown = placed ?? aim;
		history.preview(drawing.action(shown ?? undefined));
		if (shown) feedback(placed ? null : target, shown);
		schedule();
	};
	const mac = isMac();
	const finish = () => {
		if (ended) return;
		ended = true;
		clearTimeout(timer);
		precision?.show(null);
		ondrawing?.(null);
		if (drawing.canFinish) {
			history.commit(drawing.action(), ANNOTATIONS[kind]);
			onfinish(drawing.wayId);
		} else {
			history.cancelPreview();
			onfinish(null);
		}
	};
	return {
		name: `draw-${kind}`,
		gestures: { doubleClickZoom: false },
		hover(at) {
			pointer = at;
			update(at);
			return "crosshair";
		},
		leave() {
			pointer = null;
			clearTimeout(timer);
			inferences?.hover(null);
			history.preview(drawing.action());
			precision?.show(null);
		},
		click(at) {
			target = snapped(at);
			const loc = target?.loc ?? at.lngLat;
			const trace = tracing?.on() ? tracing.path : undefined;
			const result = drawing.click(history.graph, loc, target, trace);
			if (result === "added") {
				frame ??= precision?.frameAt(loc) ?? null;
				lock = null;
				typed = EMPTY_INPUT;
			}
			if (result === "finish") finish();
			else {
				history.preview(drawing.action(loc));
				feedback(target, loc);
			}
		},
		key(event) {
			// Typed values first, from the first corner on: digits aren't tool shortcuts then.
			if (precision && precision.typed !== false && frame) {
				const next = typeKey(typed, event, true);
				if (next) {
					typed = next;
					update(pointer);
					return true;
				}
				if (isTyping(typed) && event.key === "Escape") {
					typed = EMPTY_INPUT;
					update(pointer);
					return true;
				}
				if (isTyping(typed) && event.key === "Enter") {
					const loc = typedLoc();
					// Not a value yet: Enter waits for one rather than finishing.
					if (loc) {
						drawing.click(history.graph, loc, null);
						typed = EMPTY_INPUT;
						lock = null;
						update(pointer);
					}
					return true;
				}
			}
			if (matches(event, "Mod+Z", mac)) {
				if (drawing.undoLast()) history.preview(drawing.action());
				else finish();
				return true;
			}
			// Redo waits for the drawing to end, as undo does.
			if (matches(event, "Mod+Shift+Z", mac) || matches(event, "Mod+Y", mac))
				return true;
			switch (event.key) {
				case "Enter":
				case "Escape":
					finish();
					return true;
				case "t":
				case "T":
					if (!tracing || event.ctrlKey || event.metaKey || event.altKey)
						return false;
					tracing.toggle();
					return true;
				case "Backspace":
				case "Delete":
					drawing.undoLast();
					history.preview(drawing.action());
					return true;
				default:
					return false;
			}
		},
		finish,
		exit() {
			// Left for another mode (the toolbar, floor plan mode): nothing is kept.
			clearTimeout(timer);
			precision?.show(null);
			if (!ended) {
				ended = true;
				ondrawing?.(null);
				history.cancelPreview();
			}
		},
	};
}

export function drawPointMode({
	history,
	level,
	snap,
	onfinish,
	windows,
}: DrawOptions): Mode {
	const none = new Set<NodeId>();
	return {
		name: "draw-point",
		hover: () => "crosshair",
		click(at) {
			const target = snap(at, none);
			const placed = placePoint(history.graph, at.lngLat, target, level, {
				window: windows?.on() ?? false,
			});
			if (!placed) {
				// A tagged node: select it rather than stack another point on it.
				onfinish(target?.kind === "node" ? target.id : null);
				return;
			}
			history.perform(placed.action, placed.annotation);
			onfinish(placed.id);
		},
		key(event) {
			if (
				windows &&
				(event.key === "o" || event.key === "O") &&
				!event.ctrlKey &&
				!event.metaKey &&
				!event.altKey
			) {
				windows.toggle();
				return true;
			}
			if (event.key !== "Escape") return false;
			onfinish(null);
			return true;
		},
		finish: () => onfinish(null),
	};
}
