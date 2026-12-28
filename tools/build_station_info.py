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
import socket
import sys
import time
import unicodedata
import urllib.parse
import urllib.request

# Prefer IPv4 when dual-stack DNS returns unreachable IPv6 addresses, while
# falling back cleanly on IPv6-only hosts.
_ORIG_GETADDRINFO = socket.getaddrinfo


def _prefer_ipv4(host, port, family=0, type=0, proto=0, flags=0):
    if family == 0:
        try:
            v4 = _ORIG_GETADDRINFO(host, port, socket.AF_INET, type, proto, flags)
            if v4:
                return v4
        except OSError:
            pass
    return _ORIG_GETADDRINFO(host, port, family, type, proto, flags)


socket.getaddrinfo = _prefer_ipv4

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import mvt  # noqa: E402  (tools/mvt.py, no dependencies)

OUT = os.path.join(ROOT, "data", "tml-stations-info.json")
CACHE = os.path.join(ROOT, ".cache")

FACILITIES_URL = "https://opendata.mtr.com.hk/data/barrier_free_facilities.csv"
CATEGORY_URL = "https://opendata.mtr.com.hk/data/barrier_free_facility_category.csv"
LINES_URL = "https://opendata.mtr.com.hk/data/mtr_lines_and_stations.csv"
FARES_URL = "https://opendata.mtr.com.hk/data/mtr_lines_fares.csv"
LIGHT_RAIL_URL = "https://opendata.mtr.com.hk/data/light_rail_routes_and_stops.csv"
MTR_BUS_URL = "https://opendata.mtr.com.hk/data/mtr_bus_routes.csv"
MTR_BUS_STOPS_URL = "https://opendata.mtr.com.hk/data/mtr_bus_stops.csv"
DATASET_PAGE = "https://data.gov.hk/tc-data/dataset/b1c7f064-21e1-4229-984d-f59a9bfeedf5"
SERVICES_PAGE = "https://www.mtr.com.hk/ch/customer/services/index.php"

OVERPASS = [
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass-api.de/api/interpreter",
]
OSM_MAP_API = "https://api.openstreetmap.org/api/0.6/map.json?bbox={bbox}"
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
ETS_SUBWAY_RADIUS_M = 520 # shared TST/ETS subway system (J/K/L/M/N/P belong to ETS)
DEDUPE_M = 40             # same letter this close is one exit
LANDMARK_RADIUS_M = 250
LANDMARK_FALLBACK_M = 400  # used only for an exit that found nothing
LANDMARK_MIN_M = 15        # a label sitting on the exit itself is not a landmark
LANDMARK_BACKFILL_MIN = 3  # dense-cluster exits with <3 unique nearest labels backfill up to 5
LANDMARK_BACKFILL_CAP = 5
# Per-exit caps by category: buildings, estates / sites, streets, transport.
LANDMARK_CAPS = {"building": 6, "site": 6, "street": 2, "transport": 1}

# Shared-complex exit-letter boundaries on public MTR signage:
# - ADM (Admiralty): A-F only (keeps CEN Exit L / CCB Tower off ADM)
# - KOW (Kowloon): A-F only (keeps West Kowloon HSR K1/K2/K4/L/M/P off KOW)
# - AUS (Austin): A-F only (G-N belong to adjacent HK West Kowloon HSR Station)
# - ETS (East Tsim Sha Tsui): J, K, L, M, N, P (A-H, R belong to Tsim Sha Tsui)
# - TST (Tsim Sha Tsui): A-H, R
ALLOWED_EXIT_PREFIX = {
    "ADM": set("ABCDEF"),
    "KOW": set("ABCDEF"),
    "AUS": set("ABCDEF"),
    "ETS": set("JKLMNP"),
    "TST": set("ABCDEFGHR"),
}

GENERIC_LANDMARKS = {
    "辦事處", "管理處", "會所", "住客會所", "停車場", "時租停車場",
    "遊樂場", "兒童遊樂場", "苗圃", "公廁", "垃圾站", "變電站",
    "泵房", "抽水站", "涼亭", "花槽", "天橋", "行人天橋", "行人隧道",
}
NOISE_LANDMARK_RE = re.compile(
    r"(?:"
    r"^香港理工大學[A-Z0-9]+柱$"
    r"|^[（(].*[）)]$"
    r"|^BLOCK\s+[A-Z0-9]+$"
    r"|公廁|廁所|Toilet"
    r"|變電站|牽引配電站|配電站|掣站|電站（|電站$|支站$|電力站|Substation"
    r"|泵房|抽水站|污水|渠務|配水庫|食水|鹹水|機房|電話機樓|Pumping|Maintenance"
    r"|垃圾收集站|垃圾站|Refuse"
    r"|休憩處|休憩花園|花槽|花圃|涼亭|避雨亭|遊樂空間|寵物公園"
    r"|辦事處|管理處|會所$|住客會所|停車場$|時租停車場|公眾停車場|單車停泊"
    r")",
    re.IGNORECASE,
)
FULLWIDTH_ASCII = str.maketrans(
    "０１２３４５６７８９"
    "ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰＱＲＳＴＵＶＷＸＹＺ"
    "ａｂｃｄｅｆｇｈｉｊｋｌｍｎｏｐｑｒｓｔｕｖｗｘｙｚ"
    "　＆－／．＋",
    "0123456789"
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    "abcdefghijklmnopqrstuvwxyz"
    " &-/.+",
)

