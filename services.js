// Calls to Strava and to OpenStreetMap (Overpass for roads, Nominatim for places), and the
// rules for what counts as a runnable road or path.
import * as geo from "./geo.js";

// The override exists so the app can be tested against a stand-in server.
const override = globalThis.RUNMAP_SERVICES || {};
export const STRAVA = override.strava || "https://www.strava.com";
// Strava moves its data API to https://api-v3.strava.com (open from January 2027, changes in June 2027).
const STRAVA_API = override.strava ? override.strava + "/api/v3" : "https://www.strava.com/api/v3";
const OVERPASS = override.overpass || "https://overpass-api.de/api/interpreter";
const NOMINATIM = override.nominatim || "https://nominatim.openstreetmap.org";
const PAUSE = override.pause ?? 1100;          // politeness delay, milliseconds

export const sleep = ms => new Promise(done => setTimeout(done, ms));

// ---- what counts ------------------------------------------------------------
// Bump RULES after changing any of this: saved roads are then downloaded again.
export const RULES = 5;
const UNPAVED = "unpaved|compacted|fine_gravel|gravel|pebblestone|ground|dirt|earth|grass|grass_paver|" +
  "mud|sand|woodchips|rock|soil|clay";
const PAVED = "paved|asphalt|concrete|concrete:plates|concrete:lanes|paving_stones|sett|cobblestone|" +
  "unhewn_cobblestone|brick|bricks|metal|wood";
const UNPAVED_RE = new RegExp(`^(${UNPAVED})$`), PAVED_RE = new RegExp(`^(${PAVED})$`);
// streets, whatever their surface
const STREET_KINDS = new Set(["primary", "primary_link", "secondary", "secondary_link", "tertiary",
  "tertiary_link", "unclassified", "residential", "living_street", "road"]);
// through roads, which may really cross a cemetery
const MAIN = new Set(["trunk", "trunk_link", "primary", "primary_link", "secondary", "secondary_link",
  "tertiary", "tertiary_link"]);
