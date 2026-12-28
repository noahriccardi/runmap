// Saved data, the background jobs, and coverage statistics.
import * as geo from "./geo.js";
import * as services from "./services.js";
import * as parsers from "./parsers.js";
import { readSqlite } from "./sqlite.js";

const FULL_AREA_KM2 = 700;        // areas up to this size get every road downloaded and drawn
const TILES_PER_QUERY = 12;
const SYNC_EVERY = 30 * 60 * 1000; // between automatic syncs while the page is open

// Lets the page redraw during long jobs. (Timers would crawl in a background tab; messages do not.)
const pause = () => new Promise(done => {
  const channel = new MessageChannel();
  channel.port1.onmessage = () => { channel.port1.close(); done(); };
  channel.port2.postMessage(0);
});
const round6 = v => Math.round(v * 1e6) / 1e6;
const samePoints = (a, b) => a.length === b.length && a.every((p, i) => p[0] === b[i][0] && p[1] === b[i][1]);
const boxesApart = ([s, w, n, e], [s2, w2, n2, e2]) => n2 < s || s2 > n || e2 < w || w2 > e;

export class Engine {
  static async open(store) {
    const engine = new Engine(store);
    await engine.load();
    return engine;
  }

  constructor(store) {
    this.store = store;
    this.kv = new Map();
    this.acts = new Map();       // activity id -> record; hits = {way id: [pieces]} once matched
    this.areas = new Map();
    this.roads = new geo.RoadIndex();
    this.halves = new Map();     // street name -> Map(way id -> points): halves of divided streets
    this.tiles = new Set();      // "y,x" of the map tiles already downloaded
    this.status = { busy: false, message: "", error: "", notes: [] };
    this.pending = new Set();
    this.queue = Promise.resolve();
    this.retryAt = 0;
    this.lastTimed = 0;
    this.cache = null;
    this.version = 0;
    this.inside = new Map();     // area id -> {shape, inside: Map(way id -> pieces), tiles}
    this.jobNumber = 0;
  }

  async load() {
    for (const { key, value } of await this.store.all("kv")) this.kv.set(key, value);
    for (const a of await this.store.all("activities")) this.acts.set(a.id, a);
    for (const a of await this.store.all("areas")) this.areas.set(a.id, a);
    await this.applyNewRules();
    for (const w of await this.store.all("ways")) this.addRoad(w);
    for (const { key } of await this.store.all("tiles")) this.tiles.add(key);
    this.centre(this.halves.keys());
    this.roads.consolidate();
  }

  /** Drop roads saved under older rules. Runs, areas and the Strava link are kept. */
  async applyNewRules() {
    if (this.get("rules") === services.RULES) return;
    const hadRoads = (await this.store.all("tiles")).length > 0;
    await this.store.clear("ways");
    await this.store.clear("tiles");
    for (const a of this.acts.values()) a.hits = null;
    for (const a of this.areas.values()) a.total = null;
    await this.store.put("activities", [...this.acts.values()]);
    await this.store.put("areas", [...this.areas.values()]);
    await this.set("rules", services.RULES);
    if (hadRoads) this.status.notes = ["Road rules changed, so your map was rebuilt."];
  }

  // ---- small helpers ----------------------------------------------------------
  get(key, fallback = null) { return this.kv.has(key) ? this.kv.get(key) : fallback; }
  async set(key, value) {
    this.kv.set(key, value);
    await this.store.put("kv", [{ key, value }]);
  }
  async unset(...keys) {
    for (const key of keys) this.kv.delete(key);
    await this.store.remove("kv", keys);
  }
  types() { return this.get("walks") ? ["Run", "TrailRun", "Walk", "Hike"] : ["Run", "TrailRun"]; }
  changed() { this.version++; }
  say(message) { this.status.message = message; }

