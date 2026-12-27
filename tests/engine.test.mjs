// Run from the repository root:  node tests/engine.test.mjs   (starts tests/mock.py itself)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const MOCK = "http://127.0.0.1:8999";
globalThis.RUNMAP_SERVICES = { strava: MOCK, overpass: MOCK + "/api", nominatim: MOCK, pause: 0 };
const geo = await import("../geo.js");
const services = await import("../services.js");
const { Engine } = await import("../engine.js");
const { memoryStore } = await import("../store.js");

const mock = spawn("python3", ["-B", fileURLToPath(new URL("mock.py", import.meta.url))], { stdio: "inherit" });
const cleanup = () => mock.kill();
process.on("exit", cleanup);
await new Promise(done => setTimeout(done, 800));

// ---- which ways count -------------------------------------------------------
const cases = JSON.parse(await new Promise((done, fail) => {
  const child = spawn("python3", ["-B", "-c",
    "import json,mock; print(json.dumps([[n,k] for n,_,_,k in mock.EXTRAS]))"],
    { cwd: fileURLToPath(new URL(".", import.meta.url)) });
  let out = "";
  child.stdout.on("data", d => (out += d));
  child.on("close", code => (code ? fail(new Error("python")) : done(out)));
}));
const roads = await services.roadsInBoxes([[44.90, -93.20, 44.96, -93.11]]);
const ids = new Set(roads.map(r => r.id));
const wrong = cases.filter(([, keep], k) => ids.has(5000 + k) !== keep).map(([n]) => n);
assert.deepEqual(wrong, []);
console.log(cases.length, "road-rule cases pass");

// ---- a whole session --------------------------------------------------------
const store = memoryStore();
const app = await Engine.open(store);
await app.setKeys("12345", "s".repeat(40));
await app.finishSignIn("abc", "read,activity:read_all");
await app.queue;
assert.equal(app.status.error, "");
let s = app.state();
assert.equal(s.athlete, "Test Runner");
const loop = 2 * (6 * 0.0028 * 111195 * 0.7077 + 5 * 0.002 * 111195);
assert.equal(s.runs.length, 3);
assert.ok(Math.abs(s.runs[0].new - loop) < 0.05 * loop, "first loop credit");
assert.ok(s.runs[1].new < 30, "repeat loop must add nothing");
assert.ok(s.runs[2].new > 1000);
const places = await services.searchPlaces("test");
await app.addArea(places[0].name, places[0].kind, places[0].geojson, places[0].osm_type, places[0].osm_id);
await app.queue;
s = app.state();
assert.ok(s.areas[0].covered > 0 && s.areas[0].covered < s.areas[0].total);

const again = await Engine.open(store);                 // after closing the page
const t = again.state();
assert.equal(t.unique, s.unique);
assert.equal(t.areas[0].total, s.areas[0].total);
assert.equal(again.unmatched().length, 0);
assert.ok(again.runDetail(t.runs[0].id).fresh.length > 100);
assert.ok(again.lines(44.90, -93.20, 44.96, -93.11, true).open.length > 10);
assert.ok(again.streetNames(44.90, -93.20, 44.96, -93.11).some(([n]) => n === "East 3 Ave"));

// backup -> empty browser -> restore
const other = await Engine.open(memoryStore());
await other.restore(JSON.parse(JSON.stringify(app.backup())));
await other.queue;
assert.ok(Math.abs(other.state().unique - s.unique) < 0.01);
assert.equal(other.state().areas[0].total, s.areas[0].total);
assert.ok(!JSON.stringify(app.backup()).includes("s".repeat(40)), "secret must not be in backups");

// newer road rules rebuild the map and keep the runs
await app.set("rules", 3);
const upgraded = await Engine.open(store);
assert.deepEqual(upgraded.status.notes, ["Road rules changed, so your map was rebuilt."]);
upgraded.resume();
await upgraded.queue;
assert.ok(Math.abs(upgraded.state().unique - s.unique) < 0.01);

// a sign-in that cannot be renewed says what to do
await upgraded.set("keys", { id: "12345", secret: "s".repeat(40), relay: "http://127.0.0.1:1/" });
await upgraded.set("token", { ...upgraded.get("token"), expires_at: 0 });
await assert.rejects(upgraded.accessToken(), /Disconnect/);
await upgraded.set("keys", { id: "12345", secret: "s".repeat(40) });

await upgraded.disconnect(true);
assert.equal(upgraded.state().connected, false);
assert.equal(upgraded.state().runs.length, 0);
console.log("session, reload, backup, upgrade and disconnect pass");

// ---- divided streets --------------------------------------------------------
const LAT = 44.948, LON = -93.192, KY = 111195, KX = KY * Math.cos(LAT * Math.PI / 180);
const xy = (x, y) => [LAT + y / KY, LON + x / KX];
const road = (angle, offset, a, b) => {
  const c = Math.cos(angle * Math.PI / 180), n = Math.sin(angle * Math.PI / 180);
  return geo.splitWay([xy(a * n + offset * c, a * c - offset * n), xy(b * n + offset * c, b * c - offset * n)]);
};
const visible = out => [...out.values()].reduce((total, [pts, hidden]) =>
  total + pts.slice(1).reduce((t, p, i) => t + (hidden.has(i) ? 0 : geo.distM(pts[i], p)), 0), 0);
for (const angle of [0, 20, 45, 90, 135, 180, 200, 270, 315]) {
  for (const gap of [6, 9, 14]) {
    const out = geo.mergeCarriageways(new Map([[1, road(angle, gap / 2, 0, 600)], [2, road(angle, -gap / 2, 600, 0)]]));
    assert.ok(Math.abs(visible(out) - 600) < 20, `${angle} ${gap} ${visible(out)}`);
  }
  for (const gap of [20, 30]) {
    const out = geo.mergeCarriageways(new Map([[1, road(angle, gap / 2, 0, 600)], [2, road(angle, -gap / 2, 600, 0)]]));
    assert.ok(Math.abs(visible(out) - 1200) < 1);
  }
}
const line = (x0, x1, y) => [xy(x0, y), xy(x1, y)];
const way = (id, name, coords) => ({ id, name, coords, half: true });
const pair = await Engine.open(memoryStore());
for (const w of [way(101, "Marshall Avenue", line(0, 500, -4.5)), way(102, "Marshall Avenue", line(500, 0, 4.5)),
  way(201, "Summit Avenue", line(0, 500, -305)), way(202, "Summit Avenue", line(500, 0, -295))]) pair.addRoad(w);
pair.centre(pair.halves.keys());
const drawn = pair.lines(LAT - 0.02, LON - 0.02, LAT + 0.02, LON + 0.02, true).open
  .map(l => Math.round((l[0][0] - LAT) * KY));
assert.deepEqual(drawn.sort((a, b) => a - b), [-305, -295, 0]);
console.log("narrow medians merge, Summit and wide ones stay split");
console.log("ALL ENGINE TESTS PASSED");
cleanup();
process.exit(0);
