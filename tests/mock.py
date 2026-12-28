"""Stand-in for Strava, Overpass and Nominatim: a synthetic street grid. Port 8999."""
import json, math, re, sys, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LAT0, LON0, DY, DX = 44.90, -93.20, 0.002, 0.0028   # blocks ~220 m
NY, NX = 30, 30

def grid_ways():
    ways = []
    for j in range(NY + 1):
        ways.append((1000 + j, f"East {j} Ave", [(LAT0 + j * DY, LON0 + i * DX) for i in range(NX + 1)]))
    for i in range(NX + 1):
        ways.append((2000 + i, f"North {i} St", [(LAT0 + j * DY, LON0 + i * DX) for j in range(NY + 1)]))
    return ways

def pt(i, j, off=0.00006):          # ~7 m of GPS error
    return (LAT0 + j * DY + off, LON0 + i * DX + off)

def route(corners):
    out = []
    for (i1, j1), (i2, j2) in zip(corners, corners[1:]):
        for k in range(100):
            f = k / 100
            out.append(list(pt(i1 + (i2 - i1) * f, j1 + (j2 - j1) * f)))
    out.append(list(pt(*corners[-1])))
    return out

RUNS = {
    11: ("Morning loop", "2026-09-01T12:00:00Z", route([(8, 8), (14, 8), (14, 13), (8, 13), (8, 8)])),
    12: ("Same loop again", "2026-10-01T12:00:00Z", route([(8, 8), (14, 8), (14, 13), (8, 13), (8, 8)])),
    13: ("<img src=x onerror=alert(1)> Long one", "2026-12-20T12:00:00Z",
         route([(8, 8), (8, 18), (19, 18), (19, 10), (16, 10), (16, 16), (11, 16), (11, 8)])),
}
BOUNDARY = {"type": "Polygon", "coordinates": [[[LON0 + 5 * DX, LAT0 + 5 * DY], [LON0 + 22 * DX, LAT0 + 5 * DY],
            [LON0 + 22 * DX, LAT0 + 21 * DY], [LON0 + 5 * DX, LAT0 + 21 * DY], [LON0 + 5 * DX, LAT0 + 5 * DY]]]}
LOG = []

def seg(i, j, a=0.1, b=0.9, dj=0.5):       # a short way in the middle of block (i, j)
    return [(LAT0 + (j + dj) * DY, LON0 + (i + a) * DX), (LAT0 + (j + dj) * DY, LON0 + (i + b) * DX)]

# name, tags, geometry, should it survive the rules?
EXTRAS = [
    ("alley", {"highway": "service", "service": "alley"}, seg(6, 6), False),
    ("gravel footway", {"highway": "footway", "surface": "gravel"}, seg(7, 6), False),
    ("dirt cycleway", {"highway": "cycleway", "surface": "dirt"}, seg(8, 6), False),
    ("plain footway", {"highway": "footway"}, seg(9, 6), True),
    ("bare path", {"highway": "path"}, seg(10, 6), False),
    ("paved path", {"highway": "path", "surface": "asphalt"}, seg(11, 6), True),
    ("bike path", {"highway": "path", "bicycle": "designated"}, seg(12, 6), True),
    ("gravel bike path", {"highway": "path", "bicycle": "designated", "surface": "fine_gravel"}, seg(13, 6), False),
    ("farm track", {"highway": "track"}, seg(14, 6), False),
    ("paved track", {"highway": "track", "surface": "paved"}, seg(15, 6), True),
    ("gravel street", {"highway": "residential", "surface": "gravel"}, seg(16, 6), True),
    ("private walk", {"highway": "footway", "access": "private"}, seg(17, 6), False),
    ("sidewalk", {"highway": "footway", "footway": "sidewalk"}, seg(18, 6), False),
    ("driveway", {"highway": "service", "service": "driveway"}, seg(19, 6), False),
    ("freeway", {"highway": "motorway"}, seg(20, 6), False),
    ("labelled cart path", {"highway": "service", "golf": "cartpath"}, seg(6, 8), False),
    ("unlabelled cart path", {"highway": "service"}, seg(24, 24), False),
    ("course footway", {"highway": "footway"}, seg(25, 24), False),
    ("cart path in second course", {"highway": "footway"}, seg(1, 24), False),
    ("public trail on course", {"highway": "cycleway", "bicycle": "designated"}, seg(24, 25), True),
    ("street on course", {"highway": "residential"}, seg(25, 25), True),
    ("trail clipping course", {"highway": "footway"}, seg(26, 24, 0.5, 2.5), True),
]

def corner(i, j):
    return {"lat": LAT0 + j * DY, "lon": LON0 + i * DX}

def ring(i1, j1, i2, j2):
    return [corner(i1, j1), corner(i2, j1), corner(i2, j2), corner(i1, j2), corner(i1, j1)]

