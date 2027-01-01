#!/usr/bin/env python3
"""Integrate MTR official street-map & location-map data into station info JSONs.

Reads the 98-station staging dataset (default: tmp/mtr_maps.app.min.json) and
updates, supplements, and replaces exit, nearby-place, street, level, platform,
amenity, and connected-station fields in:
  - data/stations-info.json      (all 98 unique stations, compact format)
  - data/tml-stations-info.json  (27 Tuen Ma Line stations, object format)

Existing OpenStreetMap exit coordinates (src="osm"), data.gov.hk barrier-free
facilities, official fare matrices, Light Rail / MTR Feeder Bus routes, and
empirical platform numbers are preserved. For the 30 street exits where MTR's
street map has no indexed nearby places, existing Lands Department landmarks
are kept as fallback (lmSrc="landsd").

Usage:
  python3 tools/integrate_mtr_maps.py [--input tmp/mtr_maps.app.min.json]
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import unicodedata

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")

FULLWIDTH_ASCII = str.maketrans(
    "０１２３４５６７８９"
    "ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰＱＲＳＴＵＶＷＸＹＺ"
    "ａｂｃｄｅｆｇｈｉｊｋｌｍｎｏｐｑｒｓｔｕｖｗｘｙｚ"
    "　＆－／．＋（）",
    "0123456789"
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    "abcdefghijklmnopqrstuvwxyz"
    " &-/.+()",
)

BADGE_ORDER = ["lift", "ramp", "wheelchair-platform", "vertical-platform", "wheelchair-aid", "level"]
ACC_MAP = {
    "step_free": "level",
    "ramp": "ramp",
    "lift": "lift",
    "stair_lift": "wheelchair-platform",
}

CAT_SHORT = {
    "shopping_centre": "sc",
    "transport_hub": "t",
    "hospital_clinic": "hc",
    "culture_recreation": "cr",
    "government_public": "gp",
    "hotel": "ho",
    "building": "b",
    "residential": "re",
    "education": "ed",
    "other": "o",
}

CAT_FULL = {
    "sc": "shopping_centre",
    "t": "transport",
    "hc": "hospital_clinic",
    "cr": "culture_recreation",
    "gp": "government_public",
    "ho": "hotel",
    "b": "building",
    "re": "residential",
    "ed": "education",
    "o": "other",
    "s": "site",
    "r": "street",
}

# Lower value surfaces first in collapsed exit previews.
CAT_PRIORITY = {
    "sc": 0,
    "t": 1,
    "hc": 2,
    "cr": 3,
    "gp": 4,
    "ho": 5,
    "b": 6,
    "re": 7,
    "ed": 8,
    "o": 9,
}

UNVERIFIED_RE = re.compile(r"未核實|未確認")
MTR_MAPS_SOURCE_URL = "https://www.mtr.com.hk/ch/customer/services/system_map.html"


def clean_label(value: str | None) -> str:
    if not value:
        return ""
    text = html.unescape(str(value)).translate(FULLWIDTH_ASCII)
    return re.sub(r"\s+", " ", text).strip()


def norm_key(name: str) -> str:
    return re.sub(r"[\s()（）\[\]【】·・\-/]+", "", unicodedata.normalize("NFKC", name).lower())


def exit_sort_key(code: str) -> tuple[str, int, str]:
    m = re.match(r"^([A-Z]+)(\d*)$", code)
    if not m:
        return (code, 0, code)
    return (m.group(1), int(m.group(2)) if m.group(2) else 0, code)


def is_generic_zh(text: str, code: str) -> bool:
    return text in ("", f"出口 {code}", f"{code} 出口")


def is_generic_en(text: str, code: str) -> bool:
    return text.lower() in ("", f"exit {code.lower()}")


def simplify_exit_name(raw_zh: str, raw_en: str, code: str) -> tuple[str, str | None, bool]:
    """Return (zh, en_or_none, is_specific) for an MTR street-map exit label."""
    zh = clean_label(raw_zh)
    en = clean_label(raw_en)
    m_zh = re.match(rf"^出口\s*{re.escape(code)}\s*\((.+)\)$", zh)
    if m_zh:
        zh = m_zh.group(1).strip()
    m_en = re.match(rf"^Exit\s+{re.escape(code)}\s*\((.+)\)$", en, re.IGNORECASE)
    if m_en:
        en = m_en.group(1).strip()
        if en.lower() == "closed":
            en = "Closed"
    if not is_generic_zh(zh, code):
        return zh, (en if en and not is_generic_en(en, code) else None), True
    if not is_generic_en(en, code):
        return f"{code} 出口", en, False
    return f"{code} 出口", None, False


def build_station_update(
    mm_st: dict,
    old_all: dict,
    old_tml: dict | None,
    station_tc: str,
) -> tuple[dict, dict | None, dict]:
    """Merge one station's mtr_maps record into compact all-line & TML structures."""
    code = mm_st["station_id"]
    sm = mm_st.get("street_map") or {}
    lm = mm_st.get("location_map") or {}

    sm_exits = sm.get("exits") or []
    raw_codes = {e["code"] for e in sm_exits if e.get("code")}
    numbered_roots = {c[0] for c in raw_codes if len(c) > 1 and c[1:].isdigit()}
    eff_exits = sorted(
        (e for e in sm_exits if e.get("code") and not (len(e["code"]) == 1 and e["code"] in numbered_roots)),
        key=lambda e: exit_sort_key(e["code"]),
    )
    eff_codes = {e["code"] for e in eff_exits}

    # Index official nearby places by effective exit code.
    places_by_exit: dict[str, list[tuple[int, int, list]]] = {c: [] for c in eff_codes}
    seen_by_exit: dict[str, set[str]] = {c: set() for c in eff_codes}
    self_names = {norm_key(station_tc), norm_key(f"{station_tc}站"), norm_key(f"港鐵{station_tc}站")}

    for idx, place in enumerate(sm.get("nearby_places") or []):
        name_obj = place.get("name") or {}
        zh = clean_label(name_obj.get("zh") or name_obj.get("en"))
        en = clean_label(name_obj.get("en"))
        if not zh:
            continue
        nk = norm_key(zh)
        if nk in self_names:
            continue
        if en == zh:
            en = ""
        cat = CAT_SHORT.get(place.get("category") or "", "o")
        grid = clean_label(place.get("grid_ref"))
        nes = list(place.get("nearest_exits") or [])
        if not nes and code == "SUN":
            nes = ["A"]
        for ne in nes:
            ne_clean = clean_label(ne)
            if len(ne_clean) == 1 and ne_clean in numbered_roots and f"{ne_clean}1" in eff_codes:
                ne_clean = f"{ne_clean}1"
            if ne_clean not in places_by_exit:
                continue
            if nk in seen_by_exit[ne_clean]:
                continue
            seen_by_exit[ne_clean].add(nk)
            tup: list = [zh, cat, grid]
            if en:
                tup.append(en)
            places_by_exit[ne_clean].append((CAT_PRIORITY.get(cat, 9), idx, tup))

    old_all_ex = {e["id"]: e for e in old_all.get("exits") or []}
    old_tml_ex = {e["id"]: e for e in (old_tml.get("exits") or [])} if old_tml else {}

    new_all_exits = []
    new_tml_exits = []
    stats = {"exits": len(eff_exits), "mtr_lm_exits": 0, "landsd_lm_exits": 0, "zero_lm_exits": 0, "mtr_places": 0, "landsd_places": 0}

    for e in eff_exits:
        cid = e["code"]
        prev_all = old_all_ex.get(cid, {})
        prev_tml = old_tml_ex.get(cid, {})
        lbl = e.get("label") or {}
        zh_name, en_name, is_specific = simplify_exit_name(lbl.get("zh") or "", lbl.get("en") or "", cid)
        if not is_specific:
            prev_zh = clean_label(prev_tml.get("name") or prev_all.get("name"))
            prev_en = clean_label(prev_tml.get("nameEn") or prev_all.get("nameEn"))
            if prev_zh and not is_generic_zh(prev_zh, cid):
                zh_name = prev_zh
                en_name = prev_en or en_name

        # Union accessibility badges from MTR street map and barrier_free CSV.
        acc_set = set(prev_all.get("accessible") or []) | set(prev_tml.get("accessible") or [])
        for a in e.get("accessibility") or []:
            mapped = ACC_MAP.get(a)
            if mapped:
                acc_set.add(mapped)
        if "現已關閉" in zh_name:
            accessible: list[str] = []
        else:
            accessible = [k for k in BADGE_ORDER if k in acc_set]

        # Exit source & coords: preserve OSM coordinates where available.
        has_osm = prev_tml.get("src") == "osm" and prev_tml.get("lat") is not None and prev_tml.get("lng") is not None
        all_src = "osm" if (prev_all.get("src") == "osm" or has_osm) else "mtr-map"

        mm_rows = [row[2] for row in sorted(places_by_exit[cid], key=lambda item: (item[0], item[1]))]
        all_row: dict = {"id": cid, "name": zh_name, "src": all_src}
        if en_name:
            all_row["nameEn"] = en_name
        if accessible:
            all_row["accessible"] = accessible

        if mm_rows:
            all_row["landmarks"] = mm_rows
            all_row["lmSrc"] = "mtr-map"
            stats["mtr_lm_exits"] += 1
            stats["mtr_places"] += len(mm_rows)
            tml_lms = [
                ({"n": t[0], "c": CAT_FULL.get(t[1], "other"), "grid": t[2] or None, "en": t[3]}
                 if len(t) > 3 else {"n": t[0], "c": CAT_FULL.get(t[1], "other"), "grid": t[2] or None})
                for t in mm_rows
            ]
            lm_src = "mtr-map"
        elif prev_all.get("landmarks"):
            all_row["landmarks"] = prev_all["landmarks"]
            all_row["lmSrc"] = "landsd"
            stats["landsd_lm_exits"] += 1
            stats["landsd_places"] += len(prev_all["landmarks"])
            if prev_tml.get("landmarks"):
                tml_lms = prev_tml["landmarks"]
            else:
                tml_lms = [
                    ({"n": t[0], "c": CAT_FULL.get(t[1], t[1]), "m": t[2], "en": t[3]}
                     if len(t) > 3 else {"n": t[0], "c": CAT_FULL.get(t[1], t[1]), "m": t[2]})
                    for t in prev_all["landmarks"]
                ]
            lm_src = "landsd"
        else:
            stats["zero_lm_exits"] += 1
            tml_lms = []
            lm_src = None

        new_all_exits.append(all_row)

        if old_tml is not None:
            tml_row: dict = {
                "id": cid,
                "name": zh_name,
                "nameEn": en_name,
                "src": "osm" if has_osm else "mtr-map",
                "lat": prev_tml["lat"] if has_osm else None,
                "lng": prev_tml["lng"] if has_osm else None,
                "osmId": prev_tml["osmId"] if has_osm else None,
                "accessible": accessible,
                "landmarks": tml_lms,
            }
            if lm_src:
                tml_row["lmSrc"] = lm_src
            new_tml_exits.append(tml_row)

    # Supplemented station metadata from street_map & location_map.
    sm_ver = clean_label(sm.get("map_version_label")) or None
    lm_ver = clean_label(lm.get("map_version_label")) or None
    extras: dict = {"mapVer": [sm_ver, lm_ver]}

    # Streets (deduplicated bilingual list).
    streets = []
    seen_st: set[str] = set()
    for st_obj in sm.get("streets") or []:
        nm = st_obj.get("name") or {}
        szh = clean_label(nm.get("zh") or nm.get("en"))
        sen = clean_label(nm.get("en"))
        if not szh:
            continue
        sk = norm_key(szh)
        if sk in seen_st:
            continue
        seen_st.add(sk)
        if sen and sen != szh:
            streets.append([szh, sen])
        else:
            streets.append([szh])
    if streets:
        extras["streets"] = streets

    # Levels.
    levels = []
    for lv in lm.get("levels") or []:
        lcode = clean_label(lv.get("code"))
        nm = lv.get("name") or {}
        lzh = clean_label(nm.get("zh") or nm.get("en"))
        len_ = clean_label(nm.get("en"))
        if lcode and lzh:
            levels.append([lcode, lzh, len_ if len_ != lzh else ""])
    if levels:
        extras["levels"] = levels

    # Location-map platforms (all lines serving station, with floor codes).
    mplats = []
    for p in lm.get("platforms") or []:
        pnum = clean_label(p.get("number"))
        pline = clean_label(p.get("line_code"))
        pdir = clean_label((p.get("direction") or {}).get("zh"))
        plvl = clean_label(p.get("level_code"))
        if pnum or pdir:
            mplats.append([pnum, pline, pdir, plvl])
    if mplats:
        extras["mapPlatforms"] = mplats

    # Deduplicated location-map amenities (excluding lift/escalator & unverified/low-confidence items).
    am_map: dict[tuple[str, str], list[list[str]]] = {}
    for f in lm.get("facilities") or []:
        if (f.get("meta") or {}).get("confidence") == "low":
            continue
        fzh = clean_label((f.get("label") or {}).get("zh"))
        if not fzh or UNVERIFIED_RE.search(fzh):
            continue
        ftype = clean_label(f.get("type")) or "other"
        if ftype in ("lift", "escalator"):
            continue
        lvl_code = clean_label(f.get("level_code"))
        paid = clean_label(f.get("paid_area"))
        if paid == "unknown":
            paid = ""
        near = ",".join(sorted({clean_label(x) for x in (f.get("near_exits") or []) if clean_label(x)}, key=exit_sort_key))
        loc = [lvl_code, paid, near]
        bucket = am_map.setdefault((ftype, fzh), [])
        if loc not in bucket:
            bucket.append(loc)
    if am_map:
        extras["amenities"] = [[ft, fzh, locs] for (ft, fzh), locs in am_map.items()]

    # Connected pedestrian-link stations (CEN<->HOK, TST<->ETS, KOW<->AUS).
    connected = []
    for cs in mm_st.get("connected_stations") or []:
        target = clean_label(cs.get("station_id"))
        ctype = clean_label(cs.get("connection_type"))
        via = [clean_label(v) for v in (cs.get("via_exits") or []) if clean_label(v)]
        note_zh = clean_label((cs.get("note") or {}).get("zh"))
        if target:
            connected.append([target, ctype, via, note_zh])
    if connected:
        extras["connected"] = connected

    updated_all = dict(old_all)
    updated_all["exits"] = new_all_exits
    for k in ("mapVer", "streets", "levels", "mapPlatforms", "amenities", "connected"):
        updated_all.pop(k, None)
    updated_all.update(extras)

    updated_tml = None
    if old_tml is not None:
        updated_tml = dict(old_tml)
        updated_tml["exits"] = new_tml_exits
        for k in ("mapVer", "streets", "levels", "mapPlatforms", "amenities", "connected"):
            updated_tml.pop(k, None)
        updated_tml.update(extras)

    return updated_all, updated_tml, stats


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", default=os.path.join(ROOT, "tmp", "mtr_maps.app.min.json"))
    args = parser.parse_args()

    with open(args.input, encoding="utf-8") as f:
        mm = json.load(f)

    meta = mm["metadata"]
    snapshot_date = str(meta["generated_at"])[:10]
    dataset_ver = str(meta.get("dataset_version") or "1.0.0")
    st_by_id = {s["station_id"]: s for s in mm["stations"]}

    all_path = os.path.join(DATA, "stations-info.json")
    tml_path = os.path.join(DATA, "tml-stations-info.json")
    with open(all_path, encoding="utf-8") as f:
        all_info = json.load(f)
    with open(tml_path, encoding="utf-8") as f:
        tml_info = json.load(f)

    assert len(st_by_id) == 98, f"Expected 98 stations in input, got {len(st_by_id)}"
    assert set(st_by_id) == set(all_info["stations"]), "Station code mismatch vs stations-info.json"

    totals = {"exits": 0, "mtr_lm_exits": 0, "landsd_lm_exits": 0, "zero_lm_exits": 0, "mtr_places": 0, "landsd_places": 0}
    zero_list: list[tuple[str, str]] = []
    for code in sorted(all_info["stations"]):
        mm_st = st_by_id[code]
        tc = clean_label((mm_st.get("name") or {}).get("zh"))
        old_tml = tml_info["stations"].get(code)
        new_all, new_tml, st = build_station_update(mm_st, all_info["stations"][code], old_tml, tc)
        all_info["stations"][code] = new_all
        if new_tml is not None:
            tml_info["stations"][code] = new_tml
        for k in totals:
            totals[k] += st[k]
        for ex in new_all["exits"]:
            if not ex.get("landmarks"):
                zero_list.append((code, ex["id"]))

    # Update metadata & attribution in both files.
    mtr_attr = {"source": MTR_MAPS_SOURCE_URL, "datasetVersion": dataset_ver}
    all_info["meta"]["builtAt"] = snapshot_date
    all_info["meta"]["mtrMapsSnapshot"] = snapshot_date
    all_info["meta"].setdefault("attribution", {})["mtrMaps"] = mtr_attr

    tml_info["meta"]["builtAt"] = snapshot_date
    tml_info["meta"]["mtrMapsSnapshot"] = snapshot_date
    tml_info["meta"].setdefault("attribution", {})["mtrMaps"] = mtr_attr

    with open(all_path, "w", encoding="utf-8") as f:
        json.dump(all_info, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")
    with open(tml_path, "w", encoding="utf-8") as f:
        json.dump(tml_info, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")

    print(
        f"Integrated {len(st_by_id)} stations (snapshot={snapshot_date}, dataset={dataset_ver}): "
        f"exits={totals['exits']} (mtr-map lm={totals['mtr_lm_exits']}, landsd fallback={totals['landsd_lm_exits']}, "
        f"zero={totals['zero_lm_exits']}), mtr_places={totals['mtr_places']}, landsd_places={totals['landsd_places']}"
    )
    print(f"Remaining 0-landmark exits ({len(zero_list)}): {zero_list}")
    print(f"Wrote {all_path} ({os.path.getsize(all_path):,} bytes)")
    print(f"Wrote {tml_path} ({os.path.getsize(tml_path):,} bytes)")


if __name__ == "__main__":
    main()
