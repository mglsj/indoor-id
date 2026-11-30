import {
	camera,
	type Element,
	expect,
	LAT,
	LON,
	mapCenter,
	mapDrawn,
	serveOsm,
	tagsBox,
	test,
} from "./fixtures.ts";

/** 0.0001° at zoom 19, in screen pixels: 0.0001 × 2^19 × 512 / 360. */
const UNIT = 74.6;

/**
 * A building (way 1) with a room on level 0 (way 2) sharing its south side, where a door on
 * level 0 (node 10) is both a node of the facade and of the room; on level 1 a room (way 3)
 * at the same place has its own door (node 20) at the same position.
 */
function stackedDoors(): Element[] {
	const r = 0.0004;
	const h = 0.0002;
	const nodes: [number, number, number, Record<string, string>?][] = [
		[1, LON - r, LAT - h],
		[2, LON + r, LAT - h],
		[3, LON + r, LAT + h],
		[4, LON - r, LAT + h],
		[10, LON, LAT - h, { door: "yes", level: "0" }],
		[11, LON - r, LAT - h],
		[12, LON + r, LAT - h],
		[13, LON + r, LAT + h],
		[14, LON - r, LAT + h],
		[20, LON, LAT - h, { door: "yes", level: "1" }],
	];
	return [
		...nodes.map(([id, lon, lat, tags]) => ({
			type: "node",
			id,
			lon,
			lat,
			version: 1,
			...(tags ? { tags } : {}),
		})),
		{
			type: "way",
			id: 1,
			version: 1,
			nodes: [1, 10, 2, 3, 4, 1],
			tags: { building: "yes" },
		},
		{
			type: "way",
			id: 2,
			version: 1,
			nodes: [1, 10, 2, 3, 4, 1],
			tags: { indoor: "room", level: "0" },
		},
		{
			type: "way",
			id: 3,
			version: 1,
			nodes: [11, 20, 12, 13, 14, 11],
			tags: { indoor: "room", level: "1" },
		},
	];
}

async function clickDoors(page: Parameters<typeof serveOsm>[0], url: string) {
	await serveOsm(page, stackedDoors());
	await page.goto(url);
	await camera(page);
	await mapDrawn(page);
	const { x, y } = await mapCenter(page);
	// The doors are on the south side, 0.0002° below the centre (Mercator stretches latitudes
	// by 1 / cos(latitude)).
	await page.mouse.click(x, y + (2 * UNIT) / Math.cos((LAT * Math.PI) / 180));
}

test("in a building, a click on a door on level 1 picks it, not the door below it on level 0", async ({
	page,
}) => {
	await clickDoors(page, `/#19/${LAT}/${LON}/1&building=w1`);
	await expect(await tagsBox(page)).toHaveValue("door=yes\nlevel=1");
});

test("on the map at level 1, a click on the facade picks the building, not the level 0 door in it", async ({
	page,
}) => {
	await clickDoors(page, `/#19/${LAT}/${LON}/1`);
	await expect(await tagsBox(page)).toHaveValue("building=yes");
});
