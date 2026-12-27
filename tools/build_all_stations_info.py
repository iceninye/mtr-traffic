#!/usr/bin/env python3
"""Build data/station-colors.json and data/stations-info.json for all 10 MTR
heavy rail lines (98 unique stations, 121 line-station pairs) from verified
public sources only.

    python3 tools/build_all_stations_info.py
    python3 tools/build_all_stations_info.py --from-cache
    python3 tools/build_all_stations_info.py --no-recordings

Authoritative public sources:
  1. Chinese Wikipedia Template:港鐵車站顏色 (CC BY-SA 4.0) -> 98 station colors
  2. data.gov.hk / opendata.mtr.com.hk official CSVs:
       - mtr_lines_and_stations.csv (station numeric IDs)
       - barrier_free_facilities.csv & barrier_free_facility_category.csv
       - mtr_lines_fares.csv (9 heavy rail lines, 7-column fares)
       - airport_express_fares.csv (AEL, 4-column fares)
       - light_rail_routes_and_stops.csv & mtr_bus_routes.csv
  3. OpenStreetMap Overpass API (railway=subway_entrance / train_station_entrance, ODbL 1.0) -> exits
  4. Lands Department Vector Map Label API (CSDI / HK Map Service) -> exit landmarks
  5. Verified official MTR archive PDFs (layouts/ & maps/, HTTP 200 for 98/98)
  6. Optional empirical platform audit from /tmp/mtr-all-recordings (if present)

No internal MTR data is ever included, and any missing secondary field (e.g.
EAL RAC barrier-free facilities or fares, or unserved AEL city pairs) is left
empty/null rather than guessed.
"""

from __future__ import annotations

import argparse
from collections import Counter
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
import urllib.parse
import urllib.request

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
from build_station_info import (  # noqa: E402
    LANDS_API_DOC,
    LANDS_NOTICE,
    LANDS_TILE,
    LANDS_TNC,
    landmark_pool,
    pair_landmarks,
)

DATA_DIR = os.path.join(ROOT, "data")
LINES_INDEX = os.path.join(DATA_DIR, "lines", "index.json")
OUT_COLORS = os.path.join(DATA_DIR, "station-colors.json")
OUT_INFO = os.path.join(DATA_DIR, "stations-info.json")
DEFAULT_RECORDINGS = "/tmp/mtr-all-recordings"
PLATFORM_MIN_SHARE = 0.001  # 0.1% minimum share per (line, station, direction)

USER_AGENT = "mtr-traffic-build/0.9.3 (+https://github.com/iceninye/mtr-traffic)"

WIKI_URL = (
    "https://zh.wikipedia.org/w/api.php?action=query"
    "&titles=Template:%E6%B8%AF%E9%90%B5%E8%BB%8A%E7%AB%99%E9%A1%8F%E8%89%B2"
    "&prop=revisions&rvprop=content&rvslots=main&format=json"
)
WIKI_PAGE = "https://zh.wikipedia.org/wiki/Template:%E6%B8%AF%E9%90%B5%E8%BB%8A%E7%AB%99%E9%A1%8F%E8%89%B2"

LINES_URL = "https://opendata.mtr.com.hk/data/mtr_lines_and_stations.csv"
BF_URL = "https://opendata.mtr.com.hk/data/barrier_free_facilities.csv"
BF_CAT_URL = "https://opendata.mtr.com.hk/data/barrier_free_facility_category.csv"
FARES_URL = "https://opendata.mtr.com.hk/data/mtr_lines_fares.csv"
AEL_FARES_URL = "https://opendata.mtr.com.hk/data/airport_express_fares.csv"
LR_URL = "https://opendata.mtr.com.hk/data/light_rail_routes_and_stops.csv"
BUS_URL = "https://opendata.mtr.com.hk/data/mtr_bus_routes.csv"
DATASET_PAGE = "https://data.gov.hk/tc-data/dataset/b1c7f064-21e1-4229-984d-f59a9bfeedf5"
SERVICES_PAGE = "https://www.mtr.com.hk/ch/customer/services/index.php"

OVERPASS_URLS = [
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass-api.de/api/interpreter",
]
OVERPASS_QUERY = (
    '[out:json][timeout:30];'
    '(node["railway"="subway_entrance"](22.15,113.82,22.57,114.45);'
    'node["railway"="train_station_entrance"](22.15,113.82,22.57,114.45););'
    'out body;'
)
OSM_NOTICE = "© OpenStreetMap contributors"
OSM_LICENSE_URL = "https://www.openstreetmap.org/copyright"

