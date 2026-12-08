// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

/**
 * Generates a 256x256 single-channel (r8) texture atlas containing 4 distinct,
 * high-resolution (128x128 each) 6-fold dendritic hexagonal snowflake crystals.
 *
 * Uploaded ONCE to cluster-render per target (64 KB total, 0 B/s ongoing) so the
 * instrument cluster & HUD KOMBI GPU renders crisp realistic hexagonal snowflakes
 * with a single texture fetch per layer (zero loops, zero trig SDFs per pixel).
 */

const ATLAS_SIZE = 256;
const TILE_SIZE = 128;

function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
}

function sdSeg(px, py, ax, ay, bx, by) {
    const pax = px - ax;
    const pay = py - ay;
    const bax = bx - ax;
    const bay = by - ay;
    const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
    const dx = pax - bax * h;
    const dy = pay - bay * h;
    return Math.sqrt(dx * dx + dy * dy);
}

/* Evaluate one of 4 distinct real snowflake crystal morphologies in [-1, 1]^2 */
function evalCrystal(qx, qy, variant) {
    const rLen = Math.sqrt(qx * qx + qy * qy);
    if (rLen > 0.94) return 0; /* 4+ px clean transparent border around every tile */

    /* 6-fold dihedral symmetry fold into 0..30 deg wedge */
    const PI3 = Math.PI / 3;
    const PI6 = Math.PI / 6;
    let ang = Math.atan2(qy, qx);
    ang = ((ang + PI6) % PI3 + PI3) % PI3 - PI6;
    ang = Math.abs(ang);

    const sx = Math.cos(ang) * rLen;
    const sy = Math.sin(ang) * rLen;

    const hexMetric = sx * 0.8660254 + sy * 0.5;
    const d60x = 0.5;
    const d60y = 0.8660254;

    let d = 10.0;

    if (variant === 0) {
        /* Classic fernlike stellar dendrite: delicate hex core + 3 tiers of 60-deg branches */
        d = Math.min(d, hexMetric - 0.13);
        const armW = 0.044 - 0.018 * clamp(sx / 0.86, 0, 1);
        d = Math.min(d, sdSeg(sx, sy, 0, 0, 0.86, 0) - armW);
        d = Math.min(d, sdSeg(sx, sy, 0.28, 0, 0.28 + d60x * 0.34, d60y * 0.34) - 0.030);
        d = Math.min(d, sdSeg(sx, sy, 0.50, 0, 0.50 + d60x * 0.28, d60y * 0.28) - 0.027);
        d = Math.min(d, sdSeg(sx, sy, 0.70, 0, 0.70 + d60x * 0.15, d60y * 0.15) - 0.023);
    } else if (variant === 1) {
        /* Broad stellar plate: faceted inner hex ring + broad arms + bold side needles */
        d = Math.min(d, hexMetric - 0.19);
        const ring = Math.abs(hexMetric - 0.32) - 0.024;
        d = Math.min(d, Math.max(ring, sx - 0.36));
        const armW = 0.052 - 0.020 * clamp(sx / 0.88, 0, 1);
        d = Math.min(d, sdSeg(sx, sy, 0, 0, 0.88, 0) - armW);
        d = Math.min(d, sdSeg(sx, sy, 0.42, 0, 0.42 + d60x * 0.34, d60y * 0.34) - 0.034);
        d = Math.min(d, sdSeg(sx, sy, 0.66, 0, 0.66 + d60x * 0.20, d60y * 0.20) - 0.028);
    } else if (variant === 2) {
        /* Sectored hexagonal crystal: prominent hollow hex plate + fine tipped rays */
        const outerHex = hexMetric - 0.34;
        const innerCut = 0.17 - hexMetric;
        d = Math.min(d, Math.max(outerHex, innerCut));
        d = Math.min(d, hexMetric - 0.11);
        d = Math.min(d, sdSeg(sx, sy, 0, 0, 0.84, 0) - 0.038);
        d = Math.min(d, sdSeg(sx, sy, 0.52, 0, 0.52 + d60x * 0.26, d60y * 0.26) - 0.032);
        d = Math.min(d, sdSeg(sx, sy, 0.72, 0, 0.72 + d60x * 0.12, d60y * 0.12) - 0.026);
    } else {
        /* Delicate lacy star crystal: crisp slender spikes + chevron tips + inner star */
        d = Math.min(d, hexMetric - 0.15);
        d = Math.min(d, sdSeg(sx, sy, 0, 0, 0.88, 0) - 0.034);
        d = Math.min(d, sdSeg(sx, sy, 0.32, 0, 0.32 + d60x * 0.38, d60y * 0.38) - 0.028);
        d = Math.min(d, sdSeg(sx, sy, 0.56, 0, 0.56 + d60x * 0.24, d60y * 0.24) - 0.025);
        /* Secondary tiny twig off primary branch */
        const bx = 0.32 + d60x * 0.19;
        const by = d60y * 0.19;
        d = Math.min(d, sdSeg(sx, sy, bx, by, bx + 0.13, by) - 0.020);
        d = Math.min(d, sdSeg(sx, sy, 0.74, 0, 0.74 + d60x * 0.12, d60y * 0.12) - 0.022);
    }

    const aa = 0.032;
    const crystal = smoothstep(aa, -aa * 0.6, d);
    const glow = Math.exp(-rLen * rLen * 5.2) * 0.20 * smoothstep(0.92, 0.12, rLen);
    return clamp(crystal * 0.96 + glow, 0, 1);
}

let cachedAtlas = null;

function buildFlakeAtlas() {
    if (cachedAtlas) return cachedAtlas;
    const buf = Buffer.alloc(ATLAS_SIZE * ATLAS_SIZE);
    for (let ty = 0; ty < 2; ty++) {
        for (let tx = 0; tx < 2; tx++) {
            const variant = ty * 2 + tx;
            const ox = tx * TILE_SIZE;
            const oy = ty * TILE_SIZE;
            for (let y = 0; y < TILE_SIZE; y++) {
                const qy = ((y + 0.5) / TILE_SIZE) * 2.0 - 1.0;
                const rowOff = (oy + y) * ATLAS_SIZE + ox;
                for (let x = 0; x < TILE_SIZE; x++) {
                    const qx = ((x + 0.5) / TILE_SIZE) * 2.0 - 1.0;
                    const a = evalCrystal(qx, qy, variant);
                    buf[rowOff + x] = Math.round(a * 255);
                }
            }
        }
    }
    cachedAtlas = buf;
    return buf;
}

module.exports = {
    ATLAS_SIZE,
    TILE_SIZE,
    buildFlakeAtlas,
};