# The card opens on the two groups a rider needs to get in and around the
# station; the other two are collapsed but still shipped in full.
CATEGORY_ORDER = ["AJ", "MJ", "HJ", "VJ"]
USER_AGENT = "mtr-traffic-build/0.6 (+https://github.com/iceninye/mtr-traffic)"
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


def overpass(query: str, name: str, from_cache: bool, allow_fail: bool = False) -> tuple[dict | None, str]:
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
    attempts = 1 if allow_fail else 3
    per_timeout = 25 if allow_fail else 180
    for attempt in range(attempts):
        for endpoint in OVERPASS:
            try:
                body = _get(endpoint, data=payload, timeout=per_timeout)
                parsed = json.loads(body)
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, "wb") as handle:
                    handle.write(body)
                time.sleep(1)
                return parsed, dt.date.today().isoformat()
            except Exception as error:  # noqa: BLE001 - any failure means "try the next mirror"
                last = error
                time.sleep(1 + attempt)
    if allow_fail:
        return None, dt.date.today().isoformat()
    raise SystemExit(f"Overpass failed for {name}: {last}")


def _populate_centers(elements: list[dict], nodes_by_id: dict[int, dict]) -> None:
    ways_by_id = {e["id"]: e for e in elements if e["type"] == "way"}
    for way in ways_by_id.values():
        if "center" in way:
            continue
        pts = [(nodes_by_id[nid]["lat"], nodes_by_id[nid]["lon"])
               for nid in way.get("nodes", ()) if nid in nodes_by_id]
        if pts:
            way["center"] = {
                "lat": sum(p[0] for p in pts) / len(pts),
                "lon": sum(p[1] for p in pts) / len(pts),
            }
    for rel in elements:
        if rel["type"] != "relation" or "center" in rel:
            continue
        pts = []
        for member in rel.get("members", ()):
            if member.get("type") == "node" and member.get("ref") in nodes_by_id:
                n = nodes_by_id[member["ref"]]
                pts.append((n["lat"], n["lon"]))
            elif member.get("type") == "way" and member.get("ref") in ways_by_id:
                c = ways_by_id[member["ref"]].get("center")
                if c:
                    pts.append((c["lat"], c["lon"]))
        if pts:
            rel["center"] = {
                "lat": sum(p[0] for p in pts) / len(pts),
                "lon": sum(p[1] for p in pts) / len(pts),
            }


