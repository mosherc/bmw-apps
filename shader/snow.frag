precision highp float;

varying vec2 v_uv;

/* Renderer clock (0..3600s) for 60 fps flutter, spin, and base fall */
uniform highp float u_time;

/* Integrated physics displacement (wraps cleanly mod 64.0; parallax 0.5/1.0/1.5/2.0 -> exact multiples of 32 cells) */
uniform vec2 u_drift;

/* Instantaneous wind/fall velocity for subtle flake lean (x = lateral G wind, y = fall speed) */
uniform vec2 u_vel;

/* Aspect ratio (width / height), e.g. 2.667 for 1920x720, 2.267 for 1088x480, 1.667 for 800x480 */
uniform float u_aspect;

/* Visual parameters:
 * u_params.x = density (0.15 .. 1.0)
 * u_params.y = flake size multiplier (0.5 .. 1.6)
 * u_params.z = opacity / brightness (0.0 .. 1.0)
 * u_params.w = palette (0 = white, 1 = ice, 2 = warm, 3 = holiday)
 */
uniform vec4 u_params;

/* Fast deterministic 4-channel hash on a 32x32 repeating integer lattice (GLSL ES 1.00 safe) */
vec4 hash42(vec2 p) {
    vec2 q = mod(p, 32.0);
    vec4 p4 = fract(vec4(q.xyxy) * vec4(0.1031, 0.1030, 0.0973, 0.1099));
    p4 += dot(p4, p4.wzxy + 33.33);
    return fract((p4.xxyz + p4.yzzw) * p4.zywx);
}

/* Distance from point p to line segment a..b */
float sdSeg(vec2 p, vec2 a, vec2 b) {
    vec2 pa = p - a;
    vec2 ba = b - a;
    float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
    return length(pa - ba * h);
}

/* Realistic 6-fold dendritic hexagonal snowflake crystal.
 * q is in normalized flake coordinates (radius ~ 1.0).
 * detail: 0.0 = simple 6-point hex star (far layer), 1.0 = full branching dendrite crystal.
 */
float snowflakeCrystal(vec2 q, float seed, float detail, float aa) {
    float rLen = length(q);
    if (rLen > 1.25) return 0.0;

    /* 6-fold dihedral symmetry fold into a 30-degree wedge:
     * s.x runs along one of the 6 primary crystal arms; s.y >= 0 is perpendicular distance. */
    float ang = atan(q.y, q.x);
    float sector = 1.04719755; /* PI / 3 */
    ang = abs(mod(ang + 0.52359878, sector) - 0.52359878);
    vec2 s = vec2(cos(ang), sin(ang)) * rLen;

    /* Per-flake morphological variation */
    float v1 = fract(seed * 7.13);
    float v2 = fract(seed * 19.37);
    float v3 = fract(seed * 31.71);

    /* 1. Central regular hexagon plate (exact folded hex distance: s.x * cos(30) + s.y * sin(30)) */
    float hexMetric = s.x * 0.8660254 + s.y * 0.5;
    float coreRad = 0.14 + 0.13 * v1;
    float dHex = hexMetric - coreRad;

    /* 2. Six primary crystalline arms with subtle taper and pointed crystal tip */
    float armLen = 0.88 + 0.10 * v2;
    float armW = mix(0.068, 0.030, clamp(s.x / armLen, 0.0, 1.0));
    float dArm = sdSeg(s, vec2(0.0, 0.0), vec2(armLen, 0.0)) - armW;

    float d = min(dHex, dArm);

    if (detail > 0.35) {
        /* 60-degree branch unit direction: (cos 60, sin 60) = (0.5, 0.8660254) */
        vec2 dir60 = vec2(0.5, 0.8660254);

        /* 3. Primary dendritic side branches (mid-arm) */
        float t1 = 0.34 + 0.08 * v2;
        float len1 = 0.34 + 0.14 * v3;
        vec2 a1 = vec2(t1, 0.0);
        float dB1 = sdSeg(s, a1, a1 + dir60 * len1) - 0.042;
        d = min(d, dB1);

        /* 4. Secondary dendritic side branches (near tip) */
        float t2 = 0.63 + 0.07 * v1;
        float len2 = 0.22 + 0.10 * (1.0 - v2);
        vec2 a2 = vec2(t2, 0.0);
        float dB2 = sdSeg(s, a2, a2 + dir60 * len2) - 0.036;
        d = min(d, dB2);

        /* 5. Delicate inner hexagonal ring / facet accent on ~60% of flakes */
        if (v3 > 0.38) {
            float ringRad = coreRad + 0.14 + 0.06 * v1;
            float dRing = abs(hexMetric - ringRad) - 0.026;
            d = min(d, max(dRing, s.x - ringRad * 1.12));
        }

        /* 6. Optional tiny tip diamond/chevron on larger crystals */
        if (v1 > 0.45) {
            vec2 tipA = vec2(armLen - 0.12, 0.0);
            float dTip = sdSeg(s, tipA, tipA + dir60 * 0.12) - 0.030;
            d = min(d, dTip);
        }
    } else {
        /* Far small flakes: crisp 6-point tiny star + hex center (avoids subpixel shimmer) */
        vec2 dir60 = vec2(0.5, 0.8660254);
        vec2 a1 = vec2(0.44, 0.0);
        float dB1 = sdSeg(s, a1, a1 + dir60 * 0.28) - 0.065;
        d = min(d, dB1);
    }

    /* Crisp anti-aliased crystal body + subtle icy specular halo */
    float crystal = smoothstep(aa, -aa * 0.65, d);
    float glow = exp(-rLen * rLen * 4.2) * 0.22 * smoothstep(1.18, 0.15, rLen);
    return clamp(crystal * 0.96 + glow, 0.0, 1.0);
}

