#!/usr/bin/env python3
"""Build data/tml-stations-info.json from public sources only.

    python3 tools/build_station_info.py                # download everything, then write
    python3 tools/build_station_info.py --from-cache   # reuse .cache/, no network
    python3 tools/build_station_info.py --check        # build and compare, do not write

Sources (all public, none operator-internal):

  data.gov.hk barrier-free CSVs   facilities and the exit letters MTR names
  OpenStreetMap (Overpass)        exit nodes, their coordinates and names (ODbL)
  Lands Department Map API        surrounding building / site / street labels

The browser cannot read any of these directly (opendata.mtr.com.hk sends no CORS
headers, and the two map APIs are not meant to be polled by a page), so the
snapshot is built here and shipped as one static file.

Two attribution rules are worth reading before changing anything:

* Lands Department. The Map API notice asks for the Lands Department logo on
  the map face plus the copyright notice "Map from Lands Department". This
  project never draws a map: the labels are extracted as text and listed next
  to an exit, so there is no map face to carry a logo. The notice text and the
  ownership acknowledgement required by the CSDI Portal terms are carried in
  NOTICE.md and in the card's source line instead. If a map is ever rendered,
  the logo has to be added at the same time.
* OpenStreetMap. Exit nodes and their coordinates are ODbL data; NOTICE.md
  carries the attribution and the card repeats it.

Rate limits are respected on purpose: one Overpass query at a time with a
pause between them, and 250 ms between map tiles.
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import gzip
import html
import io
import json
import math
import os
import re
import sys
import time
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import mvt  # noqa: E402  (tools/mvt.py, no dependencies)

OUT = os.path.join(ROOT, "data", "tml-stations-info.json")
CACHE = os.path.join(ROOT, ".cache")

FACILITIES_URL = "https://opendata.mtr.com.hk/data/barrier_free_facilities.csv"
CATEGORY_URL = "https://opendata.mtr.com.hk/data/barrier_free_facility_category.csv"
LINES_URL = "https://opendata.mtr.com.hk/data/mtr_lines_and_stations.csv"
DATASET_PAGE = "https://data.gov.hk/tc-data/dataset/b1c7f064-21e1-4229-984d-f59a9bfeedf5"
SERVICES_PAGE = "https://www.mtr.com.hk/ch/customer/services/index.php"

OVERPASS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
]
BBOX = "22.15,113.82,22.57,114.45"
LANDS_TILE = "https://mapapi.hkmapservice.gov.hk/gs/api/v1.0.0/vt/label/hk/{lang}/WGS84/tile/{z}/{y}/{x}.pbf"
LANDS_API_DOC = "https://portal.csdi.gov.hk/csdi-webpage/apidoc/VectorMapLabelAPI"
LANDS_TNC = "https://portal.csdi.gov.hk/csdi-webpage/doc/TNC"
LANDS_NOTICE = "Map from Lands Department"
OSM_NOTICE = "© OpenStreetMap contributors"
OSM_LICENSE_URL = "https://www.openstreetmap.org/copyright"

LINE = "TML"
ZOOM = 15
EXIT_RADIUS_M = 450       # nearest-station attribution
CLAIM_RADIUS_M = 300      # a letter MTR gives this station may pull a node from a neighbour
DEDUPE_M = 40             # same letter this close is one exit
LANDMARK_RADIUS_M = 250
LANDMARK_FALLBACK_M = 400  # used only for an exit that found nothing
LANDMARK_MIN_M = 15        # a label sitting on the exit itself is not a landmark
# Per-exit caps by category: buildings, estates / sites, streets, transport.
LANDMARK_CAPS = {"building": 6, "site": 6, "street": 2, "transport": 1}

# The card opens on the two groups a rider needs to get in and around the
# station; the other two are collapsed but still shipped in full.
CATEGORY_ORDER = ["AJ", "MJ", "HJ", "VJ"]
USER_AGENT = "mtr-traffic-build/0.5 (+https://github.com/iceninye/mtr-traffic)"
ITEM_CODE = re.compile(r"^[A-Z]{2}[A-Za-z]{0,2}\d$")
EXIT_TOKEN = re.compile(r"\b([A-Z]\d{0,2})\b")   # word boundaries, or "Exit" leaks an "E"
EXIT_REF = re.compile(r"^[A-Z]\d{0,2}$")
CODE_LABEL = re.compile(r"^[A-Z0-9]{1,4}$")     # P, VS, F, RCP … facility type codes
CJK = re.compile(r"[\u4e00-\u9fff]")

# Facility code -> the badge the card shows next to an exit.
BADGE = {
    "AJ1": "level",
    "AJ2": "ramp",
    "AJ3": "lift",
    "AJ4": "lift",
    "AJ5": "wheelchair-platform",
    "AJ6": "wheelchair-aid",
    "AJ7": "wheelchair-platform",
    "AJ9": "vertical-platform",
}
PAID_AREA_LIFT = "AJ8"

# Lands Department label layers: what is kept, and what it is called.
LANDMARK_LAYERS = {
    "BuildingLabels_TC": "building",
    "1823_Static_BuildingLabels_TC": "building",
    "SiteNameLabelsAnno_TC": "site",
    "SiteNameLabels_TC": "site",
    "1823_Static_SiteNameLabels_TC": "site",
    "SiteNameLabels_TC_EnglishName": "site",
    "SiteDisplayNameLabels_TC_L16": "site",
    "SiteDisplayNameLabels_TC_L17": "site",
    "GeoCom_Point": "site",
    "StreetCentreLines_Highway_Tunnel_Mainroad_L17/label": "street",
    "StreetCentreLines_Highway_Tunnel_Mainroad": "street",
    "StreetCentreLines_Highway_Tunnel_Mainroad:1/label": "street",
    "StreetCentreLines_Highway_Tunnel_Mainroad:2/label": "street",
    "StreetCentreLines(others)/label": "street",
    "TS_TC_L19/label": "street",
    "TransportPolygonAnnoPoint_TC": "transport",
    "TerminalAnnoPoint_L19": "transport",
    "TerminalAnnoPoint_L20": "transport",
    "BuildingAnnoPoint (Transport Interchange)_TC": "transport",
}
# House numbers, works-in-progress markers, facility codes, block / phase
# labels, lift and ventilation annotations and footpath names are noise here.
LANDMARK_DROP_PREFIX = (
    "BuildingHouseNoPoint", "SiteLabels_WIP", "BSPolygonAnnoPoint", "UsageType",
    "BuildingLabels_Block", "BuildingLabels_Phase", "BuildingAnnoPoint", "PedAnno",
    "RiverLabels", "Hills", "SS_PlaceName",
)


# ----------------------------------------------------------------- fetching

def _get(url: str, data: bytes | None = None, timeout: int = 60) -> bytes:
    request = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.read()


def _last_modified(url: str) -> str | None:
    try:
        request = urllib.request.Request(url, method="HEAD", headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(request, timeout=30) as response:
            stamp = response.headers.get("Last-Modified")
    except Exception:
        return None
    if not stamp:
        return None
    try:
        return dt.datetime.strptime(stamp, "%a, %d %b %Y %H:%M:%S %Z").date().isoformat()
    except ValueError:
        return None


def overpass(query: str, name: str, from_cache: bool) -> tuple[dict, str]:
    path = os.path.join(CACHE, "osm", name)
    if os.path.exists(path) and os.path.getsize(path) > 0:
        with open(path, "rb") as handle:
            body = handle.read()
        stamp = dt.datetime.fromtimestamp(os.path.getmtime(path)).date().isoformat()
        if from_cache:
            return json.loads(body), stamp
    elif from_cache:
        raise SystemExit(f"--from-cache needs {os.path.relpath(path, ROOT)}; run without it once")

    payload = urllib.parse.urlencode({"data": query}).encode()
    last = None
    for attempt in range(3):
        for endpoint in OVERPASS:
            try:
                body = _get(endpoint, data=payload, timeout=180)
                parsed = json.loads(body)
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, "wb") as handle:
                    handle.write(body)
                time.sleep(2)
                return parsed, dt.date.today().isoformat()
            except Exception as error:  # noqa: BLE001 - any failure means "try the next mirror"
                last = error
                time.sleep(3 + attempt)
    raise SystemExit(f"Overpass failed for {name}: {last}")


def tile(lang: str, x: int, y: int, from_cache: bool) -> tuple[bytes | None, str]:
    path = os.path.join(CACHE, "landsd", f"{lang}_{ZOOM}_{x}_{y}.pbf")
    if os.path.exists(path) and os.path.getsize(path) > 0:
        with open(path, "rb") as handle:
            return handle.read(), dt.datetime.fromtimestamp(os.path.getmtime(path)).date().isoformat()
    if from_cache:
        return None, dt.date.today().isoformat()
    url = LANDS_TILE.format(lang=lang, z=ZOOM, y=y, x=x)
    try:
        body = _get(url, timeout=25)
    except Exception:  # noqa: BLE001 - a missing tile is not fatal
        return None, dt.date.today().isoformat()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as handle:
        handle.write(body)
    time.sleep(0.25)
    return body, dt.date.today().isoformat()


# ------------------------------------------------------------------ geometry

def metres(a_lat: float, a_lon: float, b_lat: float, b_lon: float) -> float:
    radius = 6_371_000.0
    p1, p2 = math.radians(a_lat), math.radians(b_lat)
    h = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(b_lon - a_lon) / 2) ** 2
    return 2 * radius * math.asin(min(1, math.sqrt(h)))


def tile_xy(lon: float, lat: float) -> tuple[float, float]:
    x = (lon + 180) / 360 * (2 ** ZOOM)
    s = math.sin(math.radians(lat))
    y = (0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)) * (2 ** ZOOM)
    return x, y


def tile_block(lon: float, lat: float) -> list[tuple[int, int]]:
    fx, fy = tile_xy(lon, lat)
    tx, ty = int(math.floor(fx)), int(math.floor(fy))
    near_edge = min(fx - tx, tx + 1 - fx, fy - ty, ty + 1 - fy) < 0.18
    block = [(tx, ty)]
    if near_edge:
        block += [(tx + 1, ty), (tx, ty + 1), (tx + 1, ty + 1), (tx - 1, ty), (tx, ty - 1)]
    return list(dict.fromkeys(block))


def clean(value: str | None) -> str:
    """Trim, unescape entities and collapse the source's stray spacing."""
    return re.sub(r"\s+", " ", html.unescape(value or "")).strip()


