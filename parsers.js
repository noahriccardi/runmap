// Read activities from GPX, TCX, FIT files and Strava's bulk export ZIP.
import * as geo from "./geo.js";

const FOOT_TYPES = { run: "Run", trailrun: "TrailRun", walk: "Walk", hike: "Hike", walking: "Walk", hiking: "Hike" };
const FIT_EPOCH = 631065600;
const FIT_SPORTS = { 1: "Run", 11: "Walk", 17: "Hike" };

export const iso = date => date.toISOString().replace(/\.\d+Z$/, "Z");
export const footType = text => FOOT_TYPES[(text || "").replaceAll(" ", "").toLowerCase()] || null;

function xml(data) {
  // Strava's TCX exports often start with stray spaces, hence trimStart.
  const doc = new DOMParser().parseFromString(new TextDecoder().decode(data).trimStart(), "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new Error("not a readable XML file");
  return doc;
}
const all = (node, tag) => [...node.getElementsByTagNameNS("*", tag)];
const childText = (node, tag) => [...node.children].find(c => c.localName === tag)?.textContent.trim() || null;

function parseGpx(data) {
  const doc = xml(data);
  const points = [];
  let start = null;
  for (const point of all(doc, "trkpt")) {
    points.push([Number(point.getAttribute("lat")), Number(point.getAttribute("lon"))]);
    start ||= childText(point, "time");
  }
  const track = all(doc, "trk")[0];
  return { points, start, name: track && childText(track, "name"), sport: track && childText(track, "type") };
}

function parseTcx(data) {
  const doc = xml(data);
  const points = [];
  let start = null;
  for (const point of all(doc, "Trackpoint")) {
    const lat = all(point, "LatitudeDegrees")[0]?.textContent, lon = all(point, "LongitudeDegrees")[0]?.textContent;
    if (lat != null && lon != null) {
      points.push([Number(lat), Number(lon)]);
      start ||= childText(point, "Time");
    }
  }
  return { points, start, name: null, sport: all(doc, "Activity")[0]?.getAttribute("Sport") || null };
}

/** Just enough of the FIT format to pull out positions, start time and sport. */
function parseFit(data) {
  const points = [];
  let start = null, sport = null, pos = 0;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const magic = at => String.fromCharCode(...data.subarray(at, at + 4));
  while (pos + 12 <= data.length && magic(pos + 8) === ".FIT") {
    const header = data[pos];
    const end = pos + header + view.getUint32(pos + 4, true);
    let i = pos + header;
    const defs = new Map();
    while (i < end && i < data.length) {
      const head = data[i++];
      let local;
      if (head & 0x80) local = (head >> 5) & 3;                       // compressed-timestamp data record
      else if (head & 0x40) {                                          // definition record
        const big = data[i + 1] !== 0;
        const number = view.getUint16(i + 2, !big);
        const count = data[i + 4];
        i += 5;
        const fields = [];
        for (let k = 0; k < count; k++) fields.push([data[i + 3 * k], data[i + 3 * k + 1]]);
        i += 3 * count;
        let extra = 0;
        if (head & 0x20) {                                             // developer fields: skip their bytes
          const n = data[i];
          for (let k = 0; k < n; k++) extra += data[i + 2 + 3 * k];
          i += 1 + 3 * n;
        }
        defs.set(head & 0x0f, { number, big, fields, extra });
        continue;
      } else local = head & 0x0f;
      const def = defs.get(local);
      if (!def) throw new Error("damaged FIT file");
      const values = new Map();
      for (const [field, size] of def.fields) {
        values.set(field, [i, size]);
        i += size;
      }
      i += def.extra;
      const num = (field, signed = false) => {
        if (!values.has(field)) return null;
        const [at, size] = values.get(field);
        let n = 0;
        for (let k = 0; k < size && k < 6; k++) n = n * 256 + data[at + (def.big ? k : size - 1 - k)];
        return signed && n >= 2 ** (8 * size - 1) ? n - 2 ** (8 * size) : n;
      };
      if (def.number === 20) {                                         // GPS record
        const lat = num(0, true), lon = num(1, true);
        if (lat !== null && lon !== null && lat !== 0x7fffffff && lon !== 0x7fffffff) {
          points.push([lat * 180 / 2 ** 31, lon * 180 / 2 ** 31]);
          const stamp = num(253);
          if (start === null && stamp && stamp !== 0xffffffff) start = iso(new Date((stamp + FIT_EPOCH) * 1000));
        }
      } else if (def.number === 18) sport = FIT_SPORTS[num(5)] || "Other";   // session summary
    }
    pos = end + 2;                                                     // skip CRC; files can be chained
  }
  return { points, start, name: null, sport };
}

export async function inflate(blob, format) {
  const stream = blob.stream().pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function parseFile(name, data) {
  let lower = name.toLowerCase();
  if (lower.endsWith(".gz")) {
    data = await inflate(new Blob([data]), "gzip");
    lower = lower.slice(0, -3);
  }
  if (lower.endsWith(".gpx")) return parseGpx(data);
  if (lower.endsWith(".tcx")) return parseTcx(data);
  if (lower.endsWith(".fit")) return parseFit(data);
  throw new Error("Unsupported file type: " + name);
}

export async function singleActivity(filename, data) {
  const { points, start, name, sport } = await parseFile(filename, data);
  if (points.length < 2) throw new Error("No GPS points found in " + filename);
  const kind = footType(sport) || ([null, undefined, "running", "Running", "9"].includes(sport) ? "Run" : null);
  if (!kind) throw new Error(`${filename} is not a run, walk or hike`);
  const when = start || iso(new Date());
  return { id: "file-" + when, source: "file", name: name || filename.split("/").pop(), type: kind,
    start: when, distance: geo.trackLength(points), points };
}

// ---- ZIP ----------------------------------------------------------------------
/** List a ZIP's files by reading only its index, so that large exports stay out of memory. */
async function zipEntries(file) {
  const tail = new Uint8Array(await file.slice(Math.max(0, file.size - 70000)).arrayBuffer());
  const view = new DataView(tail.buffer);
  let end = tail.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("That ZIP file is damaged or incomplete.");
  let count = view.getUint16(end + 10, true), size = view.getUint32(end + 12, true), offset = view.getUint32(end + 16, true);
  if ((count === 0xffff || size === 0xffffffff || offset === 0xffffffff) && end >= 20 &&
      view.getUint32(end - 20, true) === 0x07064b50) {                  // very large ZIPs
    const at = Number(view.getBigUint64(end - 12, true));
    const big = new DataView(await file.slice(at, at + 56).arrayBuffer());
    count = Number(big.getBigUint64(32, true));
    size = Number(big.getBigUint64(40, true));
    offset = Number(big.getBigUint64(48, true));
  }
  const index = new Uint8Array(await file.slice(offset, offset + size).arrayBuffer());
  const iv = new DataView(index.buffer), text = new TextDecoder();
  const entries = new Map();
  for (let at = 0, n = 0; n < count && at + 46 <= index.length; n++) {
    const method = iv.getUint16(at + 10, true);
    let packed = iv.getUint32(at + 20, true), full = iv.getUint32(at + 24, true), local = iv.getUint32(at + 42, true);
    const nameLength = iv.getUint16(at + 28, true), extraLength = iv.getUint16(at + 30, true);
    const commentLength = iv.getUint16(at + 32, true);
    const name = text.decode(index.subarray(at + 46, at + 46 + nameLength));
    let extra = at + 46 + nameLength;
    while (extra + 4 <= at + 46 + nameLength + extraLength) {
      const id = iv.getUint16(extra, true), length = iv.getUint16(extra + 2, true);
      if (id === 1) {
        let p = extra + 4;
        const next = () => { const v = Number(iv.getBigUint64(p, true)); p += 8; return v; };
        if (full === 0xffffffff) full = next();
        if (packed === 0xffffffff) packed = next();
        if (local === 0xffffffff) local = next();
      }
      extra += 4 + length;
    }
    entries.set(name, { method, packed, local });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

async function zipRead(file, entry) {
  const head = new DataView(await file.slice(entry.local, entry.local + 30).arrayBuffer());
  const start = entry.local + 30 + head.getUint16(26, true) + head.getUint16(28, true);
  const data = file.slice(start, start + entry.packed);
  if (entry.method === 0) return new Uint8Array(await data.arrayBuffer());
  if (entry.method === 8) return inflate(data, "deflate-raw");
  throw new Error("unsupported ZIP compression");
}

// ---- Strava export -------------------------------------------------------------
function csv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function exportDate(text) {
  const t = text.trim();
  let m, year, month, day, hour, minute, second;
  if ((m = t.match(/^([A-Za-z]{3}) (\d{1,2}), (\d{4}), (\d{1,2}):(\d\d):(\d\d)\s([AP])M$/i))) {
    [month, day, year] = [MONTHS.indexOf(m[1].toLowerCase()), +m[2], +m[3]];
    [hour, minute, second] = [(+m[4] % 12) + (m[7].toUpperCase() === "P" ? 12 : 0), +m[5], +m[6]];
  } else if ((m = t.match(/^(\d{1,2}) ([A-Za-z]{3}) (\d{4}), (\d\d):(\d\d):(\d\d)$/))) {
    [day, month, year] = [+m[1], MONTHS.indexOf(m[2].toLowerCase()), +m[3]];
    [hour, minute, second] = [+m[4], +m[5], +m[6]];
  } else if ((m = t.match(/^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)$/))) {
    [year, month, day, hour, minute, second] = [+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]];
  } else return null;
  return month < 0 ? null : iso(new Date(Date.UTC(year, month, day, hour, minute, second)));
}

/** Yield run/walk/hike activities from a Strava bulk-export ZIP. */
export async function* readExport(file, problems) {
  const entries = await zipEntries(file);
  const table = [...entries.keys()].find(n => n.split("/").pop() === "activities.csv");
  if (!table) throw new Error("No activities.csv in this ZIP. Upload the whole Strava export.");
  const base = table.slice(0, -"activities.csv".length);
  const rows = csv(new TextDecoder().decode(await zipRead(file, entries.get(table))).replace(/^\uFEFF/, ""));
  const head = rows[0] || [];
  const missing = ["Activity ID", "Activity Type", "Filename"].filter(c => !head.includes(c));
  if (missing.length) {
    throw new Error(`activities.csv is missing ${missing.join(", ")}. Set Strava's language to English and request the export again.`);
  }
  const distances = head.map((h, i) => (h === "Distance" ? i : -1)).filter(i => i >= 0);
  for (const row of rows.slice(1)) {
    const get = column => (head.includes(column) ? row[head.indexOf(column)] || "" : "");
    const kind = footType(get("Activity Type")), filename = get("Filename");
    if (!kind || !filename) continue;                  // no file means no GPS (manual entry)
    let points;
    try {
      const entry = entries.get(base + filename);
      if (!entry) throw new Error("missing from the ZIP");
      points = (await parseFile(filename, await zipRead(file, entry))).points;
    } catch (err) {                                    // one bad file must not stop the rest
      problems.push(`${filename}: ${err.message}`);
      continue;
    }
    if (points.length < 2) continue;
    // The export has two "Distance" columns: the second is in metres.
    const distance = distances.length > 1 ? Number(row[distances[1]]) || 0 : 0;
    yield { id: get("Activity ID"), source: "export", name: get("Activity Name") || "Activity", type: kind,
      start: exportDate(get("Activity Date")) || "1970-01-01T00:00:00Z",
      distance: distance || geo.trackLength(points), points };
  }
}