def load_osm(stations: dict, from_cache: bool) -> tuple[dict, dict, str]:
    """Fetch station objects (with relation members) and entrances via Overpass,
    falling back cleanly to official OSM API v0.6 per-station bboxes when public
    Overpass mirrors time out or return 5xx."""
    obj_query = (
        f'[out:json][timeout:180];(relation["railway"="station"]({BBOX});'
        f'relation["public_transport"~"^(station|stop_area)$"]({BBOX});'
        f'way["railway"="station"]({BBOX});node["railway"="station"]({BBOX}););'
        f'out body center;'
    )
    ent_query = (
        f'[out:json][timeout:180];(node["railway"="subway_entrance"]({BBOX});'
        f'node["railway"="train_station_entrance"]({BBOX});node["entrance"]({BBOX}););out body;'
    )
    if from_cache:
        objects, stamp = overpass(obj_query, "station_objects.json", True)
        entrances, _ = overpass(ent_query, "entrances.json", True)
        return objects, entrances, stamp

    objects, stamp = overpass(obj_query, "station_objects.json", False, allow_fail=True)
    entrances = None
    if objects is not None:
        entrances, _ = overpass(ent_query, "entrances.json", False, allow_fail=True)
    if objects is not None and entrances is not None:
        return objects, entrances, stamp

    # Fallback: official OpenStreetMap API v0.6 per-station bounding boxes (~580 m).
    dlat, dlon = 0.0053, 0.0058
    all_nodes: dict[int, dict] = {}
    seen_objects: dict[tuple[str, int], dict] = {}
    seen_entrances: dict[int, dict] = {}
    raw_by_station: list[list[dict]] = []
    stamp = dt.date.today().isoformat()

    for code, st in stations.items():
        box_path = os.path.join(CACHE, "osm", f"map_{code}.json")
        if os.path.exists(box_path) and os.path.getsize(box_path) > 0:
            with open(box_path, "rb") as handle:
                parsed = json.loads(handle.read())
            stamp = dt.datetime.fromtimestamp(os.path.getmtime(box_path)).date().isoformat()
        else:
            bbox = f"{st['lng'] - dlon:.6f},{st['lat'] - dlat:.6f},{st['lng'] + dlon:.6f},{st['lat'] + dlat:.6f}"
            url = OSM_MAP_API.format(bbox=bbox)
            body = None
            for attempt in range(5):
                req = urllib.request.Request(
                    url,
                    headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
                )
                try:
                    with urllib.request.urlopen(req, timeout=30) as response:
                        body = response.read()
                    break
                except urllib.error.HTTPError as err:
                    if err.code in (429, 502, 503, 504) and attempt < 4:
                        retry_hdr = err.headers.get("Retry-After") if err.headers else None
                        wait_s = int(retry_hdr) if (retry_hdr and retry_hdr.isdigit()) else (6 * (attempt + 1))
                        time.sleep(min(45, max(4, wait_s)))
                        continue
                    raise
            parsed = json.loads(body)
            os.makedirs(os.path.dirname(box_path), exist_ok=True)
            with open(box_path, "wb") as handle:
                handle.write(body)
            stamp = dt.date.today().isoformat()
            time.sleep(1.2)
        elements = parsed.get("elements", [])
        raw_by_station.append(elements)
        for el in elements:
            if el.get("type") == "node":
                all_nodes[el["id"]] = el

    for elements in raw_by_station:
        _populate_centers(elements, all_nodes)
        for el in elements:
            tags = el.get("tags") or {}
            etype = el.get("type")
            if tags.get("railway") == "station" or tags.get("public_transport") in ("station", "stop_area"):
                seen_objects.setdefault((etype, el["id"]), el)
            if etype == "node" and (
                tags.get("railway") in ("subway_entrance", "train_station_entrance")
                or tags.get("entrance")
            ):
                seen_entrances.setdefault(el["id"], el)

    objects = {"elements": list(seen_objects.values())}
    entrances = {"elements": list(seen_entrances.values())}
    os.makedirs(os.path.join(CACHE, "osm"), exist_ok=True)
    with open(os.path.join(CACHE, "osm", "station_objects.json"), "w", encoding="utf-8") as handle:
        json.dump(objects, handle, ensure_ascii=False)
    with open(os.path.join(CACHE, "osm", "entrances.json"), "w", encoding="utf-8") as handle:
        json.dump(entrances, handle, ensure_ascii=False)
    return objects, entrances, stamp


def tile(lang: str, x: int, y: int, from_cache: bool) -> tuple[bytes | None, str]:
    path = os.path.join(CACHE, "landsd", f"{lang}_{ZOOM}_{x}_{y}.pbf")
    if os.path.exists(path) and os.path.getsize(path) > 0:
        with open(path, "rb") as handle:
            return handle.read(), dt.datetime.fromtimestamp(os.path.getmtime(path)).date().isoformat()
    if from_cache:
        return None, dt.date.today().isoformat()
    url = LANDS_TILE.format(lang=lang, z=ZOOM, y=y, x=x)
    body = None
    for attempt in range(3):
        try:
            body = _get(url, timeout=25)
            break
        except Exception:  # noqa: BLE001 - retry transient network timeouts, then treat truly empty water tiles as missing
            if attempt < 2:
                time.sleep(0.6 * (attempt + 1))
    if body is None:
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


def clean_label(value: str | None) -> str:
    """Clean map/OSM labels and convert full-width ASCII (e.g. Ｋ１１) to half-width."""
    return re.sub(r"\s+", " ", html.unescape(value or "").translate(FULLWIDTH_ASCII)).strip()


def landmark_dedupe_key(name: str) -> str:
    norm = unicodedata.normalize("NFKC", name).lower()
    return re.sub(r"[\s()（）\[\]【】·・\-/]+", "", norm)


def is_noise_landmark(name: str, self_station_tc: str) -> bool:
    if name in GENERIC_LANDMARKS or NOISE_LANDMARK_RE.search(name):
        return True
    if self_station_tc and name in (self_station_tc, f"{self_station_tc}站", f"港鐵{self_station_tc}站"):
        return True
    return False


# ------------------------------------------------------------- barrier free

def read_rows(text: str) -> list[dict[str, str]]:
    return list(csv.DictReader(io.StringIO(text)))


def load_csv(from_dir: str | None, name: str, url: str, from_cache: bool = False) -> tuple[str, str | None]:
    """Public CSVs from a directory, from the cache, or live.

    Only a live read reports the server's Last-Modified, which is what the card
    shows as the snapshot date; a cached or local copy keeps the date recorded
    next to it.
    """
    if from_dir and os.path.exists(os.path.join(from_dir, name)):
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


# ---------------------------------------------- fares, Light Rail & MTR Bus