# ------------------------------------------------------------- barrier free

def read_rows(text: str) -> list[dict[str, str]]:
    return list(csv.DictReader(io.StringIO(text)))


def load_csv(from_dir: str | None, name: str, url: str, from_cache: bool = False) -> tuple[str, str | None]:
    """The three barrier-free CSVs, from a directory, from the cache, or live.

    Only a live read reports the server's Last-Modified, which is what the card
    shows as the snapshot date; a cached or local copy keeps the date recorded
    next to it.
    """
    if from_dir:
        with open(os.path.join(from_dir, name), encoding="utf-8-sig") as handle:
            return handle.read(), _stamp_beside(from_dir, name)
    if from_cache:
        cached = os.path.join(CACHE, "csv", name)
        if not os.path.exists(cached):
            raise SystemExit(f"--from-cache needs {os.path.relpath(cached, ROOT)}; run without it once")
        with open(cached, encoding="utf-8-sig") as handle:
            return handle.read(), _stamp_beside(os.path.join(CACHE, "csv"), name)
    stamp = _last_modified(url)
    body = _get(url).decode("utf-8-sig")
    os.makedirs(os.path.join(CACHE, "csv"), exist_ok=True)
    with open(os.path.join(CACHE, "csv", name), "w", encoding="utf-8") as handle:
        handle.write(body)
    with open(os.path.join(CACHE, "csv", name + ".stamp"), "w", encoding="utf-8") as handle:
        handle.write(stamp or dt.date.today().isoformat())
    return body, stamp