  // ---- jobs, one at a time ----------------------------------------------------
  submit(kind, ...args) {
    const key = kind === "import" ? `import ${++this.jobNumber}` : kind + JSON.stringify(args);
    if (this.pending.has(key)) return this.queue;
    if (!this.pending.size) this.status.error = "";
    this.pending.add(key);
    this.status.busy = true;
    this.queue = this.queue.then(async () => {
      try {
        await this["job_" + kind](...args);
        this.say("");
      } catch (err) {
        if (err instanceof services.RateLimited) {
          this.retryAt = (Math.floor(Date.now() / 900000) + 1) * 900000 + 20000;
          this.say("Strava's request limit reached. Keep this page open and the sync resumes by itself " +
                   "in up to 15 minutes (or tomorrow, if today's limit is used up).");
        } else {
          console.error(err);
          this.status.error = err.message;
          this.say("");
        }
      } finally {
        this.pending.delete(key);
        this.status.busy = this.pending.size > 0;
      }
    });
    return this.queue;
  }

  /** Finish what was left over, and keep syncing while the page stays open. */
  start() {
    this.resume();
    const tick = () => {
      const now = Date.now();
      const due = now - this.lastTimed > SYNC_EVERY || (this.retryAt && now > this.retryAt);
      if (due && this.get("token")) {
        this.lastTimed = now;
        this.retryAt = 0;
        this.submit("sync", false);
      }
    };
    tick();
    this.timer = setInterval(tick, 15000);
  }

  /** Queue whatever is unfinished: matching, area downloads and measurements. */
  resume() {
    this.submit("match");
    for (const a of this.areas.values()) if (a.full || a.total == null) this.submit("area", a.id);
  }

  // ---- activities -------------------------------------------------------------
  /** True only for an activity not seen before. */
  async saveActivity(a) {
    const old = this.acts.get(a.id);
    if (!old) {                                  // the same run imported twice under different ids
      for (const other of this.acts.values()) if (other.start === a.start) return false;
    }
    const points = a.points.map(p => [round6(p[0]), round6(p[1])]);
    const record = { id: a.id, source: a.source, name: a.name, type: a.type, start: a.start,
      distance: a.distance, points, hits: old && samePoints(old.points, points) ? old.hits : null };
    this.acts.set(record.id, record);
    await this.store.put("activities", [record]);
    this.changed();
    return !old;
  }

  async removeActivities(test) {
    const ids = [...this.acts.values()].filter(test).map(a => a.id);
    for (const id of ids) this.acts.delete(id);
    await this.store.remove("activities", ids);
    this.changed();
  }

  // ---- Strava -----------------------------------------------------------------
  async setKeys(id, secret, relay) {
    if (!/^\d+$/.test(id) || secret.length < 20) throw new Error("Client ID is a number; the secret is a long code.");
    await this.set("keys", relay ? { id, secret, relay } : { id, secret });
  }

  async finishSignIn(code, scope) {
    if (!(scope || "").includes("activity:read")) {
      throw new Error("Strava linked without permission to read activities. Connect again and leave the boxes ticked.");
    }
    const data = await services.token(this.get("keys"), { grant_type: "authorization_code", code });
    const who = data.athlete || {};
    await this.set("token", { access_token: data.access_token, refresh_token: data.refresh_token,
      expires_at: data.expires_at, athlete: `${who.firstname || ""} ${who.lastname || ""}`.trim() });
    this.lastTimed = Date.now();
    this.submit("sync", true);
  }

  async accessToken() {
    const tok = this.get("token"), keys = this.get("keys");
    if (!tok || !keys) throw new Error("Strava is not connected.");
    if (tok.expires_at < Date.now() / 1000 + 120) {
      let fresh;
      try {
        fresh = await services.token(keys, { grant_type: "refresh_token", refresh_token: tok.refresh_token });
      } catch (err) {
        if (err instanceof services.Unreachable && globalThis.navigator?.onLine !== false &&
            !await services.canSignIn(keys.relay)) {
          throw new Error("Strava is not letting this page renew its sign-in. Press Disconnect (then Cancel, " +
                          "to keep your runs) and follow the note under Link Strava.");
        }
        throw err;
      }
      const { access_token, refresh_token, expires_at } = fresh;
      await this.set("token", { ...tok, access_token, refresh_token, expires_at });   // the old one stops working at once
    }
    return this.get("token").access_token;
  }