// Streets that are often mapped as two one-way halves when a median divides them
const DIVIDABLE = new Set(["trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "living_street"]);
const NEVER = /^(motorway|motorway_link|proposed|bus_stop|platform|corridor|elevator|raceway)$/;
const SIDEWALK = /^(sidewalk|crossing|traffic_island)$/;
const LOT_WAY = /^(driveway|parking_aisle|drive-through|alley)$/;
const CAMPUS = ["school", "college", "university", "kindergarten", "hospital", "social_facility",
  "nursing_home", "retirement_home", "place_of_worship", "monastery"];
const HOMES = ["apartments", "condominium", "retirement_home", "senior_living", "assisted_living"];
const BUSINESS = ["retail", "commercial", "industrial"];
const LEISURE = ["park", "recreation_ground", "garden", "playground", "pitch", "sports_centre", "stadium",
  "nature_reserve", "water_park"];

// Surroundings that change what counts: [kind, tag filter, how far in degrees to look beyond the tile]
const OUTLINES = [
  ["golf", '["leisure"="golf_course"]', 0.01],
  // surface lots only: paths above an underground garage must stay
  ["parking", '["amenity"="parking"]["parking"!~"^(underground|rooftop|street_side|lane|on_kerb|half_on_kerb)$"]', 0.003],
  ["cemetery", '["landuse"="cemetery"]', 0.02],
  ["cemetery", '["amenity"="grave_yard"]', 0.01],
  // schools, colleges, hospitals, churches and senior living grounds
  ["campus", `["amenity"~"^(${CAMPUS.join("|")})$"]`, 0.01],
  ["campus", '["landuse"~"^(education|religious)$"]', 0.01],
  // apartment complexes
  ["campus", `["landuse"="residential"]["residential"~"^(${HOMES.join("|")})$"]`, 0.01],
  ["business", `["landuse"~"^(${BUSINESS.join("|")})$"]`, 0.01],
  ["park", `["leisure"~"^(${LEISURE.join("|")})$"]`, 0.02],
  ["park", '["landuse"~"^(recreation_ground|village_green)$"]', 0.02],
  ["park", '["tourism"~"^(zoo|theme_park)$"]', 0.02],
];

/** Which kind of outline an element is, or null. */
function surroundings(tags) {
  if (tags.highway) return null;
  if (tags.leisure === "golf_course") return "golf";
  if (tags.amenity === "parking") return "parking";
  if (tags.landuse === "cemetery" || tags.amenity === "grave_yard") return "cemetery";
  if (CAMPUS.includes(tags.amenity) || tags.landuse === "education" || tags.landuse === "religious" ||
      (tags.landuse === "residential" && HOMES.includes(tags.residential))) return "campus";
  if (BUSINESS.includes(tags.landuse)) return "business";
  if (LEISURE.includes(tags.leisure) || ["recreation_ground", "village_green"].includes(tags.landuse) ||
      ["zoo", "theme_park"].includes(tags.tourism)) return "park";
  return null;
}

/** The kind of street this is (also for one being rebuilt, or a state highway used as a city street), or null. */
function streetKind(tags) {
  const kind = tags.highway;
  if (STREET_KINDS.has(kind)) return kind;
  if (kind === "construction") {                   // a street closed for roadwork is still a street
    const will = tags.construction;
    if (!tags.name || (will && !["yes", "minor", "trunk"].includes(will) && !STREET_KINDS.has(will))) return null;
    return STREET_KINDS.has(will) || will === "trunk" ? will : "residential";
  }
  if (kind === "trunk" || kind === "trunk_link") {
    if (tags.expressway === "yes" || tags.motorroad === "yes" || tags.foot === "no") return null;
    const speed = parseFloat(tags.maxspeed) * (/mph/.test(tags.maxspeed || "") ? 1 : 0.621);
    const walkable = /^(both|left|right|yes|separate)$/.test(tags.sidewalk || "") ||
      /^(yes|designated)$/.test(tags.foot || "") || speed <= 45;
    return walkable ? kind : null;
  }
  return null;
}

/** road, service, bike or walk: decides which lines can be folded into which. */
function group(tags) {
  if (streetKind(tags)) return "road";
  if (tags.highway === "service") return "service";
  return tags.highway === "cycleway" || tags.bicycle === "designated" ? "bike" : "walk";
}

/** Why a way is left off the map, in plain words, or null if it counts.
 *  around maps outline kind -> geo.Outlines; streets holds the names of the streets nearby. */
function whyNot(tags, coords, around, streets) {
  const kind = tags.highway, name = tags.name;
  if (NEVER.test(kind)) return "a freeway, or not a road or path";
  if (tags.area === "yes") return "an open square, not a line";
  if (tags.golf) return "a golf course path";
  if (tags.building || tags.indoor === "yes") return "inside a building";
  if (SIDEWALK.test(tags.footway || "")) return "a sidewalk or crossing (running it credits the street)";
  if (LOT_WAY.test(tags.service || "")) return "a driveway, alley or parking aisle";
  const street = streetKind(tags);
  if (!street && kind === "construction") return "under construction and not a named street";
  if (!street && (kind === "trunk" || kind === "trunk_link")) return "a highway with no place to walk";
  const inside = what => around[what].mostlyInside(coords);
  const walkOk = /^(yes|designated|permissive)$/.test(tags.foot || "");
  const private_ = !walkOk && (tags.access === "private" || tags.foot === "private");
  const closed = !walkOk && /^(private|no)$/.test(tags.access || "") || /^(private|no)$/.test(tags.foot || "");
  if (street) {
    // A named street stays through closures and "no walking" notes; only private ones go.
    if (name ? private_ : closed) return name ? "marked private" : "marked private or closed to walking";
    if (!MAIN.has(street) && inside("cemetery")) return "inside a cemetery";
    return null;
  }
  if (closed) return "marked private or closed to walking";
  const surface = tags.surface || "";
  if (["cycleway", "footway", "pedestrian", "steps"].includes(kind)) {
    if (UNPAVED_RE.test(surface)) return "unpaved";
  } else if (["path", "track", "bridleway"].includes(kind)) {
    if (!PAVED_RE.test(surface) && !(kind === "path" && tags.bicycle === "designated" && !surface)) {
      return "unpaved, or the map does not record its surface";
    }
  } else if (kind !== "service") return "not a road or path";
  if (inside("cemetery")) return "inside a cemetery";
  if (kind === "service" && name && streets.has(name)) return null;     // a piece of that street
  const bike = kind === "cycleway" || tags.bicycle === "designated";
  // Many golf cart paths and parking lot lanes carry no label saying so.
  const designated = tags.foot === "designated" || tags.bicycle === "designated";
  if (!designated && (inside("golf") || inside("parking"))) {
    return "on a golf course or parking lot";
  }
  if (!(bike && name)) {                                                // named bike trails pass through
    if (inside("campus")) return "on school, hospital, church, apartment or senior living grounds";
    if (kind !== "service" && inside("park")) return "a walking path in a park or playing field";
    if (!["cycleway", "pedestrian"].includes(kind) && inside("business")) return "on shop, office or industrial property";
  }
  if (name) return null;
  if (kind === "service") return "a service road with no name";
  if (bike || (tags.bridge ?? "no") !== "no" || tags.tunnel === "yes") return null;
  return "a footpath with no name";
}

// A roundabout drawn this small across is a painted or planted island of about 5 m or less.
export const TINY_CIRCLE_M = 12;
const isCircle = tags => tags.junction === "roundabout" || tags.junction === "circular";
const pointKey = p => `${p[0]},${p[1]}`;

/** Closed circles no wider than TINY_CIRCLE_M among these ways: [{ids, centre, points}]. */
function tinyCircles(ways) {
  let groups = [];
  for (const way of ways) {
    const group = { ways: [way], keys: new Set(way.coords.map(pointKey)) };
    for (const other of groups.filter(g => [...group.keys].some(k => g.keys.has(k)))) {
      group.ways.push(...other.ways);
      for (const k of other.keys) group.keys.add(k);
      groups = groups.filter(g => g !== other);
    }
    groups.push(group);
  }
  return groups.flatMap(({ ways, keys }) => {
    const ends = new Map();
    for (const { coords } of ways) {
      for (const p of [coords[0], coords[coords.length - 1]]) ends.set(pointKey(p), (ends.get(pointKey(p)) || 0) + 1);
    }
    if ([...ends.values()].some(n => n < 2)) return [];                  // only part of a circle
    const points = [...new Map(ways.flatMap(w => w.coords).map(p => [pointKey(p), p])).values()];
    const centre = [0, 1].map(i => points.reduce((t, p) => t + p[i], 0) / points.length);
    const across = 2 * Math.max(...points.map(p => geo.distM(centre, p)));
    return across <= TINY_CIRCLE_M ? [{ ids: new Set(ways.map(w => w.id)), centre, points: keys }] : [];
  });
}

/** Very small roundabouts are ordinary crossings: drop the circle and run each street to its middle. */
function removeTinyCircles(roads) {
  const circles = tinyCircles(roads.filter(r => r.circle));
  const gone = new Set(circles.flatMap(c => [...c.ids]));
  const left = roads.filter(r => !gone.has(r.id));
  for (const { centre, points } of circles) {
    for (const { coords } of left) {
      if (points.has(pointKey(coords[0]))) coords.unshift([...centre]);
      if (points.has(pointKey(coords[coords.length - 1]))) coords.push([...centre]);
    }
  }
  return left.map(({ circle, ...road }) => road);
}

// What the map server is asked for; whyNot() then decides.
const WANTED = '["highway"]["highway"!~"^(motorway|motorway_link|proposed|bus_stop|platform|corridor|elevator|raceway)$"]' +
  '["footway"!~"^(sidewalk|crossing|traffic_island)$"]["service"!~"^(driveway|parking_aisle|drive-through|alley)$"]';

// Large areas are measured by the map server, which cannot look at surroundings, so it is
// only asked for streets and for service roads and walkways that are clearly public.
const COMMON = '["area"!="yes"][!"golf"][!"building"]["indoor"!="yes"]' +
  '["footway"!~"^(sidewalk|crossing|traffic_island)$"]' +
  '["service"!~"^(driveway|parking_aisle|drive-through|alley)$"]';
const ACCESS = ['["access"!~"^(private|no)$"]["foot"!~"^(private|no)$"]',
  '["access"~"^(private|no)$"]["foot"~"^(yes|designated|permissive)$"]'];
const filters = (kinds, extras = [""]) =>
  kinds.flatMap(kind => extras.flatMap(extra => ACCESS.map(access => kind + extra + COMMON + access)));
const LENGTH_FILTERS = [
  ...filters([`["highway"~"^(${[...STREET_KINDS].join("|")})$"]`,
    `["highway"="cycleway"]["surface"!~"^(${UNPAVED})$"]`]),
  ...filters(['["highway"="service"]'], ['["name"]']),
  ...filters([`["highway"~"^(footway|pedestrian|steps)$"]["surface"!~"^(${UNPAVED})$"]`,
    `["highway"~"^(path|track|bridleway)$"]["surface"~"^(${PAVED})$"]`,
    '["highway"="path"]["bicycle"="designated"][!"surface"]'],
  ['["name"]', '["bicycle"="designated"]', '["bridge"]', '["tunnel"="yes"]'])];

// ---- requests ---------------------------------------------------------------
export class RateLimited extends Error {}
export class Unreachable extends Error {}

export async function http(url, options = {}, timeout = 90000) {
  const host = new URL(url).host;
  let response, body;
  try {
    response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeout) });
    body = await response.text();
  } catch (err) {
    throw new Unreachable(`Could not reach ${host}.`);
  }
  if (response.status === 429) throw new RateLimited();
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${host}: ${body.slice(0, 300)}`);
  return [body ? JSON.parse(body) : {}, response.headers];
}

// ---- Strava -----------------------------------------------------------------
export function authorizeUrl(clientId, redirect, state) {
  return STRAVA + "/oauth/authorize?" + new URLSearchParams({
    client_id: clientId, redirect_uri: redirect, response_type: "code",
    scope: "read,activity:read_all", state, approval_prompt: "auto" });
}

/** relay: an optional address that forwards sign-in calls, for when Strava blocks web pages. */
export async function token(keys, grant) {
  const body = new URLSearchParams({ client_id: keys.id, client_secret: keys.secret, ...grant });
  return (await http(keys.relay || STRAVA + "/oauth/token", { method: "POST", body }))[0];
}

/** Whether this page is allowed to talk to Strava's sign-in address at all. */
export async function canSignIn(relay) {
  try {
    await fetch(relay || STRAVA + "/oauth/token", {
      method: "POST", body: new URLSearchParams({ client_id: "0" }), signal: AbortSignal.timeout(20000) });
    return true;                  // any answer we can read means yes
  } catch (err) {
    return false;
  }
}

export async function revoke(keys, accessToken) {
  await http(STRAVA + "/oauth/revoke", {
    method: "POST", body: new URLSearchParams({ token: accessToken }),
    headers: { Authorization: "Basic " + btoa(`${keys.id}:${keys.secret}`) } });
}

/** Returns [data, nearLimit]. */
export async function api(path, accessToken, query = {}) {
  const [data, headers] = await http(`${STRAVA_API}${path}?${new URLSearchParams(query)}`,
    { headers: { Authorization: "Bearer " + accessToken } });
  let near = false;                       // stop just short of the limit: "used in 15 min, used today"
  for (const prefix of ["X-ReadRateLimit", "X-RateLimit"]) {
    const limit = headers.get(prefix + "-Limit"), usage = headers.get(prefix + "-Usage");
    if (limit && usage) {
      const max = limit.split(",").map(Number);
      near ||= usage.split(",").some((used, i) => Number(used) >= max[i] - 1);
    }
  }
  return [data, near];
}

// ---- OpenStreetMap ----------------------------------------------------------
async function overpass(query, attempts = 4) {
  for (let attempt = 0; ; attempt++) {
    try {
      const [data] = await http(OVERPASS, { method: "POST", body: new URLSearchParams({ data: query }) }, 600000);
      if ((data.remark || "").includes("runtime error")) throw new Error("Map server ran out of time or memory");
      await sleep(PAUSE);
      return data;
    } catch (err) {
      if (attempt === attempts - 1) throw new Error("The OpenStreetMap road server is busy. Try again shortly.");
      await sleep(PAUSE * 10 * (attempt + 1));
    }
  }
}

/** Edges of a golf course or parking lot mapped as a closed way or a multipolygon relation. */
function outline(element) {
  const lines = element.type === "way" ? [element.geometry || []]
    : (element.members || []).filter(m => m.type === "way").map(m => m.geometry || []);
  return lines.flatMap(line => line.slice(1).map((b, i) => [[line[i].lat, line[i].lon], [b.lat, b.lon]]));
}

const boxText = ([s, w, n, e], pad = 0) => `(${[s - pad, w - pad, n + pad, e + pad].map(v => v.toFixed(5)).join(",")})`;
const outlineQuery = boxes => boxes.flatMap(b => OUTLINES.flatMap(([, flt, pad]) =>
  ["way", "relation"].map(element => `${element}${flt}${boxText(b, pad)};`))).join("");

/** Split a reply into the roads and the outlines around them. */
function sortReply(elements) {
  const found = Object.fromEntries(OUTLINES.map(([kind]) => [kind, []]));
  const ways = new Map();
  for (const el of elements) {
    const tags = el.tags || {};
    const kind = surroundings(tags);
    if (kind) found[kind].push(outline(el));
    else if (el.type === "way" && "highway" in tags && el.geometry?.length) ways.set(el.id, el);
  }
  const around = Object.fromEntries(Object.entries(found).map(([kind, edges]) => [kind, new geo.Outlines(edges)]));
  const list = [...ways.values()].map(el => ({ id: el.id, tags: el.tags, coords: el.geometry.map(p => [p.lat, p.lon]) }));
  const streets = new Set(list.filter(w => w.tags.name && streetKind(w.tags)).map(w => w.tags.name));
  return { ways: list, around, streets };
}

/** boxes: [[south, west, north, east]] -> [{id, name, coords, half, kind}]
 *  (half: one side of a street? kind: road, service, bike or walk) */
export async function roadsInBoxes(boxes) {
  const every = boxes.map(b => `way${WANTED}${boxText(b)};`).join("");
  const data = await overpass(`[out:json][timeout:180];(${every});out geom;(${outlineQuery(boxes)});out geom;`);
  const { ways, around, streets } = sortReply(data.elements);
  const roads = [];
  for (const { id, tags, coords } of ways) {
    if (whyNot(tags, coords, around, streets)) continue;
    if (tags.oneway === "-1") coords.reverse();                  // keep the points in the direction of travel
    const half = ["yes", "true", "1", "-1"].includes(tags.oneway) && "name" in tags &&
      DIVIDABLE.has(streetKind(tags)) && !isCircle(tags);
    roads.push({ id, name: tags.name || "", coords, half, kind: group(tags), circle: isCircle(tags) });
  }
  return removeTinyCircles(roads);
}

/** Every road and path within a few metres of a point, and why any is left out. */
export async function explain(lat, lon) {
  const box = [lat - 0.0005, lon - 0.0007, lat + 0.0005, lon + 0.0007];
  const data = await overpass(`[out:json][timeout:60];way["highway"](around:30,${lat.toFixed(6)},${lon.toFixed(6)});` +
    `out geom;(${outlineQuery([box])});out geom;`, 2);
  const { ways, around, streets } = sortReply(data.elements);
  const found = ways.map(w => ({ ...w, why: whyNot(w.tags, w.coords, around, streets) }));
  const tiny = new Set(tinyCircles(found.filter(w => !w.why && isCircle(w.tags))).flatMap(c => [...c.ids]));
  return found.map(({ id, tags, why }) => ({ id, tags,
    why: tiny.has(id) ? "a very small roundabout, treated as an ordinary crossing" : why }));
}

/** Overpass's id for the area made from a relation or a way. */
export const areaRef = (osmType, osmId) => ({ relation: 3600000000, way: 2400000000 })[osmType] + Number(osmId);

/** Total runnable road length (metres) in an area, computed by the map server. */
export async function roadLength(areaId) {
  const keep = LENGTH_FILTERS.map(f => `way.all${f};`).join("");
  const data = await overpass(`[out:json][timeout:300][maxsize:1073741824];area(${areaId})->.a;` +
    `way["highway"](area.a)->.all;(${keep});make stat length=sum(length());out;`, 2);
  return Number(data.elements[0].tags.length);
}

export async function countiesIn(areaId) {
  const data = await overpass(`[out:json][timeout:120];area(${areaId})->.a;` +
    'rel(area.a)["boundary"="administrative"]["admin_level"="6"];out ids center;');
  return data.elements.filter(el => el.center).map(el => [el.id, el.center.lat, el.center.lon]);
}

const KINDS = { state: "state", province: "state", county: "county", city: "city", town: "city",
  village: "city", municipality: "city", suburb: "neighborhood", neighbourhood: "neighborhood",
  quarter: "neighborhood", city_district: "neighborhood", borough: "neighborhood" };

function place(item) {
  const geojson = item.geojson || {};
  if (geojson.type !== "Polygon" && geojson.type !== "MultiPolygon") return null;
  return { name: (item.display_name || "").split(",")[0], label: item.display_name,
    kind: KINDS[item.addresstype] || "area", osm_type: item.osm_type, osm_id: item.osm_id, geojson };
}

export async function searchPlaces(text) {
  const url = NOMINATIM + "/search?" + new URLSearchParams(
    { q: text, format: "jsonv2", polygon_geojson: 1, polygon_threshold: 0.0004, limit: 8 });
  await sleep(PAUSE);
  return (await http(url))[0].map(place).filter(Boolean);
}

/** The state, county, city and neighbourhood around a point, where OSM has outlines. */
export async function placesAt(lat, lon) {
  const found = [], seen = new Set();
  for (const [kind, zoom] of [["state", 5], ["county", 8], ["city", 10], ["neighborhood", 14]]) {
    const url = NOMINATIM + "/reverse?" + new URLSearchParams(
      { lat, lon, zoom, format: "jsonv2", polygon_geojson: 1, polygon_threshold: 0.0004 });
    await sleep(PAUSE);
    const item = place((await http(url))[0]);
    if (item && !seen.has(item.osm_id)) {
      seen.add(item.osm_id);
      found.push({ ...item, kind });
    }
  }
  return found;
}