EXTRAS += [
    ("unlabelled lot lane", {"highway": "service"}, seg(6, 10), False),
    ("lot footway", {"highway": "footway"}, seg(7, 10), False),
    ("trail through lot", {"highway": "cycleway", "bicycle": "designated"}, seg(8, 10), True),
    ("street through lot", {"highway": "residential"}, seg(9, 10), True),
    ("path over garage", {"highway": "footway"}, seg(11, 10), True),
    ("lane in second lot", {"highway": "service"}, seg(15, 10), False),
    ("service road beside lot", {"highway": "service"}, seg(13, 10), True),
]
PARKING = [
    {"type": "way", "id": 9101, "tags": {"amenity": "parking"}, "geometry": ring(6.02, 10.1, 9.98, 10.9)},
    {"type": "way", "id": 9102, "tags": {"amenity": "parking", "parking": "underground"},
     "geometry": ring(11.02, 10.1, 11.98, 10.9)},
    {"type": "relation", "id": 9103, "tags": {"amenity": "parking"}, "members": [
        {"type": "way", "role": "outer", "geometry": ring(15.02, 10.1, 15.98, 10.9)}]},
]

GOLF = [
    ({"type": "way", "id": 9001, "tags": {"leisure": "golf_course"},
      "geometry": [corner(23.8, 23.8), corner(27.2, 23.8), corner(27.2, 26.2), corner(23.8, 26.2), corner(23.8, 23.8)]}),
    ({"type": "relation", "id": 9002, "tags": {"leisure": "golf_course"}, "members": [
        {"type": "way", "role": "outer", "geometry": [corner(0.05, 23.8), corner(3, 23.8), corner(3, 26.2)]},
        {"type": "way", "role": "outer", "geometry": [corner(3, 26.2), corner(0.05, 26.2), corner(0.05, 23.8)]}]}),
]

# nameless ways and ways on grounds: {"name": None} means the way has no name
N = {"name": None}
EXTRAS += [
    ("nameless service road", {"highway": "service", **N}, seg(6, 2), False),
    ("named service road", {"highway": "service"}, seg(7, 2), True),
    ("walkway by buildings", {"highway": "footway", **N}, seg(8, 2), False),
    ("steps to a door", {"highway": "steps", **N}, seg(9, 2), False),
    ("footbridge", {"highway": "footway", "bridge": "yes", **N}, seg(10, 2), True),
    ("underpass", {"highway": "footway", "tunnel": "yes", **N}, seg(11, 2), True),
    ("signed walkway", {"highway": "footway", "foot": "designated", **N}, seg(12, 2), False),
    ("nameless bikeway", {"highway": "cycleway", **N}, seg(13, 2), True),
    ("building drawn as a way", {"highway": "footway", "building": "apartments"}, seg(14, 2), False),
    ("indoor corridor", {"highway": "footway", "indoor": "yes"}, seg(15, 2), False),
    ("campus walk", {"highway": "footway"}, seg(6, 1), False),
    ("campus signed walk", {"highway": "footway", "foot": "designated", **N}, seg(7, 1), False),
    ("campus drive", {"highway": "service"}, seg(8, 1), False),
    ("campus street", {"highway": "residential"}, seg(9, 1), True),
    ("apartment lane", {"highway": "service"}, seg(11, 1), False),
    ("apartment walk", {"highway": "footway", "bicycle": "designated", **N}, seg(12, 1), False),
    ("apartment street", {"highway": "residential"}, seg(13, 1), True),
    ("senior living walk", {"highway": "footway"}, seg(15, 1), False),
    ("trail through grounds", {"highway": "cycleway", "bicycle": "designated"}, seg(16, 1), True),
    ("college bikeway", {"highway": "cycleway", **N}, seg(17, 1), False),
    ("college walk", {"highway": "footway"}, seg(18, 1), False),
    ("park walk", {"highway": "footway", **N}, seg(6, 3), False),
    ("park paved path", {"highway": "path", "surface": "asphalt", **N}, seg(7, 3), False),
    ("park dirt path", {"highway": "path", **N}, seg(8, 3), False),
    ("park service road", {"highway": "service", **N}, seg(9, 3), False),
]