  /** One Strava request, counted: a web page often cannot read Strava's own limit headers. */
  async strava(path, query) {
    const now = Date.now() / 1000, window = Math.floor(now / 900), day = Math.floor(now / 86400);
    const last = this.get("usage", {});
    const used = { window, inWindow: last.window === window ? last.inWindow : 0,
      day, inDay: last.day === day ? last.inDay : 0 };
    if (used.inWindow >= 98 || used.inDay >= 990) throw new services.RateLimited();
    used.inWindow++;
    used.inDay++;
    await this.set("usage", used);
    return services.api(path, await this.accessToken(), query);
  }

  /** Fetch new activities from Strava, newest first, then match them to roads. */
  async job_sync(full) {
    this.say("Checking Strava for activities…");
    const query = { per_page: 200 };
    const since = this.get("synced_to");
    if (since && !full) query.after = since - 14 * 86400;       // catch late uploads
    const listed = [];
    for (let page = 1; ; page++) {
      const [batch, nearLimit] = await this.strava("/athlete/activities", { ...query, page });
      listed.push(...batch);
      if (batch.length < 200) break;
      if (nearLimit) throw new services.RateLimited();
    }
    const types = this.types();
    const fresh = listed.filter(a => types.includes(a.sport_type || a.type) && !this.acts.has(String(a.id)))
      .sort((a, b) => b.start_date.localeCompare(a.start_date));
    let limited = false, failed = 0, inARow = 0;
    for (const [n, a] of fresh.entries()) {
      this.say(`Downloading GPS for activity ${n + 1} of ${fresh.length}…`);
      let points = [], nearLimit = false;
      if (!a.manual) {
        try {
          const [streams, near] = await this.strava(`/activities/${a.id}/streams`, { keys: "latlng", key_by_type: "true" });
          points = streams.latlng?.data || [];
          nearLimit = near;
          inARow = 0;
        } catch (err) {
          if (err instanceof services.RateLimited) { limited = true; break; }
          const noGps = err.message.startsWith("HTTP 404") || (err instanceof services.Unreachable && a.trainer);
          if (!noGps) {
            if (!(err instanceof services.Unreachable) || ++inARow >= 3) throw err;
            failed++;
            continue;                                             // try this one again next time
          }
        }
      }
      await this.saveActivity({ id: String(a.id), source: "strava", name: a.name || "Activity",
        type: a.sport_type || a.type, start: a.start_date, distance: a.distance || 0, points });
      if (nearLimit) { limited = true; break; }
    }
    if (!limited) {
      if (listed.length && !failed) {
        const newest = Math.max(...listed.map(a => Date.parse(a.start_date) / 1000));
        await this.set("synced_to", Math.max(newest, since || 0));
      }
      if (full) {                                                 // drop runs that were deleted on Strava
        const keep = new Set(listed.map(a => String(a.id)));
        await this.removeActivities(a => a.source === "strava" && !keep.has(a.id));
      }
    } else if (full) await this.unset("synced_to");               // resume by listing everything again
    await this.job_match();
    if (limited) throw new services.RateLimited();
    await this.set("last_sync", Date.now() / 1000);
    if (failed) this.status.notes = [`${failed} activities could not be downloaded; the next sync tries again.`];
  }

  async disconnect(deleteRuns) {
    if (this.get("token") && this.get("keys")) {
      try {
        await services.revoke(this.get("keys"), await this.accessToken());
      } catch (err) {
        console.warn("Could not revoke access:", err);
      }
    }
    await this.unset("token", "synced_to", "last_sync");
    if (deleteRuns) await this.removeActivities(a => a.source === "strava");
    this.changed();
  }