vec3 flakeColor(float palette, float seed, float depth) {
    if (palette < 0.5) {
        /* Classic crisp snow white with subtle cool ice highlights */
        return mix(vec3(0.84, 0.93, 1.0), vec3(1.0, 1.0, 1.0), 0.52 + 0.48 * depth);
    }
    if (palette < 1.5) {
        /* Glacier / Ice Blue */
        return mix(vec3(0.45, 0.80, 1.0), vec3(0.90, 0.97, 1.0), seed * 0.55 + depth * 0.45);
    }
    if (palette < 2.5) {
        /* Cozy Warm Amber-White */
        return mix(vec3(1.0, 0.84, 0.56), vec3(1.0, 0.97, 0.90), seed * 0.5 + depth * 0.5);
    }
    /* Holiday Multi: mostly crisp white with subtle festive ice, gold, crimson, emerald accents */
    if (seed < 0.56) return vec3(0.97, 0.99, 1.0);
    if (seed < 0.70) return vec3(0.42, 0.84, 1.0);
    if (seed < 0.83) return vec3(1.0, 0.84, 0.36);
    if (seed < 0.92) return vec3(1.0, 0.34, 0.38);
    return vec3(0.32, 0.92, 0.58);
}

/* Single organic parallax depth layer using a seamless 2x2 neighborhood cell search.
 * Eliminates grid structure by letting flakes scatter freely across cell borders
 * and sway independently without ever clipping at cell edges.
 * Returns colour already multiplied by its alpha.
 */
