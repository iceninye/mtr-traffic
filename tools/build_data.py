#!/usr/bin/env python3
"""Builds data/tml-track.json, the only derived data file the app loads.

    python3 tools/build_data.py                 # reads OpenStreetMap (Overpass)
    python3 tools/build_data.py --osm=cache.json  # reuse a saved Overpass answer

Source: OpenStreetMap relation 6102298 (Tuen Ma Line, down direction), ODbL,
see NOTICE.md. The way geometry is stitched into one polyline, simplified, and
each station of data/tml-network.json is projected onto it. Only the distance
along the line from Tuen Mun is kept per station; the app uses it for the
station spacing, the rough "~N km" labels and a first run-time guess. No MTR
internal figure is read or written here.
"""

import json
import math
import os
import sys
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "..", "data")

# ---------------------------------------------------------------- track

OVERPASS = "https://overpass-api.de/api/interpreter"
RELATION = 6102298  # 港鐵屯馬綫, 下行 Down, TUM -> WKS


def fetch_relation(cache):
    if cache and os.path.exists(cache):
        with open(cache, encoding="utf8") as fh:
            return json.load(fh)
    query = f"[out:json][timeout:90];relation({RELATION});out geom;"
    req = urllib.request.Request(
        OVERPASS,
        data=urllib.parse.urlencode({"data": query}).encode(),
        headers={"User-Agent": "mtr-traffic/0.1 (github.com/iceninye/mtr-traffic)"},
    )
    with urllib.request.urlopen(req, timeout=120) as res:
        payload = json.load(res)
    if cache:
        with open(cache, "w", encoding="utf8") as fh:
            json.dump(payload, fh)
    return payload


def metres(a, b):
    lat1, lat2 = math.radians(a[1]), math.radians(b[1])
    dlat, dlng = lat2 - lat1, math.radians(b[0] - a[0])
    h = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlng / 2) ** 2
    return 2 * 6_371_000 * math.asin(min(1, math.sqrt(h)))


def stitch(ways):
    line = []
    for way in ways:
        pts = [(p["lon"], p["lat"]) for p in way]
        if not line:
            line = pts
            continue
        end = line[-1]
        if metres(end, pts[-1]) < metres(end, pts[0]):
            pts.reverse()
        # The first way may itself be backwards relative to the second.
        if len(line) == len(ways[0]) and metres(line[0], pts[0]) < metres(end, pts[0]):
            line.reverse()
            end = line[-1]
        gap = metres(end, pts[0])
        if gap > 50:
            print(f"  warning: {gap:.0f} m gap while stitching", file=sys.stderr)
        line.extend(pts[1:] if gap < 1 else pts)
    return line


def simplify(points, tolerance):
    # Douglas–Peucker in a local metric frame.
    lat0 = math.radians(sum(p[1] for p in points) / len(points))
    xy = [(p[0] * 111_320 * math.cos(lat0), p[1] * 110_540) for p in points]
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        i, j = stack.pop()
        ax, ay = xy[i]
        bx, by = xy[j]
        dx, dy = bx - ax, by - ay
        norm = math.hypot(dx, dy) or 1e-9
        best, at = 0.0, -1
        for k in range(i + 1, j):
            px, py = xy[k]
            d = abs(dy * px - dx * py + bx * ay - by * ax) / norm
            if d > best:
                best, at = d, k
        if best > tolerance:
            keep[at] = True
            stack += [(i, at), (at, j)]
    return [p for p, k in zip(points, keep) if k]


def project(line, cum, point):
    lat0 = math.radians(point[1])
    sx, sy = 111_320 * math.cos(lat0), 110_540
    best = (float("inf"), 0.0, point)
    for k in range(len(line) - 1):
        a, b = line[k], line[k + 1]
        ax, ay = (a[0] - point[0]) * sx, (a[1] - point[1]) * sy
        bx, by = (b[0] - point[0]) * sx, (b[1] - point[1]) * sy
        dx, dy = bx - ax, by - ay
        seg = dx * dx + dy * dy
        f = 0.0 if seg == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / seg))
        cx, cy = ax + f * dx, ay + f * dy
        d = math.hypot(cx, cy)
        if d < best[0]:
            snapped = (a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f)
            best = (d, cum[k] + f * (cum[k + 1] - cum[k]), snapped)
    return best


def build_track(cache):
    payload = fetch_relation(cache)
    rel = payload["elements"][0]
    ways = [m["geometry"] for m in rel["members"] if m["type"] == "way" and m["role"] == "" and m.get("geometry")]
    raw = stitch(ways)
    line = simplify(raw, 6.0)
    cum = [0.0]
    for a, b in zip(line, line[1:]):
        cum.append(cum[-1] + metres(a, b))

    with open(os.path.join(DATA, "tml-network.json"), encoding="utf8") as fh:
        network = json.load(fh)
    order = next(r for r in network["routes"] if r["id"] == "TML-DT")["stations"]
    stations = {}
    last = -1.0
    for code in order:
        s = network["stations"][code]
        off, along, _ = project(line, cum, (s["lng"], s["lat"]))
        if along <= last:
            raise SystemExit(f"{code} projects behind the previous station ({along:.0f} m <= {last:.0f} m)")
        last = along
        stations[code] = {"along": along, "offset": round(off, 1)}
        if off > 150:
            print(f"  warning: {code} is {off:.0f} m off the alignment", file=sys.stderr)

    # Distances are measured from the Tuen Mun platform.
    first = stations[order[0]]["along"]
    for code in stations:
        stations[code]["along"] = round(stations[code]["along"] - first, 1)
    length = stations[order[-1]]["along"]

    out = {
        "line": "TML",
        "source": f"OpenStreetMap relation {RELATION} (down direction), ODbL. Built by tools/build_data.py.",
        "lengthM": length,
        "stations": stations,
    }
    write("tml-track.json", out)
    print(f"track: {len(raw)} raw points · {length / 1000:.2f} km along OSM alignment")
    worst = max(stations.items(), key=lambda kv: kv[1]["offset"])
    print(f"  worst station snap: {worst[0]} {worst[1]['offset']} m")


def write(name, obj):
    with open(os.path.join(DATA, name), "w", encoding="utf8") as fh:
        json.dump(obj, fh, ensure_ascii=False, indent=1)
        fh.write("\n")


if __name__ == "__main__":
    cache = None
    for arg in sys.argv[1:]:
        if arg.startswith("--osm="):
            cache = arg[len("--osm="):]
    build_track(cache)