  // ---- files ------------------------------------------------------------------
  async job_import(file) {
    const lower = file.name.toLowerCase();
    this.say(`Reading ${file.name}…`);
    if (lower.endsWith(".db")) return this.importOld(readSqlite(await file.arrayBuffer(), ["activities", "areas", "kv"]));
    if (lower.endsWith(".json")) return this.restore(JSON.parse(await file.text()));
    const problems = [];
    let count = 0;
    if (lower.endsWith(".zip")) {
      for await (const a of parsers.readExport(file, problems)) {
        if (await this.saveActivity(a)) count++;
        this.say(`Imported ${count} activities…`);
        await pause();
      }
    } else {
      const a = await parsers.singleActivity(file.name, new Uint8Array(await file.arrayBuffer()));
      if (await this.saveActivity(a)) count++;
    }
    this.status.notes = [`Imported ${count} new activities from ${file.name}.`];
    if (problems.length) this.status.notes.push(`Could not read ${problems.length} file(s). First: ${problems[0]}`);
    await this.job_match();
  }

  /** Bring over runs, areas and the Strava link from the old RunMap's data/runmap.db. */
  async importOld({ activities, areas, kv }) {
    let count = 0;
    for (const a of activities) {
      if (await this.saveActivity({ ...a, points: JSON.parse(a.points) })) count++;
      if (count % 25 === 0) await pause();
    }
    const old = Object.fromEntries(kv.map(row => [row.key, JSON.parse(row.value)]));
    if (old.walks) await this.set("walks", true);
    if (old.keys && old.token && !this.get("token")) {
      for (const key of ["keys", "token", "synced_to", "last_sync"]) if (old[key] != null) await this.set(key, old[key]);
    }
    for (const a of areas) await this.addArea(a.name, a.kind, JSON.parse(a.geojson), a.osm_type, a.osm_id);
    this.status.notes = [`Brought over ${count} activities and ${areas.length} areas from the old RunMap.`];
    await this.job_match();
  }

  /** Everything worth keeping. Strava keys are left out so the file is safe to store anywhere. */
  backup() {
    return { app: "runmap", version: 1, saved: new Date().toISOString(), walks: !!this.get("walks"),
      activities: [...this.acts.values()].map(({ hits, ...a }) => a),
      areas: [...this.areas.values()].map(({ id, total, full, ...a }) => a) };
  }

  async restore(data) {
    if (data?.app !== "runmap") throw new Error("That is not a RunMap backup.");
    let count = 0;
    for (const a of data.activities) {
      if (await this.saveActivity(a)) count++;
      if (count % 25 === 0) await pause();
    }
    if (data.walks) await this.set("walks", true);
    for (const a of data.areas) await this.addArea(a.name, a.kind, a.geojson, a.osm_type, a.osm_id);
    this.status.notes = [`Restored ${count} activities from the backup.`];
    await this.job_match();
  }

  async setWalks(on) {
    await this.set("walks", on);
    this.changed();
    if (on && this.get("token")) this.submit("sync", true);
    this.submit("match");
  }

  // ---- roads ------------------------------------------------------------------
  addRoad({ id, name, coords, half, kind }) {
    this.roads.add(id, name, coords, kind);
    if (half && !geo.KEEP_SPLIT.has(name) && this.roads.ways.has(id)) {
      if (!this.halves.has(name)) this.halves.set(name, new Map());
      this.halves.get(name).set(id, this.roads.ways.get(id).pts);
    }
  }

  /** Redraw these streets' divided parts. Returns the ids of the ways that changed. */
  centre(names) {
    const changed = new Set();
    for (const name of names) {
      const sides = this.halves.get(name);
      if (!sides || sides.size < 2) continue;
      for (const [id, [pts, hidden]] of geo.mergeCarriageways(sides)) {
        if (this.roads.put(id, name, pts, hidden)) changed.add(id);
      }
    }
    return changed;
  }