# cemeteries, parks and other grounds
EXTRAS += [
    ("cemetery drive", {"highway": "service"}, seg(6, 27), False),
    ("cemetery path", {"highway": "footway"}, seg(7, 27), False),
    ("cemetery lane", {"highway": "residential"}, seg(8, 27), False),
    ("road through cemetery", {"highway": "tertiary"}, seg(9, 27), True),
    ("park named walk", {"highway": "footway"}, seg(6, 3, dj=0.75), False),
    ("park trail", {"highway": "cycleway"}, seg(7, 3, dj=0.75), True),
    ("park nameless bikeway", {"highway": "cycleway", **N}, seg(8, 3, dj=0.75), False),
    ("park road", {"highway": "service"}, seg(9, 3, dj=0.75), True),
    ("playground path", {"highway": "footway"}, seg(11, 27), False),
    ("churchyard walk", {"highway": "footway"}, seg(13, 27), False),
    ("shopping centre walk", {"highway": "footway"}, seg(15, 27), False),
    ("shopping district street", {"highway": "residential"}, seg(16, 27), True),
]
# tags that must not wipe a real street off the map
EXTRAS += [
    ("avenue marked no walking", {"highway": "tertiary", "foot": "no"}, seg(6, 22), True),
    ("temporarily closed street", {"highway": "residential", "access": "no"}, seg(7, 22), True),
    ("private street", {"highway": "residential", "access": "private"}, seg(8, 22), False),
    ("street being rebuilt", {"highway": "construction", "construction": "residential"}, seg(9, 22), True),
    ("footway being built", {"highway": "construction", "construction": "footway"}, seg(10, 22), False),
    ("city highway", {"highway": "trunk", "maxspeed": "35 mph"}, seg(11, 22), True),
    ("expressway", {"highway": "trunk", "expressway": "yes", "maxspeed": "55 mph"}, seg(12, 22), False),
    ("East 3 Ave", {"highway": "service"}, seg(7, 1, dj=0.75), True),     # a piece of a street, on school land
]

# two roundabouts with four streets each: one 10 m across, one 30 m across
def roundabout(first_id, i, j, radius):
    lat, lon = LAT0 + (j + 0.5) * DY, LON0 + (i + 0.5) * DX
    at = lambda angle, r: (lat + r * math.cos(angle) / 111195,
                           lon + r * math.sin(angle) / (111195 * math.cos(math.radians(lat))))
    ring = [at(math.radians(a), radius) for a in range(0, 361, 30)]
    ring[-1] = ring[0]
    ways = [(first_id, {"highway": "residential", "junction": "roundabout"}, ring)]
    for n, quarter in enumerate((0, 3, 6, 9)):
        ways.append((first_id + 1 + n, {"highway": "residential", "name": f"Circle {first_id} leg {n}"},
                     [ring[quarter], at(math.radians(quarter * 30), radius + 60)]))
    return ways

CIRCLES = roundabout(7000, 20, 27, 5) + roundabout(7100, 22, 27, 15)

def area(i, tags, geometry):
    return {"type": "way", "id": i, "tags": tags, "geometry": geometry}

GROUNDS = [
    area(9201, {"amenity": "school"}, ring(6.02, 1.1, 9.98, 1.9)),
    area(9202, {"landuse": "residential", "residential": "apartments"}, ring(11.02, 1.1, 13.98, 1.9)),
    area(9203, {"amenity": "social_facility", "social_facility": "assisted_living"}, ring(15.02, 1.1, 16.98, 1.9)),
    {"type": "relation", "id": 9204, "tags": {"amenity": "university"}, "members": [
        {"type": "way", "role": "outer", "geometry": ring(17.02, 1.1, 18.98, 1.9)}]},
    area(9205, {"leisure": "park"}, ring(6.02, 3.1, 9.98, 3.9)),
    area(9206, {"landuse": "residential"}, ring(6.02, 6.1, 9.98, 6.9)),     # an ordinary neighbourhood
    area(9207, {"landuse": "cemetery"}, ring(6.02, 27.1, 9.98, 27.9)),
    area(9208, {"leisure": "playground"}, ring(11.02, 27.1, 11.98, 27.9)),
    area(9209, {"amenity": "place_of_worship"}, ring(13.02, 27.1, 13.98, 27.9)),
    area(9210, {"landuse": "retail"}, ring(15.02, 27.1, 16.98, 27.9)),
]

def matches(tags, flt):                     # Overpass tag-filter semantics
    for neg, key, op, val in re.findall(r'\[(!?)"([^"]+)"(?:(!~|!=|~|=)"([^"]*)")?\]', flt):
        if neg: ok = key not in tags
        elif op == "~": ok = key in tags and bool(re.search(val, tags[key]))
        elif op == "!~": ok = key not in tags or not re.search(val, tags[key])
        elif op == "=": ok = tags.get(key) == val
        elif not op: ok = key in tags
        else: ok = tags.get(key) != val
        if not ok: return False
    return True

