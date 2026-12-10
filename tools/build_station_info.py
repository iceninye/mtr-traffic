#!/usr/bin/env python3
"""Build data/tml-stations-info.json from the public MTR open data.

Sources (data.gov.hk dataset b1c7f064-21e1-4229-984d-f59a9bfeedf5, MTR
Corporation Limited; the dataset page links these raw files):

  barrier_free_facilities.csv        station x 36 facility rows, Value Y/N
  barrier_free_facility_category.csv the 36 facility names and categories
  mtr_lines_and_stations.csv         line / station code / station id join

The browser cannot read these directly (opendata.mtr.com.hk sends no CORS
headers), so the snapshot is built here and shipped as a static file. Nothing
in it comes from an operator-internal document; it is the same public table
the MTR open-data portal publishes.

    python3 tools/build_station_info.py                 # download, then write
    python3 tools/build_station_info.py --from-dir DIR  # use local copies
    python3 tools/build_station_info.py --check         # verify, do not write

The station PDFs linked in the output were verified on 2026-12-10: every
archive/{ch,en}/services/{layouts,maps}/{code}.pdf answered 200 with
content-type application/pdf and a %PDF-1 magic. A bare 200 proves nothing on
www.mtr.com.hk (unknown paths answer 200 with a "service suspended" HTML
placeholder), so links are limited to that verified archive plus the one
verified hub page.
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import html
import io
import json
import os
import re
import sys
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "data", "tml-stations-info.json")

FACILITIES_URL = "https://opendata.mtr.com.hk/data/barrier_free_facilities.csv"
CATEGORY_URL = "https://opendata.mtr.com.hk/data/barrier_free_facility_category.csv"
LINES_URL = "https://opendata.mtr.com.hk/data/mtr_lines_and_stations.csv"
DATASET_PAGE = "https://data.gov.hk/tc-data/dataset/b1c7f064-21e1-4229-984d-f59a9bfeedf5"
SERVICES_PAGE = "https://www.mtr.com.hk/ch/customer/services/index.php"

LINE = "TML"
# The card opens on the two groups a rider needs to get in and around the
# station; the other two are collapsed but still shipped in full.
CATEGORY_ORDER = ["AJ", "MJ", "HJ", "VJ"]
USER_AGENT = "mtr-traffic-build/0.4 (+https://github.com/iceninye/mtr-traffic)"
ITEM_CODE = re.compile(r"^[A-Z]{2}[A-Za-z]{0,2}\d$")


def fetch(url: str) -> tuple[str, str | None]:
    """Return (decoded text, Last-Modified date or None)."""
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=30) as response:
        raw = response.read()
        modified = response.headers.get("Last-Modified")
    stamp = None
    if modified:
        try:
            stamp = dt.datetime.strptime(modified, "%a, %d %b %Y %H:%M:%S %Z").date().isoformat()
        except ValueError:
            stamp = None
    return raw.decode("utf-8-sig"), stamp


def load(from_dir: str | None, name: str, url: str) -> tuple[str, str | None]:
    if from_dir:
        path = os.path.join(from_dir, name)
        with open(path, encoding="utf-8-sig") as handle:
            return handle.read(), None
    return fetch(url)


def rows_of(text: str) -> list[dict[str, str]]:
    return list(csv.DictReader(io.StringIO(text)))


def clean(value: str | None) -> str:
    """Trim, unescape entities and collapse the source's stray spacing."""
    text = html.unescape(value or "")
    return re.sub(r"\s+", " ", text).strip()


def exits_of(value: str | None) -> str | None:
    """MTR's own exit wording for this facility, or None when it names none.

    The wording is kept verbatim (the card shows it as published); the exit
    letters inside it are free-form and per station, so nothing is parsed here.
    """
    text = clean(value)
    return text or None