def build_fares(fares_text: str, station_id: dict[str, str], route_order: list[str]) -> dict:
    """Compact upper-triangle fare matrix for all 351 unordered TML station pairs."""
    id_to_code = {sid: code for code, sid in station_id.items()}
    by_pair: dict[tuple[str, str], list[float]] = {}
    fields = [
        "OCT_ADT_FARE",
        "OCT_CON_CHILD_FARE",
        "OCT_STD_FARE",
        "OCT_JOYYOU_SIXTY_FARE",
        "OCT_CON_ELDERLY_FARE",
        "SINGLE_ADT_FARE",
        "SINGLE_CON_CHILD_FARE",
    ]
    for row in read_rows(fares_text):
        src = id_to_code.get(clean(row.get("SRC_STATION_ID")))
        dst = id_to_code.get(clean(row.get("DEST_STATION_ID")))
        if not src or not dst or src == dst:
            continue
        by_pair[(src, dst)] = [round(float(row[f]), 1) for f in fields]

    matrix: list[list[list[float]]] = []
    for i, src in enumerate(route_order):
        row_out: list[list[float]] = []
        for dst in route_order[i + 1:]:
            fwd = by_pair.get((src, dst))
            rev = by_pair.get((dst, src))
            vals = fwd or rev
            if not vals:
                raise SystemExit(f"missing fare pair {src}<->{dst} in mtr_lines_fares.csv")
            row_out.append(vals)
        matrix.append(row_out)
    return {
        "order": route_order,
        "fields": [
            "octAdult",
            "octChild",
            "octStudent",
            "octJoyYou",
            "octElderlyPwd",
            "singleAdult",
            "singleConcession",
        ],
        "matrix": matrix,
    }


def _natural_route_key(route_code: str) -> tuple[int, int, str]:
    m = re.match(r"^([A-Za-z]*)(\d+)(.*)$", route_code)
    if not m:
        return (1, 0, route_code)
    prefix, num, suffix = m.groups()
    return (0 if not prefix else 1, int(num), f"{prefix}:{suffix}")


def build_light_rail(lr_text: str, stations: dict) -> dict[str, list[str]]:
    """Light Rail routes stopping at stops named after each TML station."""
    tc_to_code = {st["tc"]: code for code, st in stations.items()}
    routes_by_code: dict[str, set[str]] = {code: set() for code in stations}
    for row in read_rows(lr_text):
        stop_zh = clean(row.get("Chinese Name"))
        line_code = clean(row.get("Line Code"))
        code = tc_to_code.get(stop_zh)
        if code and line_code:
            routes_by_code[code].add(line_code)
    return {
        code: sorted(routes, key=_natural_route_key)
        for code, routes in routes_by_code.items()
    }


def build_mtr_bus(bus_text: str, stations: dict, bus_stops_text: str | None = None) -> dict[str, list[dict]]:
    """MTR Feeder Bus routes serving each station, verified via official mtr_bus_stops.csv."""
    rows = read_rows(bus_text)
    primary_by_id: dict[str, dict[str, str]] = {}
    ref_to_base: dict[str, str] = {}
    for row in rows:
        rid = clean(row.get("ROUTE_ID"))
        ref = clean(row.get("REFERENCE_ID"))
        if not rid:
            continue
        ref_to_base[rid] = rid
        if ref:
            ref_to_base[ref] = rid
        if rid not in primary_by_id or ref == rid:
            primary_by_id[rid] = {
                "id": rid,
                "zh": clean_label(row.get("ROUTE_NAME_CHI")),
                "en": clean_label(row.get("ROUTE_NAME_ENG")),
            }

    matched_by_code: dict[str, set[str]] = {code: set() for code in stations}
    if bus_stops_text:
        for srow in read_rows(bus_stops_text):
            raw_rid = clean(srow.get("ROUTE_ID"))
            base = ref_to_base.get(raw_rid) or raw_rid.split("-")[0]
            if base not in primary_by_id:
                continue
            sname = clean(srow.get("STATION_NAME_CHI"))
            if not sname:
                continue
            for code, st in stations.items():
                tc = st["tc"]
                if f"{tc}站" in sname or f"港鐵{tc}" in sname:
                    matched_by_code[code].add(base)

    # Also capture routes whose official description explicitly names the station
    # (e.g. LOP K66/K66A "朗屏至..." where stops don't say "朗屏站").
    for row in rows:
        rid = clean(row.get("ROUTE_ID"))
        chi = clean(row.get("ROUTE_NAME_CHI"))
        if not rid or not chi:
            continue
        for code, st in stations.items():
            tc = st["tc"]
            if (code == "LOP" and (chi.startswith("朗屏至") or chi.endswith("至朗屏"))) or (
                not bus_stops_text and f"{tc}站" in chi
            ):
                matched_by_code[code].add(rid)

    return {
        code: [primary_by_id[rid] for rid in sorted(matched_by_code[code], key=_natural_route_key)]
        for code in stations
    }


