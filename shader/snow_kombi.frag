precision highp float;

varying vec2 v_uv;

uniform highp float u_time;
uniform vec2 u_drift;
uniform vec2 u_vel;
uniform float u_aspect;
uniform vec4 u_params;
uniform sampler2D u_atlas;

/* Fast deterministic 3-channel hash on a 32x32 repeating integer lattice */
vec3 hash32(vec2 p) {
    vec2 q = mod(p, 32.0);
    vec3 p3 = fract(vec3(q.xyx) * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yxz + 33.33);
    return fract((p3.xxy + p3.yzz) * p3.zyx);
}

vec3 flakeColor(float palette, float seed, float depth) {
    if (palette < 0.5) {
        return mix(vec3(0.84, 0.93, 1.0), vec3(1.0, 1.0, 1.0), 0.52 + 0.48 * depth);
    }
    if (palette < 1.5) {
        return mix(vec3(0.45, 0.80, 1.0), vec3(0.90, 0.97, 1.0), seed * 0.55 + depth * 0.45);
    }
    if (palette < 2.5) {
        return mix(vec3(1.0, 0.84, 0.56), vec3(1.0, 0.97, 0.90), seed * 0.5 + depth * 0.5);
    }
    if (seed < 0.56) return vec3(0.97, 0.99, 1.0);
    if (seed < 0.70) return vec3(0.42, 0.84, 1.0);
    if (seed < 0.83) return vec3(1.0, 0.84, 0.36);
    if (seed < 0.92) return vec3(1.0, 0.34, 0.38);
    return vec3(0.32, 0.92, 0.58);
}

/* Ultra-lightweight KOMBI GPU snow layer:
 * Zero loops, zero atan/sdSeg, 1 bilinear texture sample from the 2x2 dendritic crystal atlas.
 * Brick-staggered rows + wide random jitter + irrational layer offsets eliminate grid alignment.
 */
vec4 kombiSnowLayer(vec2 uv, float scale, float parallax, float baseFall, float depth,
                    vec2 layerOffset, float density, float sizeMul, float palette) {
    vec2 p = uv * scale + layerOffset;
    p.x -= u_drift.x * parallax;
    p.y -= u_time * baseFall + u_drift.y * parallax;

    /* Brick stagger: shift odd rows by half a cell so flakes never line up vertically */
    float row = floor(p.y);
    p.x += mod(row, 2.0) * 0.5;

    vec2 cell = floor(p);
    vec2 f = fract(p) - 0.5;

    vec3 h = hash32(cell + vec2(depth * 17.0, depth * 29.0));
    if (h.x > density) {
        return vec4(0.0);
    }

    /* Random offset + gentle sway kept safely inside cell so rotated sprites never clip */
    float phase = u_time * (0.85 + h.y * 1.15) + h.z * 6.283185;
    vec2 jitter = vec2(
        (h.y - 0.5) * 0.46 + sin(phase) * 0.055,
        (h.z - 0.5) * 0.46 + cos(phase * 0.71) * 0.035
    );
    vec2 d = f - jitter;

    /* Sprite half-size (kept <= 0.205 so 0.285 + 0.205 = 0.49 < 0.50 cell edge) */
    float sizeRand = 0.65 + 0.65 * h.y;
    float r = clamp((0.125 + 0.055 * depth) * sizeRand * sizeMul, 0.055, 0.205);

    /* Fast rotation-invariant bounding circle reject before cos/sin & texture fetch */
    if (dot(d, d) > r * r) {
        return vec4(0.0);
    }

    /* Per-flake slow tumbling rotation */
    float spinDir = h.y > 0.5 ? 1.0 : -1.0;
    float spin = h.z * 6.283185 + u_time * (0.30 + 0.50 * h.x) * spinDir;
    float cs = cos(spin);
    float sn = sin(spin);
    vec2 q = vec2(d.x * cs - d.y * sn, d.x * sn + d.y * cs) / r;

    if (abs(q.x) > 0.98 || abs(q.y) > 0.98) {
        return vec4(0.0);
    }

    /* Pick 1 of 4 distinct hexagonal crystal sprites in the 2x2 atlas */
    float tileX = step(0.5, fract(h.x * 7.31));
    float tileY = step(0.5, fract(h.z * 11.17));
    vec2 localUv = q * 0.5 + 0.5;
    vec2 atlasUv = (vec2(tileX, tileY) + clamp(localUv, 0.01, 0.99)) * 0.5;

    float shape = texture2D(u_atlas, atlasUv).r;
    float twinkle = 0.86 + 0.14 * sin(u_time * (1.8 + h.x * 2.4) + h.y * 21.0);
    float a = clamp(shape * twinkle * (0.48 + 0.52 * depth), 0.0, 1.0);
    return vec4(flakeColor(palette, h.z, depth), a);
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

    /* 3 lightweight parallax layers (parallax 0.5 / 1.0 / 2.0 wrap mod 32 cleanly) */
    vec4 l0 = kombiSnowLayer(uv, 10.7, 0.5, 0.42, 0.20, vec2( 3.17,  7.43), density * 0.72, sizeMul, palette);
    vec4 l1 = kombiSnowLayer(uv,  7.3, 1.0, 0.72, 0.60, vec2(11.83,  2.19), density * 0.58, sizeMul, palette);
    vec4 l2 = kombiSnowLayer(uv,  4.7, 2.0, 1.12, 1.00, vec2(19.27,  9.53), density * 0.42, sizeMul, palette);

    vec3 col = vec3(0.0);
    float a = 0.0;
    col = mix(col, l0.rgb, l0.a); a = a + l0.a * (1.0 - a);
    col = mix(col, l1.rgb, l1.a); a = a + l1.a * (1.0 - a);
    col = mix(col, l2.rgb, l2.a); a = a + l2.a * (1.0 - a);

    float finalA = clamp(a * opacity, 0.0, 1.0);
    if (finalA <= 0.004) discard;
    /* col is premultiplied by now; straight alpha out, as cluster-render's 'alpha' blend expects */
    gl_FragColor = vec4(col / a, finalA);
}