  /** These roads moved: measure them again and rematch the runs that used them. */
  async forget(ids) {
    for (const { inside } of this.inside.values()) for (const id of ids) inside.delete(id);
    const stale = [...this.acts.values()].filter(a => a.hits && Object.keys(a.hits).some(w => ids.has(Number(w))));
    for (const a of stale) a.hits = null;
    await this.store.put("activities", stale);
  }

  async loadTiles(wanted, label) {
    const missing = [...wanted].filter(k => !this.tiles.has(k)).sort();
    for (let start = 0; start < missing.length; start += TILES_PER_QUERY) {
      const group = missing.slice(start, start + TILES_PER_QUERY);
      this.say(`${label}: map tile ${start + 1} of ${missing.length}…`);
      const boxes = group.map(key => {
        const [y, x] = key.split(",").map(Number);
        return [y * geo.TILE, x * geo.TILE, (y + 1) * geo.TILE, (x + 1) * geo.TILE];
      });
      const ways = await services.roadsInBoxes(boxes);
      const added = [], names = new Set();
      for (const way of ways) {
        if (this.roads.ways.has(way.id) || way.coords.length < 2) continue;
        this.addRoad(way);
        added.push(way);
        if (way.half) names.add(way.name);
      }
      const fresh = new Set(added.map(w => w.id));
      const centred = this.centre(names);
      const folded = this.roads.consolidate(new Set([...fresh, ...centred]));
      const moved = new Set([...centred, ...folded].filter(id => !fresh.has(id)));
      if (moved.size) await this.forget(moved);
      await this.store.put("ways", added);
      await this.store.put("tiles", group.map(key => ({ key })));
      for (const key of group) this.tiles.add(key);
      this.changed();
    }
  }

  /** What the map data holds at a spot, and what this map did with each road or path there. */
  async check(lat, lon) {
    const found = await services.explain(lat, lon);
    return found.map(({ id, tags, why }) => {
      const way = this.roads.ways.get(id);
      let result = why ? "Left out: " + why + "." : "Counts.";
      if (!why && !way) result = "Counts, but roads here have not been downloaded yet.";
      else if (!why && way.lengths.every(v => !v)) {
        const to = [...way.alias.values()].find(list => list.length);
        if (to) result = `Counts as part of ${this.roads.ways.get(to[0][0]).name || "the road or path"} beside it.`;
        else if (way.alias.size) result = "A short link beside a road, not counted on its own.";
        else result = "Drawn as one line with the other side of the street.";
      }
      return { name: tags.name || "No name", type: tags.highway, result,
        tags: Object.entries(tags).map(([k, v]) => `${k}=${v}`).join(", "), id };
    });
  }

  unmatched() { return [...this.acts.values()].filter(a => !a.hits); }

  async job_match() {
    const need = new Set();
    for (const a of this.unmatched()) for (const key of geo.tilesForTrack(a.points)) need.add(key);
    await this.loadTiles(need, "Downloading roads near your runs");
    const todo = this.unmatched();      // asked again: new roads can send earlier runs back
    for (const [n, a] of todo.entries()) {
      this.say(`Matching activity ${n + 1} of ${todo.length} to roads…`);
      if (this.acts.get(a.id) !== a) continue;          // removed or replaced meanwhile
      a.hits = this.roads.match(a.points);
      this.changed();
      await this.store.put("activities", [a]);
      if (n % 5 === 4) await pause();
    }
  }

  async job_loadBox(s, w, n, e) {
    const lo = geo.tileOf(s, w), hi = geo.tileOf(n, e);
    if ((hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) > 250) throw new Error("That view is too large. Zoom in, then load roads.");
    const tiles = [];
    for (let y = lo[0]; y <= hi[0]; y++) for (let x = lo[1]; x <= hi[1]; x++) tiles.push(`${y},${x}`);
    await this.loadTiles(tiles, "Downloading roads for this view");
    await this.job_match();
  }

