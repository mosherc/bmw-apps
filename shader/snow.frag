precision highp float;

varying vec2 v_uv;

/* Renderer clock (0..3600s) for 60 fps flutter and base fall */
uniform highp float u_time;

/* Integrated physics displacement (wraps cleanly mod 64.0; parallax 0.5/1.0/1.5/2.0 -> exact multiples of 32 cells) */
uniform vec2 u_drift;

/* Instantaneous wind/fall velocity for subtle flake streak & lean (x = lateral G wind, y = fall speed) */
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

/* Fast deterministic hash on a 32x32 repeating integer grid (GLSL ES 1.00 safe) */
vec3 hash32(vec2 p) {
    vec2 q = mod(p, 32.0);
    vec3 p3 = fract(vec3(q.xyx) * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yxz + 33.33);
    return fract((p3.xxy + p3.yzz) * p3.zyx);
}

vec3 flakeColor(float palette, float seed, float depth) {
    if (palette < 0.5) {
        /* Classic snow white with subtle cool shimmer */
        return mix(vec3(0.86, 0.93, 1.0), vec3(1.0, 1.0, 1.0), 0.55 + 0.45 * depth);
    }
    if (palette < 1.5) {
        /* Glacier / Ice Blue */
        return mix(vec3(0.45, 0.78, 1.0), vec3(0.88, 0.96, 1.0), seed * 0.6 + depth * 0.4);
    }
    if (palette < 2.5) {
        /* Cozy Warm Amber-White */
        return mix(vec3(1.0, 0.84, 0.58), vec3(1.0, 0.97, 0.90), seed * 0.5 + depth * 0.5);
    }
    /* Holiday Multi: mostly crisp white with subtle festive ice, gold, crimson, emerald accents */
    if (seed < 0.58) return vec3(0.97, 0.99, 1.0);
    if (seed < 0.72) return vec3(0.42, 0.82, 1.0);
    if (seed < 0.84) return vec3(1.0, 0.84, 0.36);
    if (seed < 0.93) return vec3(1.0, 0.34, 0.38);
    return vec3(0.32, 0.92, 0.58);
}

/* Single parallax depth layer */
vec4 snowLayer(vec2 uv, float scale, float parallax, float baseFall, float depth,
               float density, float sizeMul, float palette, vec2 leanDir, float streakAmt) {
    /* Coordinates in grid cells; v_uv.y increases downward (0 top -> 1 bottom) */
    vec2 p = uv * scale;

    /* Base downward motion from GPU u_time + integrated G-force/speed drift.
     * Subtracting positive u_drift.x moves flakes RIGHT (when turning left!). */
    p.x -= u_drift.x * parallax;
    p.y -= u_time * baseFall + u_drift.y * parallax;

    /* Gentle per-row organic flutter */
    vec2 cell = floor(p);
    vec2 f = fract(p) - 0.5;

    vec3 h = hash32(cell + vec2(depth * 17.0, depth * 31.0));

    /* Density gate: skip empty cells smoothly */
    if (h.x > density) {
        return vec4(0.0);
    }

    /* Organic jitter + gentle horizontal sinusoidal sway bounded strictly inside cell (max +/-0.24) */
    float phase = u_time * (1.1 + h.y * 1.4) + h.z * 6.28318;
    vec2 jitter = vec2(
        (h.y - 0.5) * 0.32 + sin(phase) * 0.08,
        (h.z - 0.5) * 0.32 + cos(phase * 0.7) * 0.05
    );
    vec2 d = f - jitter;

    /* Subtle velocity-aligned stretch under strong lateral G or high speed */
    float along = dot(d, leanDir);
    vec2 perp = d - leanDir * along;
    vec2 ds = perp + leanDir * (along / (1.0 + streakAmt * (0.35 + 0.55 * depth)));

    float dist = length(ds);

    /* Base radius bounded so halo (1.9 * r) stays strictly inside cell edge (0.24 + 0.24 < 0.5) */
    float r = clamp((0.045 + 0.045 * h.y) * sizeMul * (0.72 + 0.48 * depth), 0.02, 0.125);

    /* Soft bokeh glow core */
    float core = smoothstep(r, r * 0.18, dist);

    /* Subtle 6-point crystalline star detail on closer foreground flakes */
    float ang = atan(ds.y, ds.x) + u_time * (0.4 + h.z * 0.8) * (h.y > 0.5 ? 1.0 : -1.0);
    float star = 0.76 + 0.24 * cos(ang * 6.0);
    float crystal = smoothstep(r * 1.22 * star, r * 0.22, dist);
    float shape = mix(core, max(core, crystal * 0.88), depth * 0.8);

    /* Soft outer halo for depth */
    float halo = smoothstep(r * 1.9, r * 0.32, dist) * 0.26 * (0.4 + 0.6 * depth);

    /* Gentle twinkle */
    float twinkle = 0.82 + 0.18 * sin(u_time * (2.2 + h.x * 3.0) + h.y * 25.0);

    float a = clamp((shape + halo) * twinkle * (0.38 + 0.62 * depth), 0.0, 1.0);
    vec3 col = flakeColor(palette, h.z, depth);
    return vec4(col, a);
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
    float streakAmt = clamp((velMag - 0.7) * 0.32, 0.0, 0.95);

    /* 4 parallax layers: parallax factors 0.5, 1.0, 1.5, 2.0 (exact multiples of 32 on wrap 64.0) */
    vec4 l0 = snowLayer(uv, 18.0, 0.5, 0.45, 0.15, density * 0.95, sizeMul, palette, leanDir, streakAmt);
    vec4 l1 = snowLayer(uv, 13.0, 1.0, 0.72, 0.42, density * 0.82, sizeMul, palette, leanDir, streakAmt);
    vec4 l2 = snowLayer(uv,  9.5, 1.5, 1.05, 0.72, density * 0.68, sizeMul, palette, leanDir, streakAmt);
    vec4 l3 = snowLayer(uv,  6.5, 2.0, 1.45, 1.00, density * 0.48, sizeMul, palette, leanDir, streakAmt);

    /* Alpha-composite front-to-back / back-to-front cleanly */
    vec3 col = vec3(0.0);
    float a = 0.0;

    col = mix(col, l0.rgb, l0.a); a = a + l0.a * (1.0 - a);
    col = mix(col, l1.rgb, l1.a); a = a + l1.a * (1.0 - a);
    col = mix(col, l2.rgb, l2.a); a = a + l2.a * (1.0 - a);
    col = mix(col, l3.rgb, l3.a); a = a + l3.a * (1.0 - a);

    gl_FragColor = vec4(col, clamp(a * opacity, 0.0, 1.0));
}