vec4 snowLayer(vec2 uv, float scale, float parallax, float baseFall, float depth,
               vec2 layerOffset, float density, float sizeMul, float palette,
               vec2 leanDir, float streakAmt) {
    /* Coordinates in grid cells; v_uv.y increases downward (0 top -> 1 bottom) */
    vec2 p = uv * scale + layerOffset;

    /* Base downward motion from GPU u_time + integrated G-force/speed drift.
     * Subtracting positive u_drift.x moves flakes RIGHT (when turning left!). */
    p.x -= u_drift.x * parallax;
    p.y -= u_time * baseFall + u_drift.y * parallax;

    /* 2x2 neighborhood around p - 0.5 covers all 4 nearest cell centers seamlessly */
    vec2 baseCell = floor(p - 0.5);
    float detail = depth > 0.25 ? 1.0 : 0.0;

    vec3 outCol = vec3(0.0);
    float outA = 0.0;

    for (int oy = 0; oy <= 1; oy++) {
        for (int ox = 0; ox <= 1; ox++) {
            vec2 cell = baseCell + vec2(float(ox), float(oy));
            vec4 h = hash42(cell + vec2(depth * 17.0, depth * 29.0));

            /* Presence probability gate (sparse organic distribution) */
            if (h.x > density) continue;

            /* Wide random position inside cell (+/-0.36) + independent flutter sway (zero clipping in 2x2) */
            float flutterFreq = 0.75 + h.w * 1.35;
            float phase = u_time * flutterFreq + h.z * 6.283185;
            vec2 center = cell + vec2(0.5, 0.5) + vec2(
                (h.y - 0.5) * 0.72 + sin(phase) * 0.11,
                (h.z - 0.5) * 0.72 + cos(phase * 0.67 + h.x * 6.283185) * 0.07
            );

            vec2 d = p - center;

            /* Subtle lean/stretch under strong G-force or highway speed */
            float along = dot(d, leanDir);
            vec2 perp = d - leanDir * along;
            vec2 ds = perp + leanDir * (along / (1.0 + streakAmt * (0.18 + 0.30 * depth)));

            /* Varied crystal radius per flake (large enough on mid/fg layers to read hexagonal branches) */
            float sizeRand = 0.58 + 0.78 * h.w;
            float r = clamp((0.115 + 0.095 * depth) * sizeRand * sizeMul, 0.045, 0.34);

            /* Quick reject before trig/rotation */
            if (dot(ds, ds) > r * r * 1.65) continue;

            /* Individual slow crystal tumbling rotation */
            float spinDir = h.y > 0.5 ? 1.0 : -1.0;
            float spin = h.z * 6.283185 + u_time * (0.28 + 0.55 * h.w) * spinDir;
            float cs = cos(spin);
            float sn = sin(spin);
            vec2 q = vec2(ds.x * cs - ds.y * sn, ds.x * sn + ds.y * cs) / r;

            /* Resolution-aware crisp anti-aliasing */
            float aa = clamp(0.065 + (1.0 - depth) * 0.055, 0.045, 0.15);
            float shape = snowflakeCrystal(q, h.x * 13.7 + h.w * 5.3, detail, aa);

            if (shape > 0.002) {
                float twinkle = 0.86 + 0.14 * sin(u_time * (1.8 + h.x * 2.6) + h.y * 23.0);
                float fa = clamp(shape * twinkle * (0.42 + 0.58 * depth), 0.0, 1.0);
                vec3 fc = flakeColor(palette, h.z, depth);
                outCol = mix(outCol, fc, fa);
                outA = outA + fa * (1.0 - outA);
            }
        }
    }

    return vec4(outCol, outA);
}

void main() {
    float density = clamp(u_params.x, 0.0, 1.0);
    float sizeMul = clamp(u_params.y, 0.35, 2.0);
    float opacity = clamp(u_params.z, 0.0, 1.0);
    float palette = u_params.w;

    if (opacity <= 0.005 || density <= 0.005) {
        gl_FragColor = vec4(0.0);
        return;
    }

    vec2 uv = vec2(v_uv.x * max(u_aspect, 0.5), v_uv.y);

    /* Instantaneous velocity direction for wind-lean stretch */
    vec2 vel = vec2(u_vel.x, max(0.35, u_vel.y));
    float velMag = length(vel);
    vec2 leanDir = vel / max(velMag, 0.001);
    float streakAmt = clamp((velMag - 0.75) * 0.28, 0.0, 0.85);

    /* 4 parallax layers with irrational scales & offsets (parallax 0.5/1.0/1.5/2.0 wrap mod 32 cleanly) */
    vec4 l0 = snowLayer(uv, 13.7, 0.5, 0.38, 0.15, vec2( 3.17,  7.43), density * 0.68, sizeMul, palette, leanDir, streakAmt);
    vec4 l1 = snowLayer(uv,  9.3, 1.0, 0.62, 0.44, vec2(11.83,  2.19), density * 0.56, sizeMul, palette, leanDir, streakAmt);
    vec4 l2 = snowLayer(uv,  6.4, 1.5, 0.90, 0.74, vec2( 5.61, 17.91), density * 0.44, sizeMul, palette, leanDir, streakAmt);
    vec4 l3 = snowLayer(uv,  4.3, 2.0, 1.24, 1.00, vec2(19.27,  9.53), density * 0.32, sizeMul, palette, leanDir, streakAmt);

    /* Alpha-composite back-to-front (layers are premultiplied, so is col) */
    vec3 col = vec3(0.0);
    float a = 0.0;

    col = l0.rgb + col * (1.0 - l0.a); a = a + l0.a * (1.0 - a);
    col = l1.rgb + col * (1.0 - l1.a); a = a + l1.a * (1.0 - a);
    col = l2.rgb + col * (1.0 - l2.a); a = a + l2.a * (1.0 - a);
    col = l3.rgb + col * (1.0 - l3.a); a = a + l3.a * (1.0 - a);

    /* Straight alpha out: the blend stage multiplies by alpha */
    gl_FragColor = vec4(col / max(a, 0.0001), clamp(a * opacity, 0.0, 1.0));
}