  // ---- areas ------------------------------------------------------------------
  async addArea(name, kind, geojson, osmType = null, osmId = null) {
    const shape = new geo.Area(geojson);
    const full = shape.sizeKm2() <= FULL_AREA_KM2;
    if (!full && osmType !== "relation" && osmType !== "way") {
      throw new Error("That drawn area is too large. Search for it by name instead.");
    }
    if (osmId && [...this.areas.values()].some(a => a.osm_id === osmId)) return;
    const id = Math.max(0, ...this.areas.keys()) + 1;
    const area = { id, name: name.slice(0, 80), kind, geojson, osm_type: osmType, osm_id: osmId, total: null, full };
    this.areas.set(id, area);
    this.changed();
    await this.store.put("areas", [area]);
    this.submit("area", id);
  }

  async job_area(areaId) {
    const area = this.areas.get(areaId);
    if (!area) return;
    const shape = new geo.Area(area.geojson);
    if (area.full) {
      await this.loadTiles(shape.tiles(), `Downloading roads in ${area.name}`);
      await this.job_match();
      return;
    }
    this.say(`Measuring all roads in ${area.name}…`);
    const ref = services.areaRef(area.osm_type, area.osm_id);
    let total;
    const counties = area.kind !== "state" ? []        // a whole state is too big for one request
      : (await services.countiesIn(ref)).filter(([, lat, lon]) => shape.contains(lat, lon));
    if (counties.length) {                             // ...so it is added up county by county
      total = 0;
      for (const [n, [county]] of counties.entries()) {
        this.say(`Measuring ${area.name}: county ${n + 1} of ${counties.length}…`);
        total += await services.roadLength(services.areaRef("relation", county));
      }
    } else total = await services.roadLength(ref);
    if (this.areas.get(areaId) !== area) return;
    area.total = total;
    await this.store.put("areas", [area]);
    this.changed();
  }

  async deleteArea(areaId) {
    this.areas.delete(areaId);
    this.inside.delete(areaId);
    this.changed();
    await this.store.remove("areas", [areaId]);
  }

  // ---- statistics -------------------------------------------------------------
  /** Replay activities oldest-first so each one is credited only with new road. */
  coverage() {
    const old = this.cache;
    // While a long job is running, refresh at most every 15 seconds.
    if (old && (old.version === this.version || (this.status.busy && Date.now() - old.at < 15000))) return old;
    const covered = new Map(), runs = [], types = this.types();
    let total = 0, unique = 0;
    const list = [...this.acts.values()].filter(a => types.includes(a.type))
      .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
    for (const a of list) {
      total += a.distance;
      let fresh = [], onRoad = null, added = null;
      if (a.hits) {
        const touched = new Set();
        onRoad = 0;
        for (const [key, pieces] of Object.entries(a.hits)) {
          const id = Number(key), way = this.roads.ways.get(id);
          if (!way) continue;
          touched.add(id);
          if (!covered.has(id)) covered.set(id, new Set());
          const have = covered.get(id);
          for (const i of pieces) {
            onRoad += way.lengths[i] || 0;
            if (!have.has(i)) { have.add(i); fresh.push([id, i]); }
          }
        }
        for (const item of this.roads.fillGaps(covered, touched)) fresh.push(item);
        added = fresh.reduce((t, [id, i]) => t + this.roads.ways.get(id).lengths[i], 0);
        unique += added;
      }
      runs.push({ id: a.id, name: a.name, type: a.type, start: a.start, distance: a.distance,
        new: added, road: onRoad, fresh });
    }
    this.cache = { covered, runs, distance: total, unique, version: this.version, at: Date.now() };
    return this.cache;
  }