def _stamp_beside(directory: str, name: str) -> str | None:
    path = os.path.join(directory, name + ".stamp")
    if os.path.exists(path):
        with open(path, encoding="utf-8") as handle:
            return handle.read().strip() or None
    return None


# ------------------------------------------------------------------- OSM

def exit_ref(tags: dict) -> str:
    for key in ("ref", "name", "name:zh", "name:en"):
        value = clean(tags.get(key))
        if EXIT_REF.match(value):
            return value
    return ""


def exit_names(tags: dict, ref: str) -> tuple[str, str | None]:
    zh = clean(tags.get("name:zh"))
    name = clean(tags.get("name"))
    en = clean(tags.get("name:en"))
    if zh:
        shown = zh
    elif name and CJK.search(name):
        shown = name
    else:
        shown = f"{ref} 出口"
    if not en and name and not CJK.search(name):
        en = name
    return shown, (en or None)


def station_clusters(objects: list[dict]) -> list[dict]:
    """Heavy-rail station anchors, merged when they are the same building."""
    anchors = []
    for element in objects:
        tags = element.get("tags") or {}
        if tags.get("railway") != "station":
            continue
        if (tags.get("station") or "") not in ("subway", "train", ""):
            continue
        if element["type"] == "node":
            point = (element["lat"], element["lon"])
        else:
            centre = element.get("center")
            point = (centre["lat"], centre["lon"]) if centre else (None, None)
        if point[0] is None:
            continue
        anchors.append({"zh": clean(tags.get("name:zh")), "pt": point})
    clusters: list[dict] = []
    for anchor in anchors:
        for cluster in clusters:
            same_name = anchor["zh"] and anchor["zh"] == cluster["zh"]
            if same_name or metres(*anchor["pt"], *cluster["pt"]) <= 120:
                cluster["members"].append(anchor)
                break
        else:
            clusters.append({"zh": anchor["zh"], "pt": anchor["pt"], "members": [anchor]})
    return clusters


