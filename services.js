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
export const RULES = 4;
const UNPAVED = "unpaved|compacted|fine_gravel|gravel|pebblestone|ground|dirt|earth|grass|grass_paver|" +
  "mud|sand|woodchips|rock|soil|clay";
const PAVED = "paved|asphalt|concrete|concrete:plates|concrete:lanes|paving_stones|sett|cobblestone|" +
  "unhewn_cobblestone|brick|bricks|metal|wood";
// streets, whatever their surface
const STREETS = '["highway"~"^(primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|' +
  'unclassified|residential|living_street|road)$"]';
const SERVICE = '["highway"="service"]';
// walkways and bikeways are taken to be paved unless the map says otherwise
const BIKEWAY = `["highway"="cycleway"]["surface"!~"^(${UNPAVED})$"]`;
const WALKWAYS = [
  `["highway"~"^(footway|pedestrian|steps)$"]["surface"!~"^(${UNPAVED})$"]`,
  // paths and tracks are taken to be unpaved unless the map says otherwise...
  `["highway"~"^(path|track|bridleway)$"]["surface"~"^(${PAVED})$"]`,
  // ...except unlabelled paths signed for bikes, which are nearly always paved trails
  '["highway"="path"]["bicycle"="designated"][!"surface"]',
];
const COMMON = '["area"!="yes"][!"golf"][!"building"]["indoor"!="yes"]' +
  '["footway"!~"^(sidewalk|crossing|traffic_island)$"]' +
  '["service"!~"^(driveway|parking_aisle|drive-through|alley)$"]';
const ACCESS = ['["access"!~"^(private|no)$"]["foot"!~"^(private|no)$"]',
  '["access"~"^(private|no)$"]["foot"~"^(yes|designated|permissive)$"]'];
// what marks a service road or walkway as somewhere the public is meant to go
const SIGNS = ['["name"]', '["foot"="designated"]', '["bicycle"="designated"]'];

const filters = (kinds, extras = [""]) =>
  kinds.flatMap(kind => extras.flatMap(extra => ACCESS.map(access => kind + extra + COMMON + access)));

// Everything that might count is downloaded; counts() then decides, using what surrounds it.
const FILTERS = filters([STREETS, SERVICE, BIKEWAY, ...WALKWAYS]);
// Large areas are measured by the map server, which cannot look at surroundings, so it is
// only asked for service roads and walkways that are clearly public.
const LENGTH_FILTERS = [...filters([STREETS, BIKEWAY]), ...filters([SERVICE], SIGNS),
  ...filters(WALKWAYS, [...SIGNS, '["bridge"]', '["tunnel"="yes"]'])];

const CHECKED_KINDS = new Set(["service", "footway", "path", "cycleway", "track", "bridleway", "pedestrian", "steps"]);
// Streets that are often mapped as two one-way halves when a median divides them
const DIVIDABLE = new Set(["primary", "secondary", "tertiary", "unclassified", "residential", "living_street"]);
const CAMPUS = ["school", "college", "university", "kindergarten", "hospital", "social_facility",
  "nursing_home", "retirement_home"];
const HOMES = ["apartments", "condominium", "retirement_home", "senior_living", "assisted_living"];

// Surroundings that change what counts: [kind, tag filter, how far in degrees to look beyond the tile]
const OUTLINES = [
  ["golf", '["leisure"="golf_course"]', 0.01],
  // surface lots only: paths above an underground garage must stay
  ["parking", '["amenity"="parking"]["parking"!~"^(underground|rooftop|street_side|lane|on_kerb|half_on_kerb)$"]', 0.003],
  // schools, colleges, hospitals and senior living grounds
  ["campus", `["amenity"~"^(${CAMPUS.join("|")})$"]`, 0.01],
  ["campus", '["landuse"="education"]', 0.01],
  // apartment complexes
  ["campus", `["landuse"="residential"]["residential"~"^(${HOMES.join("|")})$"]`, 0.01],
  ["park", '["leisure"~"^(park|recreation_ground)$"]', 0.02],
  ["park", '["landuse"="recreation_ground"]', 0.02],
];

/** Which kind of outline an element is, or null. */
function surroundings(tags) {
  if (tags.leisure === "golf_course") return "golf";
  if (tags.amenity === "parking") return "parking";
  if (CAMPUS.includes(tags.amenity) || tags.landuse === "education" ||
      (tags.landuse === "residential" && HOMES.includes(tags.residential))) return "campus";
  if (tags.leisure === "park" || tags.leisure === "recreation_ground" || tags.landuse === "recreation_ground") return "park";
  return null;
}

/** Does this way belong on the map? around maps outline kind -> geo.Outlines. */
function counts(tags, coords, around) {
  const kind = tags.highway;
  if (!CHECKED_KINDS.has(kind)) return true;                     // an ordinary street
  const designated = tags.foot === "designated" || tags.bicycle === "designated";
  // Many golf cart paths and parking lot lanes carry no label saying so.
  if (!designated && (around.golf.mostlyInside(coords) || around.parking.mostlyInside(coords))) return false;
  // On campus and apartment grounds only a named, signed bike trail passing through counts.
  const signedTrail = "name" in tags && tags.bicycle === "designated";
  if (!signedTrail && around.campus.mostlyInside(coords)) return false;
  if (kind === "cycleway" || "name" in tags || designated) return true;
  if (kind === "service") return false;                          // nameless: lots, loading bays, back lanes
  // A nameless walkway counts in a park or as a bridge or underpass, not around buildings.
  return (tags.bridge ?? "no") !== "no" || tags.tunnel === "yes" || around.park.mostlyInside(coords);
}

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

/** boxes: [[south, west, north, east]] -> [{id, name, coords, half}] (half: one side of a street?) */
export async function roadsInBoxes(boxes) {
  const bbox = ([s, w, n, e], pad = 0) => `(${[s - pad, w - pad, n + pad, e + pad].map(v => v.toFixed(5)).join(",")})`;
  const every = boxes.map(b => `way["highway"]${bbox(b)};`).join("");
  const keep = FILTERS.map(f => `way.all${f};`).join("");
  const outlines = boxes.flatMap(b => OUTLINES.flatMap(([, flt, pad]) =>
    ["way", "relation"].map(element => `${element}${flt}${bbox(b, pad)};`))).join("");
  const data = await overpass(`[out:json][timeout:180];(${every})->.all;(${keep});out geom;(${outlines});out geom;`);
  const found = { golf: [], parking: [], campus: [], park: [] };
  const ways = [];
  for (const el of data.elements) {
    const tags = el.tags || {};
    const kind = surroundings(tags);
    if (kind) found[kind].push(outline(el));
    else if (el.type === "way" && "highway" in tags && el.geometry?.length) ways.push(el);
  }
  const around = Object.fromEntries(Object.entries(found).map(([kind, edges]) => [kind, new geo.Outlines(edges)]));
  const roads = [];
  for (const el of ways) {
    const tags = el.tags;
    const coords = el.geometry.map(p => [p.lat, p.lon]);
    if (!counts(tags, coords, around)) continue;
    if (tags.oneway === "-1") coords.reverse();                  // keep the points in the direction of travel
    const half = ["yes", "true", "1", "-1"].includes(tags.oneway) && "name" in tags &&
      DIVIDABLE.has(tags.highway) && !["roundabout", "circular"].includes(tags.junction);
    roads.push({ id: el.id, name: tags.name || "", coords, half });
  }
  return roads;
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