# ------------------------------------------------------------------- OSM

def exit_ref(tags: dict) -> str:
    for key in ("ref", "name", "name:zh", "name:en"):
        value = clean_label(tags.get(key))
        if EXIT_REF.match(value):
            return value
    return ""


def exit_names(tags: dict, ref: str) -> tuple[str, str | None]:
    zh = clean_label(tags.get("name:zh"))
    name = clean_label(tags.get("name"))
    en = clean_label(tags.get("name:en"))
    if zh:
        shown = zh
    elif name and CJK.search(name):
        shown = name
    else:
        shown = f"{ref} 出口"
    if not en and name and not CJK.search(name):
        en = name
    return shown, (en or None)


def _strip_station_zh(raw: str) -> str:
    if not raw:
        return ""
    head = raw.split()[0].strip()
    if head.endswith("站") and len(head) > 2:
        return head[:-1]
    return head


def cluster_distance(point: tuple[float, float], cluster: dict) -> float:
    return min(metres(*point, *member["pt"]) for member in cluster["members"])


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
        zh = _strip_station_zh(clean_label(tags.get("name:zh") or tags.get("name")))
        anchors.append({"zh": zh, "pt": point})
    clusters: list[dict] = []
    for anchor in anchors:
        for cluster in clusters:
            same_name = (
                anchor["zh"]
                and anchor["zh"] == cluster["zh"]
                and cluster_distance(anchor["pt"], cluster) <= 600
            )
            if same_name or cluster_distance(anchor["pt"], cluster) <= 120:
                cluster["members"].append(anchor)
                break
        else:
            clusters.append({"zh": anchor["zh"], "pt": anchor["pt"], "members": [anchor]})
    return clusters


def match_stations(stations: dict, clusters: list[dict]) -> dict:
    """Which of the 27 stations each cluster is: by name first, then by distance."""
    mapping: dict[int, str] = {}
    for code, station in stations.items():
        pt = (station["lat"], station["lng"])
        for cluster in clusters:
            if cluster["zh"] == station["tc"] and cluster_distance(pt, cluster) <= 700:
                mapping[id(cluster)] = code
        if code not in mapping.values() and clusters:
            best = min(clusters, key=lambda c: cluster_distance(pt, c))
            if cluster_distance(pt, best) <= 700:
                mapping.setdefault(id(best), code)
    return mapping


def relation_membership(objects: list[dict], stations: dict, clusters: list[dict]) -> tuple[dict[int, set[str]], dict[int, set[str]]]:
    """Map entrance node IDs to station codes and foreign rail station names
    via OSM public_transport=stop_area / station relations."""
    station_by_zh = {st["tc"]: code for code, st in stations.items()}
    if "ETS" in stations:
        station_by_zh["尖沙咀東"] = "ETS"
    if "LAK" in stations:
        station_by_zh["茘景"] = "LAK"
    if "LCK" in stations:
        station_by_zh["茘枝角"] = "LCK"

    default_foreign = {
        "香港西九龍", "西九龍", "九龍", "佐敦", "油麻地", "黃埔", "尖沙咀",
        "荔枝角", "長沙灣", "太子", "旺角", "旺角東", "石硤尾", "九龍塘",
    }
    foreign_names = {name for name in default_foreign if name not in station_by_zh}
    for cluster in clusters:
        if cluster["zh"] and cluster["zh"] not in station_by_zh:
            foreign_names.add(cluster["zh"])

    node_station: dict[int, set[str]] = {}
    node_foreign: dict[int, set[str]] = {}
    for element in objects:
        if element.get("type") != "relation":
            continue
        tags = element.get("tags") or {}
        if tags.get("public_transport") not in ("stop_area", "station") and tags.get("railway") != "station":
            continue
        raw = clean_label(tags.get("name:zh") or tags.get("name"))
        if any(suffix in raw for suffix in ("巴士", "小巴", "碼頭", "轉車站", "交匯處", "公共運輸")):
            continue
        zh = _strip_station_zh(raw)
        if not zh:
            continue
        st_code = station_by_zh.get(zh)
        is_foreign = zh in foreign_names
        if not st_code and not is_foreign:
            continue
        for member in element.get("members") or ():
            if member.get("type") != "node":
                continue
            nid = member.get("ref")
            if st_code:
                node_station.setdefault(nid, set()).add(st_code)
            elif is_foreign:
                node_foreign.setdefault(nid, set()).add(zh)
    return node_station, node_foreign


def _allowed_exit_for(code: str, ref: str) -> bool:
    allowed = ALLOWED_EXIT_PREFIX.get(code)
    if allowed is None:
        return True
    return bool(ref) and ref[0] in allowed