def match_stations(stations: dict, clusters: list[dict]) -> dict:
    """Which of the 27 stations each cluster is: by name first, then by distance."""
    mapping: dict[int, str] = {}
    for code, station in stations.items():
        best = min(clusters, key=lambda c: (0 if c["zh"] == station["tc"] else 1,
                                            metres(station["lat"], station["lng"], *c["pt"])))
        if metres(station["lat"], station["lng"], *best["pt"]) <= 700:
            mapping.setdefault(id(best), code)
    return mapping


def attribute_exits(stations: dict, clusters: list[dict], entrances: list[dict],
                    letters: dict, cluster_code: dict) -> dict:
    """Assign every exit node to a station, in four passes (see docs/DATA.md)."""
    def matches(token: str, ref: str) -> bool:
        if token == ref:
            return True
        return token.isalpha() and ref.startswith(token) and ref[len(token):].isdigit()

    subway = [e for e in entrances if (e.get("tags") or {}).get("railway") == "subway_entrance"]
    plain = [e for e in entrances
             if (e.get("tags") or {}).get("entrance")
             and (e.get("tags") or {}).get("railway") != "subway_entrance"
             and exit_ref(e.get("tags") or {})]

    by: dict[str, list[dict]] = {code: [] for code in stations}
    seen: set[int] = set()

    # pass 1a: a subway entrance belongs to the nearest heavy-rail station
    for element in subway:
        point = (element["lat"], element["lon"])
        nearest = min(clusters, key=lambda c: metres(*point, *c["pt"]))
        distance = metres(*point, *nearest["pt"])
        if distance > EXIT_RADIUS_M:
            continue
        code = cluster_code.get(id(nearest))
        if code:
            by[code].append({"node": element, "ref": exit_ref(element.get("tags") or {}),
                             "why": "nearest", "d": distance})
            seen.add(element["id"])

    # pass 1b: a plain entrance only counts when the nearest station is this one
    # and MTR's own data lists that letter (keeps Hung Hom A1, drops the
    # "N1 / N2 / C gate" entrances of the buildings next to Sung Wong Toi)
    for element in plain:
        point = (element["lat"], element["lon"])
        tags = element.get("tags") or {}
        ref = exit_ref(tags)
        nearest = min(clusters, key=lambda c: metres(*point, *c["pt"]))
        distance = metres(*point, *nearest["pt"])
        if distance > EXIT_RADIUS_M:
            continue
        code = cluster_code.get(id(nearest))
        if code and any(matches(token, ref) for token in letters.get(code, ())):
            by[code].append({"node": element, "ref": ref, "why": "nearest+listed", "d": distance})
            seen.add(element["id"])

    # pass 2: a letter MTR gives this station that the nearest-station rule put
    # on a neighbour, but only when this station has no exit with that letter
    for code, station in stations.items():
        have = {x["ref"] for x in by[code] if x["ref"]}
        for token in sorted(letters.get(code, ())):
            if any(matches(token, h) for h in have):
                continue
            candidates = []
            for element in subway:
                if element["id"] in seen:
                    continue
                tags = element.get("tags") or {}
                ref = exit_ref(tags)
                if not ref or not matches(token, ref):
                    continue
                distance = metres(station["lat"], station["lng"], element["lat"], element["lon"])
                if distance <= CLAIM_RADIUS_M:
                    candidates.append((distance, element, ref))
            if not candidates:
                continue
            candidates.sort(key=lambda item: item[0])
            distance, element, ref = candidates[0]
            by[code].append({"node": element, "ref": ref, "why": "mtr-claimed", "d": distance})
            seen.add(element["id"])
            have.add(ref)

    # pass 3: letters MTR lists with no OSM node at all - no coordinates, and
    # none are invented
    for code in stations:
        have = {x["ref"] for x in by[code] if x["ref"]}
        for token in sorted(letters.get(code, ())):
            if not any(matches(token, h) for h in have):
                by[code].append({"node": None, "ref": token, "why": "no-osm-node", "d": None})

    # merge nodes that describe the same exit
    result: dict[str, list[dict]] = {}
    dropped_no_letter = 0
    dropped_same_letter = 0
    for code, items in by.items():
        merged: list[dict] = []
        used: set[int] = set()
        for index, item in enumerate(items):
            if index in used:
                continue
            if item["node"] is None:
                merged.append(item)   # an MTR-only letter has nothing to merge with
                continue
            group = [item]
            for other_index, other in enumerate(items):
                if other_index <= index or other_index in used or other["node"] is None or item["node"] is None:
                    continue
                if item["ref"] and item["ref"] == other["ref"] and metres(
                        item["node"]["lat"], item["node"]["lon"],
                        other["node"]["lat"], other["node"]["lon"]) <= DEDUPE_M:
                    group.append(other)
                    used.add(other_index)
            group.sort(key=lambda g: -(len(g["node"].get("tags") or {}) + (2 if (g["node"].get("tags") or {}).get("wheelchair") else 0)))
            merged.append(group[0])
        # One exit per letter: a node without a letter cannot be shown, and two
        # nodes with the same letter further apart than DEDUPE_M are the same
        # entrance drawn twice, so the better-described one wins.
        by_letter: dict[str, dict] = {}
        for item in merged:
            if not item["ref"]:
                dropped_no_letter += 1
                continue
            current = by_letter.get(item["ref"])
            if current is None:
                by_letter[item["ref"]] = item
                continue
            dropped_same_letter += 1
            if _describes_better(item, current):
                by_letter[item["ref"]] = item
        result[code] = list(by_letter.values())
    result["_dropped"] = {"no_letter": dropped_no_letter, "same_letter": dropped_same_letter}
    return result