  areaStats() {
    const { covered } = this.coverage();
    return [...this.areas.values()].sort((a, b) => a.id - b.id).map(area => {
      let known = this.inside.get(area.id);
      if (!known) {
        const shape = new geo.Area(area.geojson);
        known = { shape, inside: new Map(), tiles: area.full ? shape.tiles() : new Set() };
        this.inside.set(area.id, known);
      }
      const { shape, inside, tiles } = known;
      for (const [id, way] of this.roads.ways) {
        if (inside.has(id)) continue;                                  // only new roads
        const found = [];
        if (!boxesApart(shape.bbox, way.box)) {
          for (let i = 0; i + 1 < way.pts.length; i++) {
            const a = way.pts[i], b = way.pts[i + 1];
            if (shape.contains((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)) found.push(i);
          }
        }
        inside.set(id, found);
      }
      let done = 0, all = 0;
      for (const [id, pieces] of inside) {
        if (!pieces.length) continue;
        const lengths = this.roads.ways.get(id).lengths, have = covered.get(id);
        for (const i of pieces) {
          if (area.full) all += lengths[i];
          if (have?.has(i)) done += lengths[i];
        }
      }
      const total = !area.full ? area.total : [...tiles].every(k => this.tiles.has(k)) ? all : null;
      return { id: area.id, name: area.name, kind: area.kind, covered: done, total, bbox: shape.bbox, geojson: area.geojson };
    });
  }

  /** Everything the sidebar shows. */
  state() {
    const status = { ...this.status };          // read first, so "not busy" never comes with old figures
    const { distance, unique, runs } = this.coverage();
    const token = this.get("token"), keys = this.get("keys");
    return { connected: !!token, athlete: token?.athlete || "", clientId: keys?.id || "", relay: keys?.relay || "",
      walks: !!this.get("walks"), status, lastSync: this.get("last_sync"), distance, unique,
      runs: runs.map(({ fresh, ...r }) => r), areas: this.areaStats() };
  }

  /** [name, line] for every named street that reaches into the box. */
  streetNames(s, w, n, e) {
    const byName = new Map();
    for (const way of this.roads.ways.values()) {
      if (!way.name || boxesApart([s, w, n, e], way.box)) continue;
      for (const [, part] of geo.runs(way.pts, way.lengths.map(l => (l ? true : null)))) {
        if (!byName.has(way.name)) byName.set(way.name, []);
        byName.get(way.name).push(part.map(([a, b]) => [round6(a), round6(b)]));
      }
    }
    return [...byName].flatMap(([name, lines]) => geo.chain(lines).map(line => [name, geo.corners(line)]));
  }

  /** Road lines inside a box, split into covered and not yet covered. */
  lines(s, w, n, e, includeOpen) {
    const { covered } = this.coverage();
    const done = [], open = [];
    for (const [id, way] of this.roads.ways) {
      if (boxesApart([s, w, n, e], way.box)) continue;
      const have = covered.get(id);
      if (!have && !includeOpen) continue;
      const keys = way.lengths.map((length, i) => (length ? !!have?.has(i) : null));
      for (const [ran, part] of geo.runs(way.pts, keys)) if (ran || includeOpen) (ran ? done : open).push(part);
    }
    return { covered: done, open };
  }

  runDetail(id) {
    const a = this.acts.get(id);
    if (!a) return null;
    const run = this.coverage().runs.find(r => r.id === id);
    const fresh = (run?.fresh || []).map(([w, i]) => [this.roads.ways.get(w), i])
      .filter(([way, i]) => way.lengths[i]).map(([way, i]) => [way.pts[i], way.pts[i + 1]]);
    return { track: a.points, fresh };
  }

  /** A point where you run often, used to suggest your state, county and city. */
  mostCommonStart() {
    const starts = [...this.acts.values()].filter(a => a.points.length).map(a => a.points[0]);
    if (!starts.length) return null;
    const counts = new Map();
    for (const p of starts) counts.set(geo.tileKey(...p), (counts.get(geo.tileKey(...p)) || 0) + 1);
    const [top] = [...counts].sort((a, b) => b[1] - a[1])[0];
    return starts.find(p => geo.tileKey(...p) === top);
  }
}