def attribute_exits(stations: dict, clusters: list[dict], entrances: list[dict],
                    letters: dict, cluster_code: dict,
                    node_tml: dict[int, set[str]], node_foreign: dict[int, set[str]]) -> dict:
    """Assign every exit node to a station, respecting relation membership and
    shared-complex exit-letter boundaries (see docs/DATA.md & D12)."""
    def matches(token: str, ref: str) -> bool:
        if token == ref:
            return True
        return token.isalpha() and ref.startswith(token) and ref[len(token):].isdigit()

    def blocked_by_foreign(nid: int, code: str) -> bool:
        tml_set = node_tml.get(nid, set())
        if code in tml_set:
            return False
        if tml_set:
            # Explicitly belongs to a different TML station.
            return True
        foreign = node_foreign.get(nid, set())
        if not foreign:
            return False
        # Shared TST/ETS subway network puts J/K/L/M/N/P entrances in 尖沙咀站 as well.
        if code == "ETS" and foreign == {"尖沙咀"}:
            return False
        return True

    subway = [
        e for e in entrances
        if (e.get("tags") or {}).get("railway") in ("subway_entrance", "train_station_entrance")
    ]
    plain = [
        e for e in entrances
        if (e.get("tags") or {}).get("entrance")
        and (e.get("tags") or {}).get("railway") not in ("subway_entrance", "train_station_entrance")
        and exit_ref(e.get("tags") or {})
    ]

    by: dict[str, list[dict]] = {code: [] for code in stations}
    seen: set[int] = set()

    # pass 0: OSM stop_area/station relation explicitly names a TML station
    for element in subway:
        nid = element["id"]
        ref = exit_ref(element.get("tags") or {})
        for code in sorted(node_tml.get(nid, ())):
            if not _allowed_exit_for(code, ref):
                continue
            st = stations[code]
            distance = metres(st["lat"], st["lng"], element["lat"], element["lon"])
            if distance <= ETS_SUBWAY_RADIUS_M:
                by[code].append({"node": element, "ref": ref, "why": "relation", "d": distance})
                seen.add(nid)
                break

    # pass 1a: a subway entrance belongs to the nearest heavy-rail station cluster
    for element in subway:
        nid = element["id"]
        if nid in seen:
            continue
        point = (element["lat"], element["lon"])
        ref = exit_ref(element.get("tags") or {})
        nearest = min(clusters, key=lambda c: cluster_distance(point, c))
        distance = cluster_distance(point, nearest)
        if distance > EXIT_RADIUS_M:
            continue
        code = cluster_code.get(id(nearest))
        if code and not blocked_by_foreign(nid, code) and _allowed_exit_for(code, ref):
            by[code].append({"node": element, "ref": ref, "why": "nearest", "d": distance})
            seen.add(nid)

    # pass 1a-ets: shared TST/ETS subway entrances J/K/L/M/N/P within 520 m of ETS
    if "ETS" in stations:
        ets = stations["ETS"]
        for element in subway:
            nid = element["id"]
            if nid in seen:
                continue
            ref = exit_ref(element.get("tags") or {})
            if not ref or not _allowed_exit_for("ETS", ref) or blocked_by_foreign(nid, "ETS"):
                continue
            distance = metres(ets["lat"], ets["lng"], element["lat"], element["lon"])
            if distance <= ETS_SUBWAY_RADIUS_M:
                by["ETS"].append({"node": element, "ref": ref, "why": "ets-subway", "d": distance})
                seen.add(nid)

    # pass 1b: a plain entrance only counts when the nearest station is this one
    # and MTR's own data lists that letter (keeps Hung Hom A1, drops the
    # "N1 / N2 / C gate" entrances of the buildings next to Sung Wong Toi)
    for element in plain:
        nid = element["id"]
        point = (element["lat"], element["lon"])
        tags = element.get("tags") or {}
        ref = exit_ref(tags)
        nearest = min(clusters, key=lambda c: cluster_distance(point, c))
        distance = cluster_distance(point, nearest)
        if distance > EXIT_RADIUS_M:
            continue
        code = cluster_code.get(id(nearest))
        if (
            code
            and not blocked_by_foreign(nid, code)
            and _allowed_exit_for(code, ref)
            and any(matches(token, ref) for token in letters.get(code, ()))
        ):
            by[code].append({"node": element, "ref": ref, "why": "nearest+listed", "d": distance})
            seen.add(nid)

    # pass 2: a letter MTR gives this station that the nearest-station rule put
    # on a neighbour, but only when this station has no exit with that letter
    for code, station in stations.items():
        have = {x["ref"] for x in by[code] if x["ref"]}
        for token in sorted(letters.get(code, ())):
            if not _allowed_exit_for(code, token) or any(matches(token, h) for h in have):
                continue
            candidates = []
            for element in subway:
                nid = element["id"]
                if nid in seen or blocked_by_foreign(nid, code):
                    continue
                tags = element.get("tags") or {}
                ref = exit_ref(tags)
                if not ref or not _allowed_exit_for(code, ref) or not matches(token, ref):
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
            if _allowed_exit_for(code, token) and not any(matches(token, h) for h in have):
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
        # Concourse split filter: when numbered sub-exits X1, X2... exist for a
        # letter X, any bare single-letter X is an internal bifurcation node
        # (e.g. AUS B alongside B1-B5, HOM B alongside B1-B2), not a street exit.
        split_prefixes = {ref[0] for ref in by_letter if len(ref) > 1 and ref[1:].isdigit()}
        for bare in [ref for ref in by_letter if len(ref) == 1 and ref in split_prefixes]:
            del by_letter[bare]
        result[code] = list(by_letter.values())
    result["_dropped"] = {"no_letter": dropped_no_letter, "same_letter": dropped_same_letter}
    return result


