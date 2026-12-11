#!/usr/bin/env python3
"""Build a read-only address search index from a verified regional OpenStreetMap PBF."""

import argparse
from contextlib import closing
import math
from pathlib import Path
import sqlite3
import tempfile
import unicodedata

import osmium


def normalize(text):
    return unicodedata.normalize("NFKC", text).lower().replace("ё", "е").strip()


def compact(text):
    return " ".join(text.split())[:150]


class AddressImporter(osmium.SimpleHandler):
    def __init__(self, database, city_bounds):
        super().__init__()
        self.database = database
        self.city_bounds = city_bounds
        self.pending = []

    def flush(self):
        self.database.executemany(
            "INSERT OR IGNORE INTO address_point"
            " (full_address, normalized, latitude, longitude, city, street, house, osm_id)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            self.pending,
        )
        self.pending.clear()

    def save(self, kind, item, latitude, longitude):
        street = compact(item.tags.get("addr:street", ""))
        house = compact(item.tags.get("addr:housenumber", ""))
        if not street or not house or ";" in house:
            return
        if not (math.isfinite(latitude) and -90 <= latitude <= 90
                and math.isfinite(longitude) and -180 <= longitude <= 180):
            return
        city = compact(item.tags.get("addr:city", "") or item.tags.get("addr:place", ""))
        if not city:
            city = next((name for name, south, west, north, east in self.city_bounds
                         if south <= latitude <= north and west <= longitude <= east), "")
        if not city:
            return
        full_address = f"{city}, {street}, {house}"
        self.pending.append((full_address, normalize(full_address), latitude, longitude,
                             city, street, house, f"osm:{kind}/{item.id}"))
        if len(self.pending) >= 2000:
            self.flush()

    def node(self, item):
        if item.tags.get("addr:housenumber") and item.location.valid():
            self.save("node", item, item.location.lat, item.location.lon)

    def way(self, item):
        if not item.tags.get("addr:housenumber") or not item.tags.get("addr:street"):
            return
        locations = [node.location for node in item.nodes if node.location.valid()]
        if not locations:
            return
        latitudes = [location.lat for location in locations]
        longitudes = [location.lon for location in locations]
        self.save("way", item, (min(latitudes) + max(latitudes)) / 2,
                  (min(longitudes) + max(longitudes)) / 2)


def read_city_bounds(value):
    try:
        city, south, west, north, east = value.split(",")
        bounds = tuple(float(text) for text in (south, west, north, east))
    except ValueError as error:
        raise argparse.ArgumentTypeError("Expected name,south,west,north,east") from error
    if not city or not (-90 <= bounds[0] < bounds[2] <= 90 and -180 <= bounds[1] < bounds[3] <= 180):
        raise argparse.ArgumentTypeError("Invalid city bounding box")
    return (city, *bounds)


def build(args):
    with tempfile.TemporaryDirectory(prefix="delivery-address-index-", dir=args.output.parent) as temporary:
        candidate = Path(temporary) / args.output.name
        locations = Path(temporary) / "osm-node-locations.idx"
        with closing(sqlite3.connect(candidate)) as database:
            database.executescript("""
                CREATE TABLE address_point (
                  id INTEGER PRIMARY KEY,
                  full_address TEXT NOT NULL,
                  normalized TEXT NOT NULL UNIQUE,
                  latitude REAL NOT NULL,
                  longitude REAL NOT NULL,
                  city TEXT NOT NULL,
                  street TEXT NOT NULL,
                  house TEXT NOT NULL,
                  osm_id TEXT NOT NULL
                );
                CREATE TABLE source (name TEXT NOT NULL, attribution TEXT NOT NULL);
            """)
            importer = AddressImporter(database, args.city)
            importer.apply_file(str(args.pbf), locations=True, idx=f"sparse_file_array,{locations}")
            importer.flush()
            count = database.execute("SELECT count(*) FROM address_point").fetchone()[0]
            if not count:
                raise ValueError("The regional source has no address points")
            database.execute("INSERT INTO source VALUES (?, ?)", (args.pbf.name, "© OpenStreetMap contributors, ODbL 1.0"))
            database.executescript("""
                CREATE VIRTUAL TABLE address_search USING fts5(
                  normalized, content='address_point', content_rowid='id', prefix='2 3 4'
                );
                INSERT INTO address_search(address_search) VALUES ('rebuild');
                INSERT INTO address_search(address_search) VALUES ('optimize');
            """)
            if database.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise ValueError("Address index integrity check failed")
        candidate.replace(args.output)
    print(f"{count} address points")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pbf", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--city", type=read_city_bounds, action="append", default=[],
                        help="Fallback for OSM rows without an explicit locality: name,south,west,north,east")
    build(parser.parse_args())