# Compact category codes stored in data/stations-info.json (expanded by app.js).
LANDMARK_CAT_CODE = {
    "building": "b",
    "site": "s",
    "street": "r",
    "transport": "t",
}

# Shared-complex exit-letter boundaries on public MTR signage.
# - ADM: A-F only (keeps CEN Exit L / CCB Tower from misattributing to ADM)
# - KOW: A-F only (keeps West Kowloon HSR K1/K2/K4/L/M/P off Kowloon MTR)
# - AUS: A-F only (G-N belong to West Kowloon HSR)
# - ETS: J, K, L, M, N, P; TST: A-H, R
ALLOWED_EXIT_PREFIX = {
    "ADM": set("ABCDEF"),
    "KOW": set("ABCDEF"),
    "AUS": set("ABCDEF"),
    "ETS": set("JKLMNP"),
    "TST": set("ABCDEFGHR"),
}
EXIT_RADIUS_M = 450
ETS_SUBWAY_RADIUS_M = 520
DEDUPE_M = 40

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

CATEGORY_ORDER = ["AJ", "MJ", "HJ", "VJ"]
ITEM_CODE = re.compile(r"^[A-Z]{2}[A-Za-z]{0,2}\d$")
EXIT_REF = re.compile(r"^[A-Z]\d{0,2}$")
EXIT_TOKEN = re.compile(r"\b([A-Z]\d{0,2})\b")
CJK = re.compile(r"[\u4e00-\u9fff]")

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


def fetch(url: str, data: bytes | None = None, timeout: int = 30) -> tuple[bytes, str | None]:
    req = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        lm = resp.headers.get("Last-Modified")
        return resp.read(), lm


def parse_lm_date(lm: str | None) -> str:
    if not lm:
        return dt.date.today().isoformat()
    try:
        parsed = dt.datetime.strptime(lm, "%a, %d %b %Y %H:%M:%S %Z")
        return parsed.date().isoformat()
    except ValueError:
        return dt.date.today().isoformat()


def clean(value: str | None) -> str:
    return re.sub(r"\s+", " ", html.unescape(value or "")).strip()


def clean_label(value: str | None) -> str:
    return re.sub(r"\s+", " ", html.unescape(value or "").translate(FULLWIDTH_ASCII)).strip()


def metres(a_lat: float, a_lon: float, b_lat: float, b_lon: float) -> float:
    r = 6_371_000.0
    p1, p2 = math.radians(a_lat), math.radians(b_lat)
    h = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(b_lon - a_lon) / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(h)))


def exit_sort_key(eid: str) -> tuple[str, int, str]:
    m = re.match(r"^([A-Z])(\d*)$", eid)
    if not m:
        return (eid, 0, eid)
    letter, num = m.groups()
    return (letter, int(num) if num else 0, eid)


def route_sort_key(code: str) -> tuple[int, int, str]:
    m = re.match(r"^([A-Za-z]*)(\d+)(.*)$", code)
    if not m:
        return (1, 0, code)
    prefix, num, suffix = m.groups()
    return (0 if not prefix else 1, int(num), f"{prefix}:{suffix}")


def load_all_lines() -> tuple[list[dict], dict[str, dict], dict[str, list[str]]]:
    idx = json.load(open(LINES_INDEX, encoding="utf-8"))
    stations: dict[str, dict] = {}
    line_orders: dict[str, list[str]] = {}
    configs: list[dict] = []
    for entry in idx["lines"]:
        cfg = json.load(open(os.path.join(ROOT, entry["file"]), encoding="utf-8"))
        configs.append(cfg)
        code_order: list[str] = []
        seen: set[str] = set()
        for r in cfg["routes"]:
            for s in r["stations"]:
                if s not in seen:
                    seen.add(s)
                    code_order.append(s)
        for s in cfg["stations"]:
            if s not in seen:
                seen.add(s)
                code_order.append(s)
            if s not in stations:
                stations[s] = dict(cfg["stations"][s])
        line_orders[cfg["line"]] = sorted(code_order)
        # Keep deterministic visual-friendly order based on primary route + branches
        ordered: list[str] = []
        for s in cfg["routes"][0]["stations"]:
            if s not in ordered:
                ordered.append(s)
        for s in code_order:
            if s not in ordered:
                ordered.append(s)
        line_orders[cfg["line"]] = ordered
    return configs, stations, line_orders