def _describes_better(candidate: dict, current: dict) -> bool:
    def score(item: dict) -> tuple:
        if item["node"] is None:
            return (-1, 0)
        tags = item["node"].get("tags") or {}
        rel_bonus = 3 if item.get("why") == "relation" else 0
        return (rel_bonus + len(tags) + (2 if tags.get("wheelchair") else 0), -(item["d"] or 0))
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
        if any(full.startswith(prefix) for prefix in LANDMARK_DROP_PREFIX):
            continue
        base = full.split(":")[0]
        category = LANDMARK_LAYERS.get(full) or LANDMARK_LAYERS.get(base)
        if category is None and not keep_all:
            continue
        for feature in layer["features"]:
            props = mvt.properties(layer, feature)
            text = clean_label(props.get("_name"))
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
    self_tc = station.get("tc", "")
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
        if is_noise_landmark(record["n"], self_tc):
            continue
        twin = english.get((round(record["lon"], 5), round(record["lat"], 5)))
        if twin and twin["n"].lower() != record["n"].lower():
            record["en"] = twin["n"]
        pool.append(record)
    return pool, stamp


def pair_landmarks(pool: list[dict], exits: list[dict]) -> dict:
    """Nearest exit wins first so exits stay distinct; exits in dense clusters
    that received <3 landmarks backfill nearby labels directly from pool."""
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

    def collect_rows(candidates: list[tuple[int, dict]], radius: int,
                     existing: list[dict] | None = None, total_cap: int | None = None) -> list[dict]:
        rows: list[dict] = list(existing or [])
        seen_names = {landmark_dedupe_key(r["n"]) for r in rows}
        counts: dict[str, int] = {}
        for r in rows:
            counts[r["c"]] = counts.get(r["c"], 0) + 1
        for distance, label in sorted(candidates, key=lambda item: item[0]):
            if distance < LANDMARK_MIN_M or distance > radius:
                continue
            if total_cap is not None and len(rows) >= total_cap:
                break
            key = landmark_dedupe_key(label["n"])
            if not key or key in seen_names or counts.get(label["c"], 0) >= LANDMARK_CAPS[label["c"]]:
                continue
            seen_names.add(key)
            counts[label["c"]] = counts.get(label["c"], 0) + 1
            row = {"n": label["n"], "c": label["c"], "m": distance}
            if label.get("en"):
                row["en"] = label["en"]
            rows.append(row)
        rows.sort(key=lambda r: r["m"])
        return rows

    out: dict[str, list[dict]] = {}
    for index, exit_item in enumerate(with_coords):
        rows = collect_rows(assigned.get(index, []), LANDMARK_RADIUS_M)
        if len(rows) < LANDMARK_BACKFILL_MIN:
            # Dense-cluster exits (e.g. AUS B1/D1/D2, TWW C1-C5, SIH B2/C1/D) can
            # lose nearby labels to an exit 20 m away; backfill directly from pool.
            nearby = [
                (round(metres(label["lat"], label["lon"], exit_item["lat"], exit_item["lng"])), label)
                for label in pool
            ]
            rows = collect_rows(nearby, LANDMARK_RADIUS_M, existing=rows, total_cap=LANDMARK_BACKFILL_CAP)
            if not rows:
                rows = collect_rows(nearby, LANDMARK_FALLBACK_M, existing=rows, total_cap=LANDMARK_BACKFILL_CAP)
        out[exit_item["osmId"]] = rows
    return out


# ------------------------------------------------------------------- build

