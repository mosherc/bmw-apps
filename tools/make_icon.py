#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Generate crisp 128x128 RGBA snowflake PNG icon using Python stdlib only."""
import math
import os
import struct
import sys
import zlib


def dist_segment(px, py, ax, ay, bx, by):
    vx, vy = bx - ax, by - ay
    wx, wy = px - ax, py - ay
    c1 = vx * wx + vy * wy
    if c1 <= 0.0:
        return math.hypot(px - ax, py - ay)
    c2 = vx * vx + vy * vy
    if c2 <= c1:
        return math.hypot(px - bx, py - by)
    t = c1 / c2
    return math.hypot(px - (ax + t * vx), py - (ay + t * vy))


def smoothstep(e0, e1, x):
    t = max(0.0, min(1.0, (x - e0) / (e1 - e0)))
    return t * t * (3.0 - 2.0 * t)


def make_png(path, size=128):
    # Precompute 6-fold symmetric crystalline snowflake segments
    segs = []
    for k in range(6):
        ang = k * (math.pi / 3.0) - math.pi / 2.0
        ca, sa = math.cos(ang), math.sin(ang)
        # Main spoke
        segs.append((0.0, 0.0, ca * 0.78, sa * 0.78, 0.048))
        # Inner and outer V-branches
        for frac, blen in ((0.42, 0.24), (0.66, 0.17)):
            bx, by = ca * frac, sa * frac
            for side in (-1.0, 1.0):
                ba = ang + side * (math.pi / 3.0)
                segs.append((bx, by, bx + math.cos(ba) * blen, by + math.sin(ba) * blen, 0.038))

    rows = bytearray()
    cx = cy = (size - 1) * 0.5
    rad = size * 0.5
    for y in range(size):
        rows.append(0)  # PNG filter type 0
        ny = (y - cy) / rad
        for x in range(size):
            nx = (x - cx) / rad
            r_center = math.hypot(nx, ny)

            # Rounded dark icy BMW badge background
            bg_mask = 1.0 - smoothstep(0.88, 0.96, max(abs(nx), abs(ny)) * 0.65 + r_center * 0.42)
            bg_r = 10 + int(18 * max(0.0, 1.0 - r_center))
            bg_g = 24 + int(42 * max(0.0, 1.0 - r_center))
            bg_b = 54 + int(76 * max(0.0, 1.0 - r_center))

            # Snowflake distance field
            min_d = 9.0
            for ax, ay, bx, by, w in segs:
                d = dist_segment(nx, ny, ax, ay, bx, by) - w
                if d < min_d:
                    min_d = d
            # Center diamond crystal
            d_hub = r_center - 0.11
            if d_hub < min_d:
                min_d = d_hub

            flake = 1.0 - smoothstep(-0.015, 0.030, min_d)
            glow = (1.0 - smoothstep(0.0, 0.20, min_d)) * 0.45

            # Composite glow + crisp white flake over badge
            cr = bg_r * (1.0 - glow) + 120.0 * glow
            cg = bg_g * (1.0 - glow) + 210.0 * glow
            cb = bg_b * (1.0 - glow) + 255.0 * glow

            cr = cr * (1.0 - flake) + 245.0 * flake
            cg = cg * (1.0 - flake) + 251.0 * flake
            cb = cb * (1.0 - flake) + 255.0 * flake

            alpha = int(max(0.0, min(1.0, max(bg_mask, flake))) * 255.0)
            rows.extend((int(min(255, cr)), int(min(255, cg)), int(min(255, cb)), alpha))

    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data +
                struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    png = (b"\x89PNG\r\n\x1a\n" +
           chunk(b"IHDR", ihdr) +
           chunk(b"IDAT", zlib.compress(bytes(rows), 9)) +
           chunk(b"IEND", b""))

    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(png)


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else "apps/bmw_snow/package/rhmiData/variantGroups/Common/images/bmw_snow_icon.png"
    make_png(out)
    print("Wrote", out)