def _describes_better(candidate: dict, current: dict) -> bool:
    def score(item: dict) -> tuple:
        tags = item["node"].get("tags") or {}
        return (len(tags) + (2 if tags.get("wheelchair") else 0), -(item["d"] or 0))
    return score(candidate) > score(current)


# ----------------------------------------------------------- Lands Department

def labels_of(body: bytes, x: int, y: int, keep_all: bool = False) -> list[dict]:
    """Usable labels of one tile. The English pass keeps every layer, because
    it is only used to give a Chinese label its English twin; the Chinese pass
    keeps the layers the card actually lists."""
    raw = gzip.decompress(body) if body[:2] == b"\x1f\x8b" else body
    scale = 2 ** ZOOM * 8192
    out: list[dict] = []
    for layer in mvt.decode(raw):
        full = layer["name"] or ""
        base = full.split(":")[0]
        category = LANDMARK_LAYERS.get(full) or LANDMARK_LAYERS.get(base)
        if category is None and not keep_all:
            continue
        for feature in layer["features"]:
            props = mvt.properties(layer, feature)
            text = clean(props.get("_name"))
            if not text or CODE_LABEL.match(text) or len(text) < 2:
                continue
            box = mvt.bbox(layer, feature)
            if not box:
                continue
            lon = (x * 8192 + (box[0] + box[2]) / 2) / scale * 360 - 180
            lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y * 8192 + (box[1] + box[3]) / 2) / scale))))
            out.append({"n": text, "c": category or "other", "lon": round(lon, 6), "lat": round(lat, 6)})
    return out