def build(from_dir: str | None, from_cache: bool) -> tuple[dict, dict]:
    facilities_text, facilities_stamp = load_csv(from_dir, "barrier_free_facilities.csv", FACILITIES_URL, from_cache)
    category_text, category_stamp = load_csv(from_dir, "barrier_free_facility_category.csv", CATEGORY_URL, from_cache)
    lines_text, _ = load_csv(from_dir, "mtr_lines_and_stations.csv", LINES_URL, from_cache)
    fares_text, fares_stamp = load_csv(from_dir, "mtr_lines_fares.csv", FARES_URL, from_cache)
    lr_text, lr_stamp = load_csv(from_dir, "light_rail_routes_and_stops.csv", LIGHT_RAIL_URL, from_cache)
    bus_text, bus_stamp = load_csv(from_dir, "mtr_bus_routes.csv", MTR_BUS_URL, from_cache)
    bus_stops_text, _ = load_csv(from_dir, "mtr_bus_stops.csv", MTR_BUS_STOPS_URL, from_cache)

    network = json.load(open(os.path.join(ROOT, "data", "tml-network.json"), encoding="utf-8"))
    stations = network["stations"]
    down_route = next((r["stations"] for r in network["routes"] if r["id"] == "TML-DT"), list(stations))

    category: dict[str, dict] = {}
    for index, row in enumerate(read_rows(category_text)):
        code = clean(row["Item_Code"])
        if not ITEM_CODE.match(code):
            raise SystemExit(f"unexpected Item_Code {code!r}")
        zh_label = clean(row["Facility_Zh"])
        if code == "AJ1" and zh_label == "同一層":
            zh_label = "無障礙平路（與地面同層）"
        category[code] = {
            "index": index,
            "group": clean(row["Category_Id"]),
            "zh": zh_label,
            "cat": clean(row["Category_Zh"]),
        }

    station_id: dict[str, str] = {}
    for row in read_rows(lines_text):
        if clean(row["Line Code"]) == LINE:
            station_id[clean(row["Station Code"])] = clean(row["Station ID"])
    if len(station_id) != 27:
        raise SystemExit(f"expected 27 {LINE} stations, found {len(station_id)}")

    fares = build_fares(fares_text, station_id, down_route)
    light_rail_by_station = build_light_rail(lr_text, stations)
    mtr_bus_by_station = build_mtr_bus(bus_text, stations, bus_stops_text)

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
    objects, entrances, osm_stamp = load_osm(stations, from_cache)
    clusters = station_clusters(objects["elements"])
    cluster_code = match_stations(stations, clusters)
    node_tml, node_foreign = relation_membership(objects["elements"], stations, clusters)
    exits_by_station = attribute_exits(
        stations, clusters, entrances["elements"], letters, cluster_code, node_tml, node_foreign,
    )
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
            "lightRail": light_rail_by_station.get(code, []),
            "mtrBus": mtr_bus_by_station.get(code, []),
            "exits": exits,
        }

    snapshot = facilities_stamp or category_stamp or dt.date.today().isoformat()
    data = {
        "meta": {
            "version": 2,
            "line": LINE,
            "snapshot": snapshot,
            "faresSnapshot": fares_stamp or dt.date.today().isoformat(),
            "transitSnapshot": lr_stamp or bus_stamp or dt.date.today().isoformat(),
            "osmSnapshot": osm_stamp,
            "landsdSnapshot": lands_stamp,
            "builtAt": dt.date.today().isoformat(),
            "sources": {
                "facilities": FACILITIES_URL,
                "category": CATEGORY_URL,
                "stations": LINES_URL,
                "fares": FARES_URL,
                "lightRail": LIGHT_RAIL_URL,
                "mtrBus": MTR_BUS_URL,
                "dataset": DATASET_PAGE,
                "osm": OVERPASS[0],
                "landsd": LANDS_TILE,
            },
            "attribution": {
                "landsd": {"notice": LANDS_NOTICE, "api": LANDS_API_DOC, "terms": LANDS_TNC},
                "osm": {"notice": OSM_NOTICE, "license": "ODbL 1.0", "url": OSM_LICENSE_URL},
            },
        },
        "fares": fares,
        "stations": out_stations,
    }
    stats = {
        "stations": len(out_stations),
        "items": sum(len(s["facilities"]) for s in out_stations.values()),
        "exits": sum(len(s["exits"]) for s in out_stations.values()),
        "exits_with_coords": sum(1 for s in out_stations.values() for e in s["exits"] if e["lat"] is not None),
        "landmarks": sum(len(e["landmarks"]) for s in out_stations.values() for e in s["exits"]),
        "badged_exits": sum(1 for s in out_stations.values() for e in s["exits"] if e["accessible"]),
        "lr_stations": sum(1 for s in out_stations.values() if s["lightRail"]),
        "bus_stations": sum(1 for s in out_stations.values() if s["mtrBus"]),
        "fare_pairs": sum(len(row) for row in fares["matrix"]),
        "snapshot": snapshot,
        "dropped_no_letter": dropped["no_letter"],
        "dropped_same_letter": dropped["same_letter"],
    }
    return data, stats


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--from-dir", help="read CSVs from this directory instead of downloading")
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
          f"badged exits={stats['badged_exits']} lr_stations={stats['lr_stations']} "
          f"bus_stations={stats['bus_stations']} fare_pairs={stats['fare_pairs']} "
          f"dropped(no letter={stats['dropped_no_letter']}, "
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