def parse_wiki_colors(all_codes: list[str]) -> dict[str, dict[str, str]]:
    raw, _ = fetch(WIKI_URL, timeout=20)
    data = json.loads(raw.decode("utf-8"))
    page = next(iter(data["query"]["pages"].values()))
    wikitext = page["revisions"][0]["slots"]["main"]["*"]
    found: dict[str, dict[str, str]] = {}
    for line in wikitext.splitlines():
        if not line.strip().startswith("|") or "=" not in line:
            continue
        lhs, rhs = line.split("=", 1)
        codes = re.findall(r"\|\s*([A-Z]{3})\b", lhs)
        bg_m = re.search(r"#default\s*=\s*(?:<nowiki>#</nowiki>|#)([0-9A-Fa-f]{6})", rhs) or re.search(
            r"(?:<nowiki>#</nowiki>|#)([0-9A-Fa-f]{6})", rhs
        )
        fg_m = re.search(r"text\s*=\s*(?:<nowiki>#</nowiki>|#)([0-9A-Fa-f]{6})", rhs)
        if codes and bg_m:
            bg = "#" + bg_m.group(1).lower()
            fg = "#" + (fg_m.group(1).lower() if fg_m else "ffffff")
            for c in codes:
                found.setdefault(c, {"bg": bg, "fg": fg})
    missing = [c for c in all_codes if c not in found]
    if missing:
        raise SystemExit(f"Missing Wikipedia station colors for: {missing}")

    # Assert exact match with existing 27 TML colours in assets/station-colors.js
    sc_txt = open(os.path.join(ROOT, "assets", "station-colors.js"), encoding="utf-8").read()
    tml_block = re.search(r"export const STATION_COLORS = \{([\s\S]*?)\}", sc_txt)
    if tml_block:
        existing = {
            m[0]: {"bg": m[1].lower(), "fg": m[2].lower()}
            for m in re.findall(r"([A-Z]{3}):\s*\{\s*bg:\s*\"(#[0-9a-fA-F]{6})\",\s*fg:\s*\"(#[0-9a-fA-F]{6})\"\s*\}", tml_block.group(1))
        }
        diffs = {c: (existing[c], found.get(c)) for c in existing if existing[c] != found.get(c)}
        if diffs:
            raise SystemExit(f"TML color mismatch vs existing STATION_COLORS: {diffs}")
    return {c: found[c] for c in sorted(all_codes)}


def read_csv_url(url: str) -> tuple[list[dict[str, str]], str]:
    body, lm = fetch(url, timeout=30)
    rows = list(csv.DictReader(io.StringIO(body.decode("utf-8-sig"))))
    return rows, parse_lm_date(lm)


def build_fares_matrix(
    rows: list[dict[str, str]],
    id_to_code: dict[str, str],
    order: list[str],
    fields_in: list[str],
    fields_out: list[str],
    src_key: str,
    dst_key: str,
) -> dict:
    by_pair: dict[tuple[str, str], list[float]] = {}
    for row in rows:
        src = id_to_code.get(clean(row.get(src_key)))
        dst = id_to_code.get(clean(row.get(dst_key)))
        if not src or not dst or src == dst:
            continue
        vals: list[float] = []
        ok = True
        for f in fields_in:
            raw = clean(row.get(f))
            try:
                v = round(float(raw), 1)
                if not (v > 0):
                    ok = False
                    break
                vals.append(int(v) if v.is_integer() else v)
            except ValueError:
                ok = False
                break
        if ok:
            by_pair[(src, dst)] = vals

    matrix = []
    for i, src in enumerate(order):
        row_out = []
        for dst in order[i + 1 :]:
            vals = by_pair.get((src, dst)) or by_pair.get((dst, src))
            row_out.append(vals if vals else None)
        matrix.append(row_out)
    return {"order": order, "fields": fields_out, "matrix": matrix}