def landmark_pool(station: dict, from_cache: bool) -> tuple[list[dict], str]:
    """Every usable label around a station, Chinese with an English twin where
    the English tile carries one at the same spot."""
    per_lang: dict[str, list[dict]] = {"tc": [], "en": []}
    stamp = dt.date.today().isoformat()
    for lang in ("tc", "en"):
        records: list[dict] = []
        for x, y in tile_block(station["lng"], station["lat"]):
            body, when = tile(lang, x, y, from_cache)
            stamp = when
            if body:
                records.extend(labels_of(body, x, y, keep_all=(lang == "en")))
        unique: dict[tuple, dict] = {}
        for record in records:
            unique.setdefault((record["n"], round(record["lon"], 5), round(record["lat"], 5)), record)
        per_lang[lang] = list(unique.values())
    english: dict[tuple, dict] = {}
    for record in per_lang["en"]:
        english.setdefault((round(record["lon"], 5), round(record["lat"], 5)), record)
    pool = []
    for record in per_lang["tc"]:
        twin = english.get((round(record["lon"], 5), round(record["lat"], 5)))
        if twin and twin["n"].lower() != record["n"].lower():
            record["en"] = twin["n"]
        pool.append(record)
    return pool, stamp


def pair_landmarks(pool: list[dict], exits: list[dict]) -> dict:
    """Nearest exit wins; each exit keeps its own caps, nearest first."""
    with_coords = [e for e in exits if e.get("lat") is not None]
    assigned: dict[int, list[tuple[int, dict]]] = {}
    for label in pool:
        best = None
        for index, exit_item in enumerate(with_coords):
            distance = metres(label["lat"], label["lon"], exit_item["lat"], exit_item["lng"])
            if distance <= LANDMARK_RADIUS_M and (best is None or distance < best[0]):
                best = (distance, index)
        if best and best[0] >= LANDMARK_MIN_M:
            assigned.setdefault(best[1], []).append((round(best[0]), label))

    def rows_for(index: int, radius: int) -> list[dict]:
        seen_names: set[str] = set()
        counts: dict[str, int] = {}
        rows: list[dict] = []
        for distance, label in sorted(assigned.get(index, []), key=lambda item: item[0]):
            if distance > radius:
                continue
            key = label["n"].lower()
            if key in seen_names or counts.get(label["c"], 0) >= LANDMARK_CAPS[label["c"]]:
                continue
            seen_names.add(key)
            counts[label["c"]] = counts.get(label["c"], 0) + 1
            row = {"n": label["n"], "c": label["c"], "m": distance}
            if label.get("en"):
                row["en"] = label["en"]
            rows.append(row)
        return rows

    out: dict[int, list[dict]] = {}
    for index, exit_item in enumerate(with_coords):
        rows = rows_for(index, LANDMARK_RADIUS_M)
        if not rows:
            # An exit in a dense cluster can lose every label to its neighbours;
            # widen the radius for that exit only.
            rows = rows_for(index, LANDMARK_FALLBACK_M)
        out[exit_item["osmId"]] = rows
    return out


# ------------------------------------------------------------------- build

