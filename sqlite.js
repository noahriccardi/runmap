// Just enough of the SQLite file format to read the data file of the old, run-it-yourself RunMap.

export function readSqlite(buffer, wanted) {
  const bytes = new Uint8Array(buffer), view = new DataView(buffer), text = new TextDecoder();
  if (text.decode(bytes.subarray(0, 15)) !== "SQLite format 3") throw new Error("That is not a RunMap data file.");
  const pageSize = view.getUint16(16) === 1 ? 65536 : view.getUint16(16);
  const usable = pageSize - bytes[20];

  function varint(at) {                       // -> [value, bytes used]
    let value = 0;
    for (let i = 0; i < 8; i++) {
      value = value * 128 + (bytes[at + i] & 0x7f);
      if (!(bytes[at + i] & 0x80)) return [value, i + 1];
    }
    return [value * 256 + bytes[at + 8], 9];
  }

  function payload(at, size) {                // gather a record, following overflow pages
    const most = usable - 35;
    let local = size;
    if (size > most) {
      const least = Math.floor((usable - 12) * 32 / 255) - 23;
      local = least + ((size - least) % (usable - 4));
      if (local > most) local = least;
    }
    if (local === size) return bytes.subarray(at, at + size);
    const out = new Uint8Array(size);
    out.set(bytes.subarray(at, at + local));
    let done = local, next = view.getUint32(at + local);
    while (next && done < size) {
      const start = (next - 1) * pageSize, take = Math.min(usable - 4, size - done);
      out.set(bytes.subarray(start + 4, start + 4 + take), done);
      done += take;
      next = view.getUint32(start);
    }
    return out;
  }

  function record(data) {
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const read = at => {
      let value = 0;
      for (let i = 0; i < 9; i++) {
        value = value * 128 + (data[at + i] & 0x7f);
        if (!(data[at + i] & 0x80)) return [value, i + 1];
      }
      return [value, 9];
    };
    let [headerSize, at] = read(0), body = headerSize;
    const values = [];
    while (at < headerSize) {
      const [type, used] = read(at);
      at += used;
      if (type === 0) values.push(null);
      else if (type === 8 || type === 9) values.push(type - 8);
      else if (type === 7) { values.push(dv.getFloat64(body)); body += 8; }
      else if (type < 7) {
        const size = [0, 1, 2, 3, 4, 6, 8][type];
        let n = 0n;
        for (let i = 0; i < size; i++) n = (n << 8n) | BigInt(data[body + i]);
        values.push(Number(BigInt.asIntN(size * 8, n)));
        body += size;
      } else {
        const size = Math.floor((type - 12) / 2), slice = data.subarray(body, body + size);
        values.push(type % 2 ? text.decode(slice) : slice);
        body += size;
      }
    }
    return values;
  }

  function* rows(page) {                      // every [rowid, values] in a table's tree
    const start = (page - 1) * pageSize, head = page === 1 ? start + 100 : start;
    const kind = bytes[head], cells = view.getUint16(head + 3);
    const pointers = head + (kind === 5 ? 12 : 8);
    for (let i = 0; i < cells; i++) {
      let at = start + view.getUint16(pointers + 2 * i);
      if (kind === 5) { yield* rows(view.getUint32(at)); continue; }
      const [size, a] = varint(at);
      const [rowid, b] = varint(at + a);
      yield [rowid, record(payload(at + a + b, size))];
    }
    if (kind === 5) yield* rows(view.getUint32(head + 8));
  }

  const tables = new Map();
  for (const [, [type, name, , root, sql]] of rows(1)) {
    if (type === "table") tables.set(name, { root, sql });
  }
  const out = {};
  for (const name of wanted) {
    const table = tables.get(name);
    if (!table) { out[name] = []; continue; }
    const columns = table.sql.slice(table.sql.indexOf("(") + 1, table.sql.lastIndexOf(")"))
      .split(/,(?![^(]*\))/).map(c => c.trim()).filter(c => !/^(PRIMARY|UNIQUE|FOREIGN|CHECK)\b/i.test(c));
    out[name] = [...rows(table.root)].map(([rowid, values]) => Object.fromEntries(columns.map((column, i) => {
      const key = column.split(/\s+/)[0];
      // an "INTEGER PRIMARY KEY" column is the row id and is not stored in the record
      return [key, /INTEGER PRIMARY KEY/i.test(column) ? rowid : values[i] ?? null];
    })));
  }
  return out;
}