def distance(point, coords):               # metres from a point to a line
    k = math.cos(math.radians(point[0]))
    xy = [((b - point[1]) * 111195 * k, (a - point[0]) * 111195) for a, b in coords]
    best = 1e9
    for (ax, ay), (bx, by) in zip(xy, xy[1:]):
        vx, vy = bx - ax, by - ay
        t = max(0, min(1, -(ax * vx + ay * vy) / (vx * vx + vy * vy or 1)))
        best = min(best, math.hypot(ax + t * vx, ay + t * vy))
    return best

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def out(self, data, code=200, headers=()):
        body = json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Access-Control-Allow-Origin", "*")
        for k, v in headers: self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.end_headers()
    def do_GET(self):
        u = urllib.parse.urlsplit(self.path); q = dict(urllib.parse.parse_qsl(u.query))
        LOG.append(u.path)
        if u.path == "/oauth/authorize":
            self.send_response(302)
            self.send_header("Location", q["redirect_uri"] + "?" + urllib.parse.urlencode(
                {"state": q["state"], "code": "abc", "scope": q["scope"]}))
            self.end_headers(); return
        if u.path == "/api/v3/athlete/activities":
            assert self.headers["Authorization"] == "Bearer AT2" or self.headers["Authorization"] == "Bearer AT1"
            after = int(q.get("after", 0))
            import datetime as dt
            acts = [{"id": k, "name": n, "sport_type": "Run", "start_date": s, "distance": 111.0 * len(p) / 5}
                    for k, (n, s, p) in RUNS.items()
                    if dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() > after]
            acts.append({"id": 99, "name": "Bike", "sport_type": "Ride", "start_date": "2026-09-02T12:00:00Z", "distance": 5})
            return self.out(acts)
        m = re.match(r"/api/v3/activities/(\d+)/streams", u.path)
        if m:
            return self.out({"latlng": {"data": RUNS[int(m[1])][2]}},
                            headers=[("X-ReadRateLimit-Limit", "100,1000"), ("X-ReadRateLimit-Usage", "3,3")])
        place = {"display_name": "Test Neighborhood, St. Paul", "osm_type": "relation", "osm_id": 5, "addresstype": "suburb", "geojson": BOUNDARY}
        if u.path == "/search": return self.out([place])
        if u.path == "/reverse":
            return self.out({**place, "osm_id": int(q["zoom"])})
        self.out({}, 404)
    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"])).decode()
        form = dict(urllib.parse.parse_qsl(body))
        LOG.append(self.path)
        if self.path == "/oauth/token":
            if "grant_type" not in form:
                return self.out({"message": "Bad Request"}, 400)
            first = form["grant_type"] == "authorization_code"
            import time
            return self.out({"access_token": "AT1" if first else "AT2", "refresh_token": "R1" if first else "R2",
                             "expires_at": int(time.time()) + 21600, "athlete": {"firstname": "Test", "lastname": "Runner"}})
        if self.path == "/oauth/revoke": return self.out({})
        query = form["data"]
        if "make stat" in query:
            if "way.all[" in query and '->.all' not in query:
                return self.out({}, 400)
            return self.out({"elements": [{"type": "stat", "tags": {"length": "5000000"}}]})
        if "admin_level" in query:
            return self.out({"elements": [{"id": 71, "center": {"lat": LAT0 + 10 * DY, "lon": LON0 + 10 * DX}},
                                          {"id": 72, "center": {"lat": 10, "lon": 10}}]})
        boxes = [tuple(map(float, b)) for b in re.findall(r"\((-?[\d.]+),(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)\)", query)]
        def near(coords):
            return any(any(s <= a <= nn and w <= b <= e for a, b in coords) for s, w, nn, e in boxes)
        everything = [(i, {"highway": "residential", "name": n}, c) for i, n, c in grid_ways()]
        everything += [(5000 + k, {key: v for key, v in {"name": n, **t}.items() if v is not None}, c)
                       for k, (n, t, c, _) in enumerate(EXTRAS)]
        everything += CIRCLES
        clauses = [f for f in re.findall(r'way((?:\[[^\]]*\])+)\(', query) if '"highway"' in f]
        around = re.search(r'\(around:(\d+),(-?[\d.]+),(-?[\d.]+)\)', query)
        if around:                              # "what is at this spot?"
            reach, lat, lon = map(float, around.groups())
            near = lambda coords: distance((lat, lon), coords) <= reach
        els = [{"type": "way", "id": i, "tags": t, "geometry": [{"lat": a, "lon": b} for a, b in c]}
               for i, t, c in everything if near(c) and any(matches(t, f) for f in clauses)]
        wanted = [f for f in re.findall(r'(?:way|relation)((?:\[[^\]]*\])+)\(', query)
                  if '"leisure"' in f or '"amenity"' in f or '"landuse"' in f or '"tourism"' in f]
        els += [a for a in GOLF + PARKING + GROUNDS if any(matches(a["tags"], f) for f in wanted)]
        self.out({"elements": els})

if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 8999), H).serve_forever()