def build(from_dir: str | None, from_cache: bool) -> tuple[dict, dict]:
    facilities_text, facilities_stamp = load_csv(from_dir, "barrier_free_facilities.csv", FACILITIES_URL, from_cache)
    category_text, category_stamp = load_csv(from_dir, "barrier_free_facility_category.csv", CATEGORY_URL, from_cache)
    lines_text, _ = load_csv(from_dir, "mtr_lines_and_stations.csv", LINES_URL, from_cache)

    network = json.load(open(os.path.join(ROOT, "data", "tml-network.json"), encoding="utf-8"))
    stations = network["stations"]

    category: dict[str, dict] = {}
    for index, row in enumerate(read_rows(category_text)):
        code = clean(row["Item_Code"])
        if not ITEM_CODE.match(code):
            raise SystemExit(f"unexpected Item_Code {code!r}")
        category[code] = {
            "index": index,
            "group": clean(row["Category_Id"]),
            "zh": clean(row["Facility_Zh"]),
            "cat": clean(row["Category_Zh"]),
        }

    station_id: dict[str, str] = {}
    for row in read_rows(lines_text):
        if clean(row["Line Code"]) == LINE:
            station_id[clean(row["Station Code"])] = clean(row["Station ID"])
    if len(station_id) != 27:
        raise SystemExit(f"expected 27 {LINE} stations, found {len(station_id)}")

    by_number = {value: key for key, value in station_id.items()}
    facilities: dict[str, list[dict]] = {code: [] for code in station_id}
    letters: dict[str, set[str]] = {code: set() for code in station_id}
    badges: dict[str, dict[str, set[str]]] = {code: {} for code in station_id}
    paid_lift = {code: False for code in station_id}

    for row in read_rows(facilities_text):
        code = clean(row["Key"])
        meta = category.get(code)
        if meta is None:
            raise SystemExit(f"facility key {code!r} is not in the category table")
        station = by_number.get(clean(row["Station_No"]))
        if station is None or clean(row["Value"]).upper() != "Y":
            continue
        facilities[station].append({
            "k": code,
            "g": meta["group"],
            "zh": meta["zh"],
            "cat": meta["cat"],
            "exitsZh": clean(row["AJTextZh"]) or None,
            "_order": (CATEGORY_ORDER.index(meta["group"]) if meta["group"] in CATEGORY_ORDER else 99, meta["index"]),
        })
        if not code.startswith("AJ"):
            continue
        row_letters: set[str] = set()
        for field in ("AJTextZh", "AJTextEn"):
            row_letters |= set(EXIT_TOKEN.findall(clean(row[field])))
        letters[station] |= row_letters
        if code == PAID_AREA_LIFT:
            paid_lift[station] = True
        elif code in BADGE:
            badges[station][code] = row_letters

    # --- OpenStreetMap exits -------------------------------------------------
    objects, osm_stamp = overpass(
        f'[out:json][timeout:180];(relation["railway"="station"]({BBOX});'
        f'relation["public_transport"="station"]({BBOX});way["railway"="station"]({BBOX});'
        f'node["railway"="station"]({BBOX}););out center tags;',
        "station_objects.json", from_cache)
    entrances, _ = overpass(
        f'[out:json][timeout:180];(node["railway"="subway_entrance"]({BBOX});'
        f'node["entrance"]({BBOX}););out body;',
        "entrances.json", from_cache)
    clusters = station_clusters(objects["elements"])
    cluster_code = match_stations(stations, clusters)
    exits_by_station = attribute_exits(stations, clusters, entrances["elements"], letters, cluster_code)
    dropped = exits_by_station.pop("_dropped", {"no_letter": 0, "same_letter": 0})

    # --- Lands Department landmarks -----------------------------------------
    lands_stamp = dt.date.today().isoformat()
    paired: dict[str, dict] = {}
    for code in station_id:
        pool, stamp = landmark_pool(stations[code], from_cache)
        lands_stamp = stamp
        exit_rows = []
        for item in exits_by_station.get(code, []):
            node = item["node"]
            if node is None:
                exit_rows.append({"ref": item["ref"], "lat": None, "lng": None, "osmId": None, "src": "mtr-bf"})
                continue
            tags = node.get("tags") or {}
            shown, shown_en = exit_names(tags, item["ref"])
            exit_rows.append({
                "ref": item["ref"],
                "name": shown,
                "nameEn": shown_en,
                "lat": round(node["lat"], 6),
                "lng": round(node["lon"], 6),
                "osmId": f"node/{node['id']}",
                "src": "osm",
            })
        paired[code] = {"exits": exit_rows, "landmarks": pair_landmarks(pool, exit_rows)}

    # --- assemble -----------------------------------------------------------
    out_stations = {}
    for code in sorted(station_id, key=lambda c: int(station_id[c])):
        items = sorted(facilities[code], key=lambda item: item["_order"])
        for item in items:
            del item["_order"]
        lower = code.lower()
        station_badges = badges[code]
        exits = []
        for row in paired[code]["exits"]:
            ref = row["ref"]
            accessible: list[str] = []
            for facility_code, row_letters in station_badges.items():
                token_match = any(
                    token == ref or (token.isalpha() and ref.startswith(token) and ref[len(token):].isdigit())
                    for token in row_letters
                )
                if token_match:
                    accessible.append(BADGE[facility_code])
            entry = {
                "id": ref,
                "name": row.get("name") or f"{ref} 出口",
                "nameEn": row.get("nameEn"),
                "lat": row.get("lat"),
                "lng": row.get("lng"),
                "src": row["src"],
                "osmId": row.get("osmId"),
                "accessible": sorted(set(accessible)),
                "landmarks": paired[code]["landmarks"].get(row.get("osmId"), []),
            }
            exits.append(entry)
        exits.sort(key=lambda e: (re.sub(r"\d+", "", e["id"]), int(re.findall(r"\d+", e["id"])[0]) if re.findall(r"\d+", e["id"]) else 0))
        out_stations[code] = {
            "id": int(station_id[code]),
            "links": {
                "layoutZh": f"https://www.mtr.com.hk/archive/ch/services/layouts/{lower}.pdf",
                "layoutEn": f"https://www.mtr.com.hk/archive/en/services/layouts/{lower}.pdf",
                "mapZh": f"https://www.mtr.com.hk/archive/ch/services/maps/{lower}.pdf",
                "mapEn": f"https://www.mtr.com.hk/archive/en/services/maps/{lower}.pdf",
                "services": SERVICES_PAGE,
                "data": DATASET_PAGE,
            },
            "facilities": items,
            "paidAreaLift": paid_lift[code],
            "exits": exits,
        }

    snapshot = facilities_stamp or category_stamp or dt.date.today().isoformat()
    data = {
        "meta": {
            "version": 2,
            "line": LINE,
            "snapshot": snapshot,
            "osmSnapshot": osm_stamp,
            "landsdSnapshot": lands_stamp,
            "builtAt": dt.date.today().isoformat(),
            "sources": {
                "facilities": FACILITIES_URL,
                "category": CATEGORY_URL,
                "stations": LINES_URL,
                "dataset": DATASET_PAGE,
                "osm": OVERPASS[0],
                "landsd": LANDS_TILE,
            },
            "attribution": {
                "landsd": {"notice": LANDS_NOTICE, "api": LANDS_API_DOC, "terms": LANDS_TNC},
                "osm": {"notice": OSM_NOTICE, "license": "ODbL 1.0", "url": OSM_LICENSE_URL},
            },
        },
        "stations": out_stations,
    }
    stats = {
        "stations": len(out_stations),
        "items": sum(len(s["facilities"]) for s in out_stations.values()),
        "exits": sum(len(s["exits"]) for s in out_stations.values()),
        "exits_with_coords": sum(1 for s in out_stations.values() for e in s["exits"] if e["lat"] is not None),
        "landmarks": sum(len(e["landmarks"]) for s in out_stations.values() for e in s["exits"]),
        "badged_exits": sum(1 for s in out_stations.values() for e in s["exits"] if e["accessible"]),
        "snapshot": snapshot,
        "dropped_no_letter": dropped["no_letter"],
        "dropped_same_letter": dropped["same_letter"],
    }
    return data, stats


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--from-dir", help="read the three CSVs from this directory instead of downloading")
    parser.add_argument("--from-cache", action="store_true", help="use .cache/ only, never touch the network")
    parser.add_argument("--snapshot", help="override the barrier-free snapshot date (YYYY-MM-DD)")
    parser.add_argument("--check", action="store_true", help="build and verify, but do not write the file")
    args = parser.parse_args()

    data, stats = build(args.from_dir, args.from_cache)
    if args.snapshot:
        data["meta"]["snapshot"] = args.snapshot
        stats["snapshot"] = args.snapshot

    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    encoded = text.encode("utf-8")
    print(f"stations={stats['stations']} items={stats['items']} exits={stats['exits']} "
          f"(with coordinates {stats['exits_with_coords']}) landmarks={stats['landmarks']} "
          f"badged exits={stats['badged_exits']} dropped(no letter={stats['dropped_no_letter']}, "
          f"same letter={stats['dropped_same_letter']}) snapshot={stats['snapshot']} "
          f"osm={data['meta']['osmSnapshot']} landsd={data['meta']['landsdSnapshot']}")
    print(f"bytes={len(encoded)} gzip={len(gzip.compress(encoded, 9))}")

    if args.check:
        existing = open(OUT, encoding="utf-8").read() if os.path.exists(OUT) else None
        if existing is None:
            print("check: data/tml-stations-info.json is missing")
            return 1
        same = json.loads(existing) == json.loads(text)
        print("check:", "identical to the built output" if same else "DIFFERS from the built output")
        return 0 if same else 1

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text + "\n")
    print(f"wrote {os.path.relpath(OUT, ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