def build(from_dir: str | None) -> tuple[dict, dict]:
    facilities_text, facilities_stamp = load(from_dir, "barrier_free_facilities.csv", FACILITIES_URL)
    category_text, category_stamp = load(from_dir, "barrier_free_facility_category.csv", CATEGORY_URL)
    lines_text, _ = load(from_dir, "mtr_lines_and_stations.csv", LINES_URL)

    category = {}
    for index, row in enumerate(rows_of(category_text)):
        code = clean(row["Item_Code"])
        if not ITEM_CODE.match(code):
            raise SystemExit(f"unexpected Item_Code {code!r}")
        category[code] = {
            "index": index,
            "group": clean(row["Category_Id"]),
            "zh": clean(row["Facility_Zh"]),
            "cat": clean(row["Category_Zh"]),
        }

    station_id = {}
    for row in rows_of(lines_text):
        if clean(row["Line Code"]) == LINE:
            station_id[clean(row["Station Code"])] = clean(row["Station ID"])
    if len(station_id) != 27:
        raise SystemExit(f"expected 27 {LINE} stations, found {len(station_id)}")

    by_station: dict[str, list[dict]] = {code: [] for code in station_id}
    for row in rows_of(facilities_text):
        code = clean(row["Key"])
        meta = category.get(code)
        if meta is None:
            raise SystemExit(f"facility key {code!r} is not in the category table")
        number = clean(row["Station_No"])
        station = next((c for c, i in station_id.items() if i == number), None)
        if station is None:
            continue  # another line's station
        if clean(row["Value"]).upper() != "Y":
            continue
        by_station[station].append({
            "k": code,
            "g": meta["group"],
            "zh": meta["zh"],
            "cat": meta["cat"],
            "exitsZh": exits_of(row["AJTextZh"]),
            "_order": (CATEGORY_ORDER.index(meta["group"]) if meta["group"] in CATEGORY_ORDER else 99, meta["index"]),
        })

    stations = {}
    for code in sorted(station_id, key=lambda c: int(station_id[c])):
        items = sorted(by_station[code], key=lambda item: item["_order"])
        for item in items:
            del item["_order"]
        lower = code.lower()
        stations[code] = {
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
            # Reserved for v0.5.0 (exits with OSM coordinates). See docs/DATA.md.
            "exits": [],
        }

    snapshot = facilities_stamp or category_stamp or dt.date.today().isoformat()
    data = {
        "meta": {
            "version": 1,
            "line": LINE,
            "snapshot": snapshot,
            "builtAt": dt.date.today().isoformat(),
            "sources": {
                "facilities": FACILITIES_URL,
                "category": CATEGORY_URL,
                "stations": LINES_URL,
                "dataset": DATASET_PAGE,
            },
            # Filled in by v0.5.0 (LandsD labels + OSM exits); kept here so the
            # shape does not change again.
            "attribution": {},
        },
        "stations": stations,
    }
    stats = {
        "stations": len(stations),
        "items": sum(len(s["facilities"]) for s in stations.values()),
        "per_station": sorted({len(s["facilities"]) for s in stations.values()}),
        "with_exits": sum(1 for s in stations.values() for i in s["facilities"] if i["exitsZh"]),
        "snapshot": snapshot,
    }
    return data, stats


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--from-dir", help="read the three CSVs from this directory instead of downloading")
    parser.add_argument("--snapshot", help="override the snapshot date (YYYY-MM-DD) when building offline")
    parser.add_argument("--check", action="store_true", help="build and verify, but do not write the file")
    args = parser.parse_args()

    data, stats = build(args.from_dir)
    if args.snapshot:
        data["meta"]["snapshot"] = args.snapshot
        stats["snapshot"] = args.snapshot

    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    encoded = text.encode("utf-8")
    print(f"stations={stats['stations']} items={stats['items']} per_station={stats['per_station']} "
          f"with_exits={stats['with_exits']} snapshot={stats['snapshot']}")
    print(f"bytes={len(encoded)}")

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
