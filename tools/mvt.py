"""Minimal Mapbox/ESRI vector-tile reader (no dependencies).

Only what the label tiles need: layer names, feature properties and a rough
bounding box per feature, so a label can be placed on the map. The tiles from
the Lands Department Vector Map Label API are gzip-wrapped and use

    Layer  { name=1, features=2, keys=3, values=4, extent=5, version=15 }
    Value  { string=1, float=2, double=3, int=4, uint=5, sint=6, bool=7 }
    Feature{ id=1, tags=2 (packed [k0, v0, k1, v1, ...]), type=3, geometry=4 }

which is the same encoding as Mapbox Vector Tiles; nothing here is specific to
one publisher.
"""

from __future__ import annotations

import struct


def _varint(buf: bytes, i: int) -> tuple[int, int]:
    shift = 0
    value = 0
    while True:
        byte = buf[i]
        i += 1
        value |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return value, i
        shift += 7


def _zigzag(value: int) -> int:
    return (value >> 1) ^ -(value & 1)


def _fields(buf: bytes, start: int, end: int):
    """Yield (field number, wire type, raw value) over buf[start:end]."""
    i = start
    while i < end:
        key, i = _varint(buf, i)
        field, wire = key >> 3, key & 7
        if field == 0:
            raise ValueError(f"field 0 at {i}")
        if wire == 0:
            value, i = _varint(buf, i)
        elif wire == 1:
            value = buf[i:i + 8]
            i += 8
        elif wire == 2:
            length, i = _varint(buf, i)
            value = buf[i:i + length]
            i += length
        elif wire == 5:
            value = buf[i:i + 4]
            i += 4
        else:
            raise ValueError(f"unsupported wire type {wire}")
        yield field, wire, value


def _packed_varints(buf: bytes) -> list[int]:
    out: list[int] = []
    i = 0
    while i < len(buf):
        value, i = _varint(buf, i)
        out.append(value)
    return out


def _value(buf: bytes):
    for field, wire, raw in _fields(buf, 0, len(buf)):
        if field == 1 and wire == 2:
            return raw.decode("utf-8", "replace")
        if field == 2 and wire == 5:
            return struct.unpack("<f", raw)[0]
        if field == 3 and wire == 1:
            return struct.unpack("<d", raw)[0]
        if field in (4, 5, 6, 7):
            return raw
    return None


def decode(buf: bytes) -> list[dict]:
    """Return the layers of one tile: name, extent, keys, values, features."""
    layers: list[dict] = []
    for field, wire, body in _fields(buf, 0, len(buf)):
        if field != 3 or wire != 2:
            continue
        name = None
        keys: list[str] = []
        values: list = []
        features: list[bytes] = []
        extent = 4096
        for lf, lwire, lvalue in _fields(body, 0, len(body)):
            if lf == 1 and lwire == 2:
                name = lvalue.decode("utf-8", "replace")
            elif lf == 3 and lwire == 2:
                keys.append(lvalue.decode("utf-8", "replace"))
            elif lf == 4 and lwire == 2:
                values.append(_value(lvalue))
            elif lf == 2 and lwire == 2:
                features.append(lvalue)
            elif lf == 5 and lwire == 0:
                extent = lvalue
        layer = {"name": name, "keys": keys, "values": values, "extent": extent, "features": []}
        for feature in features:
            tags: list[tuple[int, int]] = []
            geometry: list[int] = []
            for ff, fwire, fvalue in _fields(feature, 0, len(feature)):
                if ff == 2 and fwire == 2:
                    numbers = _packed_varints(fvalue)
                    tags = list(zip(numbers[0::2], numbers[1::2]))
                elif ff == 4 and fwire == 2:
                    geometry = _packed_varints(fvalue)
            layer["features"].append({"tags": tags, "geometry": geometry})
        layers.append(layer)
    return layers


def properties(layer: dict, feature: dict) -> dict:
    out: dict = {}
    for key_index, value_index in feature["tags"]:
        if key_index < len(layer["keys"]) and value_index < len(layer["values"]):
            out[layer["keys"][key_index]] = layer["values"][value_index]
    return out


def bbox(layer: dict, feature: dict) -> tuple[float, float, float, float] | None:
    """Extent of the feature's geometry in tile units, from its move/line commands."""
    geometry = feature["geometry"]
    i = 0
    x = y = 0
    points: list[tuple[int, int]] = []
    while i < len(geometry):
        command = geometry[i] & 7
        count = geometry[i] >> 3
        i += 1
        if command in (1, 2):
            for _ in range(count):
                x += _zigzag(geometry[i])
                y += _zigzag(geometry[i + 1])
                i += 2
                points.append((x, y))
        elif command == 7:
            i += count
        else:
            break
    if not points:
        return None
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    return (min(xs), min(ys), max(xs), max(ys))