def fetch_osm_exits() -> tuple[list[dict], str]:
    data = urllib.parse.urlencode({"data": OVERPASS_QUERY}).encode("utf-8")
    last_err = None
    for url in OVERPASS_URLS:
        try:
            raw, _ = fetch(url, data=data, timeout=35)
            parsed = json.loads(raw.decode("utf-8"))
            els = parsed.get("elements", [])
            if els:
                return els, dt.date.today().isoformat()
        except Exception as exc:  # noqa: BLE001
            last_err = exc
    raise SystemExit(f"Overpass fetch failed across all endpoints: {last_err}")


def audit_recordings(root: str) -> dict[str, dict[str, dict[str, list[str]]]]:
    out: dict[str, dict[str, dict[str, list[str]]]] = {}
    if not os.path.isdir(root):
        return out
    rounds_total = 0
    boundary_rows: list[tuple[str, str, str, str, int, int, float, bool]] = []
    for sub in sorted(os.listdir(root)):
        ldir = os.path.join(root, sub)
        if not os.path.isdir(ldir):
            continue
        line = sub.upper()
        files = sorted(f for f in os.listdir(ldir) if f.endswith(".jsonl.gz"))
        if not files:
            continue
        counts: dict[str, dict[str, Counter[str]]] = {}
        for fn in files:
            fpath = os.path.join(ldir, fn)
            with gzip.open(fpath, "rt", encoding="utf-8") as handle:
                for line_txt in handle:
                    try:
                        rec = json.loads(line_txt)
                    except json.JSONDecodeError:
                        continue
                    rounds_total += 1
                    for sta, b in (rec.get("boards") or {}).items():
                        if not isinstance(b, dict):
                            continue
                        st_entry = counts.setdefault(sta, {"UP": Counter(), "DOWN": Counter()})
                        for d in ("UP", "DOWN"):
                            for tr in b.get(d) or []:
                                plat = clean(str(tr.get("plat") or ""))
                                if plat and re.match(r"^\d+(?:/\d+)?$", plat):
                                    st_entry[d][plat] += 1
        line_out: dict[str, dict[str, list[str]]] = {}
        for sta, vals in sorted(counts.items()):
            dir_out: dict[str, list[str]] = {"UP": [], "DOWN": []}
            for d in ("UP", "DOWN"):
                ctr = vals[d]
                total = sum(ctr.values())
                if total <= 0:
                    continue
                kept: list[str] = []
                for plat, cnt in sorted(ctr.items()):
                    share = cnt / total
                    keep = share >= PLATFORM_MIN_SHARE
                    if keep:
                        kept.append(plat)
                    if share <= 0.02:
                        boundary_rows.append((line, sta, d, plat, cnt, total, share, keep))
                dir_out[d] = sorted(kept)
            line_out[sta] = dir_out
        out[line] = line_out

    print(
        f"Full-scanned {rounds_total:,} rounds across {len(out)} lines "
        f"(min directional share >= {PLATFORM_MIN_SHARE * 100:.2f}%)"
    )
    print("Boundary / filtered platforms (share <= 2.00%):")
    for line, sta, d, plat, cnt, total, share, keep in sorted(
        boundary_rows, key=lambda r: (r[6], r[0], r[1], r[2], r[3])
    ):
        pct = share * 100.0
        band = "0.01%-2%" if pct >= 0.01 else "<0.01%"
        status = "KEPT" if keep else "DROPPED (<0.1%)"
        print(f"  {line} {sta} {d:4s} plat={plat:<3s} {cnt:>5d}/{total:<5d} ({pct:6.4f}%) [{band:8s}] {status}")
    return out


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--no-recordings", action="store_true", help="Skip scanning /tmp/mtr-all-recordings")
    parser.add_argument("--from-cache", action="store_true", help="Reuse cached .cache/landsd/ tiles without refetching")
    parser.add_argument("--recordings-dir", default=DEFAULT_RECORDINGS)
    args = parser.parse_args()

    configs, stations, line_orders = load_all_lines()
    all_codes = sorted(stations.keys())
    print(f"Loaded {len(configs)} lines, {len(all_codes)} unique stations")

    # 1. Station colors (all 98)
    colors = parse_wiki_colors(all_codes)
    today = dt.date.today().isoformat()
    colors_doc = {
        "meta": {
            "version": 1,
            "builtAt": today,
            "source": "Chinese Wikipedia Template:港鐵車站顏色",
            "sourceUrl": WIKI_PAGE,
            "license": "CC BY-SA 4.0",
        },
        "stations": colors,
    }
    with open(OUT_COLORS, "w", encoding="utf-8") as fh:
        json.dump(colors_doc, fh, ensure_ascii=False, indent=1)
        fh.write("\n")
    print(f"Wrote {OUT_COLORS} ({len(colors)} stations, {os.path.getsize(OUT_COLORS)} bytes)")

    # 2. Official MTR Open Data CSVs
    lines_rows, lines_date = read_csv_url(LINES_URL)
    bf_rows, bf_date = read_csv_url(BF_URL)
    cat_rows, _ = read_csv_url(BF_CAT_URL)
    fares_rows, fares_date = read_csv_url(FARES_URL)
    ael_fares_rows, ael_fares_date = read_csv_url(AEL_FARES_URL)
    lr_rows, _ = read_csv_url(LR_URL)
    bus_rows, _ = read_csv_url(BUS_URL)
    print(f"CSVs fetched: lines={lines_date} bf={bf_date} fares={fares_date} ael_fares={ael_fares_date}")

    code_to_id: dict[str, int] = {}
    id_to_code: dict[str, str] = {}
    for row in lines_rows:
        code = clean(row.get("Station Code"))
        sid = clean(row.get("Station ID"))
        if code and sid and sid.isdigit():
            code_to_id[code] = int(sid)
            id_to_code[sid] = code

    # Facility category metadata (Item_Code, Category_Id, Category_Zh, Facility_Zh)
    cat_meta: dict[str, dict[str, str]] = {}
    for row in cat_rows:
        k = clean(row.get("Item_Code") or row.get("Key"))
        if not ITEM_CODE.match(k):
            continue
        group = clean(row.get("Category_Id")) or k[:2]
        cat_name = clean(row.get("Category_Zh"))
        desc = clean(row.get("Facility_Zh"))
        cat_meta[k] = {"g": group, "cat": cat_name or group, "zh": desc or k}

    # Per-station facilities (Y only) + exit accessibility badges
    fac_by_code: dict[str, list[list[str | None]]] = {c: [] for c in all_codes}
    paid_lift_by_code: dict[str, bool] = {c: False for c in all_codes}
    bf_exits_by_code: dict[str, dict[str, set[str]]] = {c: {} for c in all_codes}
    used_keys: set[str] = set()

    for row in bf_rows:
        if clean(row.get("Value")).upper() != "Y":
            continue
        sid = clean(row.get("Station_No"))
        code = id_to_code.get(sid)
        if not code or code not in fac_by_code:
            continue
        k = clean(row.get("Key"))
        if not ITEM_CODE.match(k):
            continue
        if k == PAID_AREA_LIFT:
            paid_lift_by_code[code] = True
        exits_zh = clean(row.get("AJTextZh")) or None
        exits_en = clean(row.get("AJTextEn")) or ""
        if exits_zh:
            exits_zh = re.sub(r"\s+", " ", exits_zh.translate(FULLWIDTH_ASCII)).strip()
        used_keys.add(k)
        fac_by_code[code].append([k, exits_zh])
        badge = BADGE.get(k)
        if badge and (exits_zh or exits_en):
            # Pull exit tokens from English text (cleanest word boundaries) or Chinese text
            for tok in EXIT_TOKEN.findall(exits_en.upper() or (exits_zh or "").upper()):
                if EXIT_REF.match(tok):
                    allowed = ALLOWED_EXIT_PREFIX.get(code)
                    if allowed and tok[0] not in allowed:
                        continue
                    bf_exits_by_code[code].setdefault(tok, set()).add(badge)

    # Sort facilities by CATEGORY_ORDER and deduplicate key per station
    for code in all_codes:
        seen_k: set[str] = set()
        deduped = []
        for k, ez in fac_by_code[code]:
            if k in seen_k:
                continue
            seen_k.add(k)
            deduped.append([k, ez])
        deduped.sort(key=lambda item: (CATEGORY_ORDER.index(item[0][:2]) if item[0][:2] in CATEGORY_ORDER else 99, item[0]))
        fac_by_code[code] = deduped

    catalog = {
        k: cat_meta.get(k, {"g": k[:2], "cat": k[:2], "zh": k})
        for k in sorted(used_keys)
    }

    # 3. Fares (10 intra-line matrices)
    fares_out: dict[str, dict] = {}
    hr_fields_in = [
        "OCT_ADT_FARE",
        "OCT_CON_CHILD_FARE",
        "OCT_STD_FARE",
        "OCT_JOYYOU_SIXTY_FARE",
        "OCT_CON_ELDERLY_FARE",
        "SINGLE_ADT_FARE",
        "SINGLE_CON_CHILD_FARE",
    ]
    hr_fields_out = [
        "octAdult",
        "octChild",
        "octStudent",
        "octJoyYou",
        "octElderlyPwd",
        "singleAdult",
        "singleConcession",
    ]
    ael_fields_in = ["OCT_ADT_FARE", "OCT_CHD_FARE", "SINGLE_ADT_FARE", "SINGLE_CHD_FARE"]
    ael_fields_out = ["octAdult", "octChild", "singleAdult", "singleChild"]

    for cfg in configs:
        line = cfg["line"]
        order = line_orders[line]
        if line == "AEL":
            fares_out[line] = build_fares_matrix(
                ael_fares_rows, id_to_code, order, ael_fields_in, ael_fields_out, "ST_FROM_ID", "ST_TO_ID"
            )
        else:
            fares_out[line] = build_fares_matrix(
                fares_rows, id_to_code, order, hr_fields_in, hr_fields_out, "SRC_STATION_ID", "DEST_STATION_ID"
            )

    # 4. Light Rail routes & MTR Feeder Bus routes
    tc_to_codes: dict[str, list[str]] = {}
    for code, st in stations.items():
        tc_to_codes.setdefault(st["tc"], []).append(code)
    lr_by_code: dict[str, set[str]] = {c: set() for c in all_codes}
    for row in lr_rows:
        stop_zh = clean(row.get("Chinese Name"))
        r_code = clean(row.get("Line Code"))
        for code in tc_to_codes.get(stop_zh, []):
            if r_code:
                lr_by_code[code].add(r_code)

    bus_primary: dict[str, dict[str, str]] = {}
    for row in bus_rows:
        rid = clean(row.get("ROUTE_ID"))
        if not rid:
            continue
        if rid not in bus_primary or clean(row.get("REFERENCE_ID")) == rid:
            bus_primary[rid] = {
                "id": rid,
                "zh": clean_label(row.get("ROUTE_NAME_CHI")),
                "en": clean_label(row.get("ROUTE_NAME_ENG")),
            }
    bus_by_code: dict[str, list[dict[str, str]]] = {c: [] for c in all_codes}
    for code, st in stations.items():
        tc = st["tc"]
        matched: set[str] = set()
        for row in bus_rows:
            rid = clean(row.get("ROUTE_ID"))
            chi = clean(row.get("ROUTE_NAME_CHI"))
            if not rid or not chi:
                continue
            if f"{tc}站" in chi or (code == "LOP" and (chi.startswith("朗屏至") or chi.endswith("至朗屏"))):
                matched.add(rid)
        bus_by_code[code] = [bus_primary[rid] for rid in sorted(matched, key=route_sort_key)]

    # 5. OSM Exits (ODbL 1.0)
    osm_nodes, osm_date = fetch_osm_exits()
    raw_exits: dict[str, dict[str, dict]] = {c: {} for c in all_codes}
    for el in osm_nodes:
        if el.get("type") != "node":
            continue
        tags = el.get("tags") or {}
        ref = clean_label(tags.get("ref"))
        if not EXIT_REF.match(ref):
            continue
        lat, lon = el.get("lat"), el.get("lon")
        if not (isinstance(lat, (int, float)) and isinstance(lon, (int, float))):
            continue
        # Find nearest eligible station respecting shared-complex prefix boundaries
        best_code = None
        best_dist = float("inf")
        for code, st in stations.items():
            allowed = ALLOWED_EXIT_PREFIX.get(code)
            if allowed and ref[0] not in allowed:
                continue
            limit = ETS_SUBWAY_RADIUS_M if code == "ETS" else EXIT_RADIUS_M
            d = metres(lat, lon, st["lat"], st["lng"])
            if d <= limit and d < best_dist:
                best_dist = d
                best_code = code
        if not best_code:
            continue
        zh = clean_label(tags.get("name:zh")) or clean_label(tags.get("name:zh-Hant"))
        en = clean_label(tags.get("name:en"))
        name_raw = clean_label(tags.get("name"))
        if not zh and name_raw and CJK.search(name_raw):
            zh = name_raw
        if not en and name_raw and not CJK.search(name_raw):
            en = name_raw
        # Dedupe same exit letter keeping node with better name or closer to station
        prev = raw_exits[best_code].get(ref)
        has_zh = bool(zh)
        if prev is None or (not prev["hasZh"] and has_zh) or (prev["hasZh"] == has_zh and best_dist < prev["dist"]):
            raw_exits[best_code][ref] = {
                "id": ref,
                "name": zh or f"{ref} 出口",
                "nameEn": en or None,
                "hasZh": has_zh,
                "src": "osm",
                "lat": round(lat, 6),
                "lng": round(lon, 6),
                "osmId": f"node/{el['id']}",
                "dist": best_dist,
                "accessible": sorted(bf_exits_by_code[best_code].get(ref, set())),
            }

    # Add MTR barrier-free exit letters missing from OSM
    for code in all_codes:
        for ref, badges in bf_exits_by_code[code].items():
            if ref not in raw_exits[code]:
                raw_exits[code][ref] = {
                    "id": ref,
                    "name": f"{ref} 出口",
                    "nameEn": None,
                    "hasZh": False,
                    "src": "mtr-bf",
                    "lat": None,
                    "lng": None,
                    "osmId": None,
                    "accessible": sorted(badges),
                }
        # Concourse split guard: drop bare X when X1+ exists
        split_letters = {eid[0] for eid in raw_exits[code] if len(eid) > 1 and eid[1:].isdigit()}
        for eid in list(raw_exits[code].keys()):
            if len(eid) == 1 and eid in split_letters:
                del raw_exits[code][eid]

    # 5b. Lands Department Vector Map Label API landmarks (all 98 stations)
    lands_stamp = today
    landmarks_by_code: dict[str, dict[str, list[list]]] = {}
    missing_lm_exits: list[tuple[str, str, str, str]] = []
    stations_with_lm = 0
    exits_with_lm = 0
    total_lm_rows = 0
    for idx, code in enumerate(all_codes, 1):
        pool, stamp = landmark_pool(stations[code], from_cache=args.from_cache)
        if stamp:
            lands_stamp = stamp
        exit_rows = []
        for eid in sorted(raw_exits[code].keys(), key=exit_sort_key):
            ex = raw_exits[code][eid]
            exit_rows.append({
                "ref": ex["id"],
                "lat": ex.get("lat"),
                "lng": ex.get("lng"),
                "osmId": ex.get("osmId"),
                "src": ex["src"],
            })
        paired = pair_landmarks(pool, exit_rows)
        st_compact: dict[str, list[list]] = {}
        st_has_lm = False
        for er in exit_rows:
            oid = er["osmId"]
            rows = paired.get(oid, []) if oid else []
            if rows:
                compact_rows = []
                for r in rows:
                    c_code = LANDMARK_CAT_CODE.get(r["c"], r["c"])
                    tup = [r["n"], c_code, r["m"]]
                    if r.get("en"):
                        tup.append(r["en"])
                    compact_rows.append(tup)
                st_compact[er["ref"]] = compact_rows
                st_has_lm = True
                exits_with_lm += 1
                total_lm_rows += len(compact_rows)
            else:
                reason = "mtr-bf (no coordinates)" if er["src"] != "osm" else "osm (0 LandsD labels within 400m)"
                missing_lm_exits.append((code, er["ref"], er["src"], reason))
        if st_has_lm:
            stations_with_lm += 1
        landmarks_by_code[code] = st_compact
        if idx % 20 == 0 or idx == len(all_codes):
            print(f"  LandsD landmarks: {idx}/{len(all_codes)} stations processed")

    # 6. Empirical platforms from 10-day recordings (if available)
    rec_plats = {} if args.no_recordings else audit_recordings(args.recordings_dir)
    if rec_plats:
        print(f"Audited empirical platforms across {len(rec_plats)} lines")

    # Determine which lines serve each station
    lines_of: dict[str, list[str]] = {c: [] for c in all_codes}
    for cfg in configs:
        for c in line_orders[cfg["line"]]:
            lines_of[c].append(cfg["line"])

    stations_out: dict[str, dict] = {}
    for code in all_codes:
        low = code.lower()
        exits_list = []
        st_lms = landmarks_by_code.get(code, {})
        for eid in sorted(raw_exits[code].keys(), key=exit_sort_key):
            ex = raw_exits[code][eid]
            row_ex: dict = {
                "id": ex["id"],
                "name": ex["name"],
                "src": ex["src"],
            }
            if ex.get("nameEn"):
                row_ex["nameEn"] = ex["nameEn"]
            if ex.get("accessible"):
                row_ex["accessible"] = ex["accessible"]
            lms = st_lms.get(eid)
            if lms:
                row_ex["landmarks"] = lms
            exits_list.append(row_ex)

        plats_for_st: dict[str, dict[str, list[str]]] = {}
        for line in lines_of[code]:
            ep = rec_plats.get(line, {}).get(code)
            if ep and (ep["UP"] or ep["DOWN"]):
                plats_for_st[line] = ep

        rec: dict = {
            "id": code_to_id.get(code),
            "lines": lines_of[code],
            "links": {
                "layoutZh": f"https://www.mtr.com.hk/archive/ch/services/layouts/{low}.pdf",
                "layoutEn": f"https://www.mtr.com.hk/archive/en/services/layouts/{low}.pdf",
                "mapZh": f"https://www.mtr.com.hk/archive/ch/services/maps/{low}.pdf",
                "mapEn": f"https://www.mtr.com.hk/archive/en/services/maps/{low}.pdf",
                "services": SERVICES_PAGE,
                "data": DATASET_PAGE,
            },
            "platforms": plats_for_st,
            "facilities": fac_by_code[code],
            "paidAreaLift": paid_lift_by_code[code],
            "exits": exits_list,
        }
        lr_sorted = sorted(lr_by_code[code], key=route_sort_key)
        if lr_sorted:
            rec["lightRail"] = lr_sorted
        if bus_by_code[code]:
            rec["mtrBus"] = bus_by_code[code]
        stations_out[code] = rec

    info_doc = {
        "meta": {
            "version": 1,
            "builtAt": today,
            "snapshot": bf_date,
            "linesSnapshot": lines_date,
            "faresSnapshot": fares_date,
            "aelFaresSnapshot": ael_fares_date,
            "osmSnapshot": osm_date,
            "landsdSnapshot": lands_stamp,
            "platformsSource": "empirical public getSchedule.php 10-day full audit (2026-12-17..2026-12-26, share >= 0.1%)" if rec_plats else "",
            "attribution": {
                "dataGovHk": {
                    "notice": "data.gov.hk / MTR Open Data",
                    "url": DATASET_PAGE,
                },
                "landsd": {
                    "notice": LANDS_NOTICE,
                    "api": LANDS_API_DOC,
                    "terms": LANDS_TNC,
                },
                "osm": {
                    "notice": OSM_NOTICE,
                    "license": "ODbL 1.0",
                    "url": OSM_LICENSE_URL,
                },
            },
        },
        "catalog": catalog,
        "fares": fares_out,
        "stations": stations_out,
    }
    with open(OUT_INFO, "w", encoding="utf-8") as fh:
        json.dump(info_doc, fh, ensure_ascii=False, separators=(",", ":"))
        fh.write("\n")

    total_exits = sum(len(s["exits"]) for s in stations_out.values())
    total_fac = sum(len(s["facilities"]) for s in stations_out.values())
    total_plats = sum(len(s["platforms"]) for s in stations_out.values())
    print(
        f"Wrote {OUT_INFO} ({os.path.getsize(OUT_INFO)} bytes): "
        f"{len(stations_out)} stations, {len(catalog)} catalog items, "
        f"{total_fac} facility rows, {total_exits} exits, "
        f"{total_plats} line-station platform records, {len(fares_out)} fare matrices"
    )
    print(
        f"LandsD landmark coverage: {stations_with_lm}/{len(stations_out)} stations, "
        f"{exits_with_lm}/{total_exits} exits, {total_lm_rows} landmarks (landsdSnapshot={lands_stamp})"
    )
    print(f"Remaining exits without landmarks ({len(missing_lm_exits)}):")
    for code, ref, src, reason in missing_lm_exits:
        print(f"  {code} {ref:<3s} [{src}] {reason}")


if __name__ == "__main__":
    main()
