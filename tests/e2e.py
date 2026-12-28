"""Drive the real page in a browser against stand-in services.  Run:  python3 -B tests/e2e.py"""
import csv, gzip, io, json, os, random, sqlite3, struct, subprocess, sys, tempfile, time, zipfile, zlib
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
import mock

BASE = "http://localhost:8200/"
MOCK = "http://127.0.0.1:8999"
TMP = tempfile.mkdtemp()
env = {**os.environ, "NO_PROXY": "127.0.0.1,localhost", "no_proxy": "127.0.0.1,localhost", "PYTHONDONTWRITEBYTECODE": "1"}
quiet = {"env": env, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
procs = [subprocess.Popen([sys.executable, "-B", os.path.join(HERE, "mock.py")], **quiet),
         subprocess.Popen([sys.executable, "-m", "http.server", "8200", "--bind", "127.0.0.1", "--directory", ROOT], **quiet)]
SETUP = "window.RUNMAP_SERVICES = %s;" % json.dumps(
    {"strava": MOCK, "overpass": MOCK + "/api", "nominatim": MOCK, "pause": 0})

def png(size=256):     # a mottled green square standing in for an aerial photo
    random.seed(3)
    block = [[random.randint(-18, 18) for _ in range(16)] for _ in range(16)]
    raw = b"".join(b"\0" + b"".join(bytes((70 + block[y // 16][x // 16], 96 + block[y // 16][x // 16],
                   62 + block[y // 16][x // 16])) for x in range(size)) for y in range(size))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))

def fit_file(points):
    body = bytearray()
    body += bytes([0x40, 0, 0]) + struct.pack("<H", 20) + bytes([3, 253, 4, 0x86, 0, 4, 0x85, 1, 4, 0x85])
    for k, (lat, lon) in enumerate(points):
        body += bytes([0]) + struct.pack("<Iii", 1100000000 + k, int(lat * 2**31 / 180), int(lon * 2**31 / 180))
    return bytes([14, 16]) + struct.pack("<H", 100) + struct.pack("<I", len(body)) + b".FIT\0\0" + bytes(body) + b"\0\0"

def gpx(pts, when="2025-05-01T10:00:00Z"):
    return ('<?xml version="1.0"?><gpx xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Single file</name><trkseg>' +
            "".join(f'<trkpt lat="{a}" lon="{b}"><time>{when}</time></trkpt>' for a, b in pts) + "</trkseg></trk></gpx>")

def export_zip(path):
    def tcx(pts):
        return ('          <?xml version="1.0"?><TrainingCenterDatabase xmlns="x"><Activities><Activity Sport="Running"><Lap><Track>' +
                "".join(f"<Trackpoint><Time>2025-06-01T10:00:00Z</Time><Position><LatitudeDegrees>{a}</LatitudeDegrees>"
                        f"<LongitudeDegrees>{b}</LongitudeDegrees></Position></Trackpoint>" for a, b in pts) +
                "</Track></Lap></Activity></Activities></TrainingCenterDatabase>")
    a, b, c = mock.route([(6, 6), (12, 6)]), mock.route([(20, 6), (20, 14)]), mock.route([(6, 20), (15, 20)])
    out = io.StringIO()
    w = csv.writer(out)
    w.writerow(["Activity ID", "Activity Date", "Activity Name", "Activity Type", "Distance", "Filename", "Distance"])
    w.writerow(["501", "May 1, 2025, 10:00:00 AM", 'Export "GPX", one', "Run", "1.3", "activities/501.gpx", "1320.0"])
    w.writerow(["502", "Jun 1, 2025, 10:00:00 AM", "Export TCX", "Run", "1.7", "activities/502.tcx.gz", ""])
    w.writerow(["503", "Jul 1, 2025, 10:00:00 PM", "Export FIT", "Trail Run", "2.0", "activities/503.fit.gz", "2000"])
    w.writerow(["504", "Jul 2, 2025, 10:00:00 AM", "Ride", "Ride", "2.0", "activities/x.gpx", "2000"])
    w.writerow(["505", "Jul 3, 2025, 10:00:00 AM", "Broken", "Run", "2.0", "activities/505.gpx", "2000"])
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("activities.csv", out.getvalue())
        z.writestr("activities/501.gpx", gpx(a))
        z.writestr("activities/502.tcx.gz", gzip.compress(tcx(b).encode()))
        z.writestr("activities/503.fit.gz", gzip.compress(fit_file(c)), compress_type=zipfile.ZIP_STORED)
        z.writestr("activities/505.gpx", "not xml")

def old_database(path):     # the data file of the run-it-yourself version
    db = sqlite3.connect(path)
    db.executescript("""CREATE TABLE activities(id TEXT PRIMARY KEY, source TEXT, name TEXT, type TEXT,
      start TEXT, distance REAL, points TEXT, hits TEXT);
    CREATE TABLE areas(id INTEGER PRIMARY KEY, name TEXT, kind TEXT, geojson TEXT, osm_type TEXT,
      osm_id INTEGER, total REAL, full INTEGER);
    CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT);""")
    for i, (n, start, pts) in enumerate(mock.RUNS.values()):
        db.execute("INSERT INTO activities VALUES(?,?,?,?,?,?,?,?)",
                   (str(900 + i), "strava", n, "Run", start, 100.0, json.dumps(pts), "[]"))
    db.execute("INSERT INTO areas VALUES(1,'Old area','neighborhood',?,'relation',5,1.0,1)", (json.dumps(mock.BOUNDARY),))
    db.execute("INSERT INTO kv VALUES('walks','false')")
    db.commit()
    db.close()

try:
    time.sleep(1.5)
    zpath, dbpath, one = (os.path.join(TMP, n) for n in ("export.zip", "runmap.db", "one.gpx"))
    export_zip(zpath)
    old_database(dbpath)
    open(one, "w").write(gpx(mock.route([(3, 3), (3, 9)]), "2024-01-01T10:00:00Z"))
    PHOTO = png()
    with sync_playwright() as p:
        browser = p.chromium.launch()
        errors = []

        def fresh_page(context=None, **options):
            context = context or browser.new_context(accept_downloads=True, **options)
            context.add_init_script(SETUP)
            context.route("https://tile.openstreetmap.org/**", lambda r: r.abort())
            page = context.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(BASE)
            page.wait_for_function("window.runmap && runmap.engine")
            return context, page

        def idle(page):
            page.wait_for_timeout(300)
            page.wait_for_function("window.runmap && !runmap.engine.status.busy", timeout=60000)
            s = page.evaluate("runmap.engine.state()")
            assert not s["status"]["error"], s["status"]["error"]
            return s

        context, page = fresh_page(viewport={"width": 1280, "height": 800}, device_scale_factor=2)
        page.on("dialog", lambda d: d.accept())
        assert page.text_content("#domain") == "localhost"
        page.wait_for_timeout(700)
        assert page.is_visible("#client-id") and not page.is_visible("#blocked")
        page.fill("#client-id", "12345")
        page.fill("#client-secret", "s" * 40)
        page.click("text=Connect with Strava")          # full sign-in round trip
        page.wait_for_url(BASE)
        page.wait_for_function("window.runmap && runmap.engine && runmap.engine.get('last_sync')", timeout=60000)
        s = idle(page)
        assert s["connected"] and s["athlete"] == "Test Runner"
        r = s["runs"]
        loop = 2 * (6 * 0.0028 * 111195 * 0.7077 + 5 * 0.002 * 111195)
        print("synced", [(x["name"][:14], round(x["new"])) for x in r])
        assert len(r) == 3 and abs(r[0]["new"] - loop) < 0.05 * loop and r[1]["new"] < 30 and r[2]["new"] > 1000

        page.fill("#q", "test")
        page.click("#search button")
        page.click("#results button")
        a = idle(page)["areas"][0]
        assert 0 < a["covered"] < a["total"]
        print("area", f"{100 * a['covered'] / a['total']:.1f}%")

        page.set_input_files("#file", zpath)
        s = idle(page)
        names = [x["name"] for x in s["runs"]]
        print("notes", s["status"]["notes"])
        assert len(s["runs"]) == 6 and 'Export "GPX", one' in names and "505.gpx" in s["status"]["notes"][1], names
        assert all(x["new"] > 800 for x in s["runs"][:3]), s["runs"][:3]
        assert s["runs"][2]["start"] == "2025-07-01T22:00:00Z"
        page.set_input_files("#file", one)
        s = idle(page)
        assert len(s["runs"]) == 7 and s["runs"][0]["name"] == "Single file"

        page.reload()                                     # everything is still there
        page.wait_for_selector("#runs tr")
        s = idle(page)
        assert len(s["runs"]) == 7 and s["connected"]
        page.click("#runs tr >> text=Long one")
        page.wait_for_timeout(1200)
        page.screenshot(path=os.path.join(TMP, "street.png"))

        second = context.new_page()                       # a second tab must keep out
        second.goto(BASE)
        second.wait_for_selector("#status.error")
        assert "another tab" in second.text_content("#status")
        second.close()

        page.click("#data summary")                       # folded away once there are runs
        with page.expect_download() as download:
            page.click("#backup")
        backup = os.path.join(TMP, "backup.json")
        download.value.save_as(backup)
        assert "s" * 40 not in open(backup).read()

        page.click("#walks")
        idle(page)
        big = {"type": "Polygon", "coordinates": [[[-97, 43], [-89, 43], [-89, 49], [-97, 49], [-97, 43]]]}
        page.evaluate("g => runmap.engine.addArea('Big State', 'state', g, 'relation', 77)", big)
        st = idle(page)["areas"][1]
        assert st["total"] == 5000000 and st["covered"] > 1000
        page.click("#rescan")
        assert len(idle(page)["runs"]) == 7
        page.click("#disconnect")
        page.wait_for_function("!runmap.engine.get('token')")
        assert len(idle(page)["runs"]) == 4               # synced runs deleted, imports kept

        tiles = []
        def photo(route):
            tiles.append(route.request.url)
            route.fulfill(body=PHOTO, content_type="image/png")
        page.route("https://basemap.nationalmap.gov/**", photo)
        page.select_option("#base", "hybrid")
        page.wait_for_timeout(1500)
        assert any("USGSImageryOnly/MapServer/tile/" in t for t in tiles)
        labels = page.evaluate("runmap.map.labels.map(l => l.name)")
        assert any(n.startswith("East ") for n in labels) and any(n.startswith("North ") for n in labels)
        page.screenshot(path=os.path.join(TMP, "hybrid.png"))

        page.evaluate("""() => {                          // "check a road", on a street in a cemetery
            runmap.map.fit([44.9540, -93.1836, 44.9560, -93.1804]); }""")
        page.wait_for_timeout(600)
        page.click("#why")
        assert "Click the road" in page.text_content("#hint")
        x, y = page.evaluate("""() => { const m = runmap.map, w = m.project(44.955, -93.1818), k = m.scale(),
            r = m.canvas.getBoundingClientRect();
            return [r.left + m.width / 2 + (w[0] - m.center[0]) * k, r.top + m.height / 2 + (w[1] - m.center[1]) * k]; }""")
        page.mouse.click(x, y)
        page.wait_for_selector("#copy", state="visible")
        said = page.text_content("#found")
        assert "cemetery drive" in said and "inside a cemetery" in said, said
        page.screenshot(path=os.path.join(TMP, "check.png"))
        page.click("#close")
        assert not page.is_visible("#check")

        _, restored = fresh_page()                        # another computer: restore the backup
        restored.set_input_files("#file", backup)
        s = idle(restored)
        assert len(s["runs"]) == 7 and not s["connected"] and s["areas"], s["status"]

        _, moved = fresh_page()                           # bring over the old version's data file
        moved.set_input_files("#file", dbpath)
        s = idle(moved)
        print("moved", s["status"]["notes"])
        assert len(s["runs"]) == 3 and s["areas"][0]["name"] == "Old area" and s["areas"][0]["total"] > 1000

        context = browser.new_context()                   # Strava refusing web pages
        context.route(MOCK + "/oauth/token", lambda route: route.abort())
        _, blocked = fresh_page(context)
        blocked.wait_for_selector("#blocked", state="visible")

        _, phone = fresh_page(viewport={"width": 390, "height": 800})
        phone.wait_for_timeout(500)
        assert phone.evaluate("document.documentElement.scrollWidth") <= 390
        assert not errors, errors
        browser.close()
    print("ALL PASSED  (screenshots in %s)" % TMP)
finally:
    for proc in procs:
        proc.kill()
