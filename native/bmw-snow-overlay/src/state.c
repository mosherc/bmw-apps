/* SPDX-License-Identifier: GPL-3.0-or-later */
#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "state.h"

static float clampf(float v, float lo, float hi) {
    if (isnan(v) || isinf(v)) return lo;
    return v < lo ? lo : (v > hi ? hi : v);
}

static float wrap64(float v) {
    if (isnan(v) || isinf(v)) return 0.0f;
    float r = fmodf(v, 64.0f);
    return r < 0.0f ? r + 64.0f : r;
}

void snow_state_defaults(snow_state *st) {
    memset(st, 0, sizeof *st);
    st->enabled = 1;
    st->density = 0.55f;
    st->size = 1.0f;
    st->opacity = 0.85f;
    st->palette = 0;
    st->vel_y = SNOW_BASE_FALL;
}

/* The app sends at least twice a second; past this it is gone, so the wind dies down. */
#define SILENT_AFTER_S 1.5f
#define CALM_TAU_S     0.5f

void snow_state_advance(snow_state *st, float dt_s) {
    st->silent_s += dt_s;
    if (st->silent_s > SILENT_AFTER_S) {
        float k = dt_s / (CALM_TAU_S + dt_s); /* not expf: it needs glibc 2.27, the MGU has 2.22 */
        st->vel_x -= st->vel_x * k;
        st->vel_y += (SNOW_BASE_FALL - st->vel_y) * k;
    }
    st->drift_x = wrap64(st->drift_x + st->vel_x * dt_s);
    st->drift_y = wrap64(st->drift_y + (st->vel_y - SNOW_BASE_FALL) * dt_s);
}

float snow_clock_s(uint64_t uptime_us) {
    return (float)(uptime_us % 3600000000ull) * 1e-6f;
}

/* Minimal flat-JSON key lookup for trusted local Unix-socket messages.
 * Finds `"key":` and returns a pointer right after the colon (skipping whitespace). */
static const char *find_key(const char *json, const char *key) {
    char pat[64];
    int n = snprintf(pat, sizeof pat, "\"%s\"", key);
    if (n <= 0 || (size_t)n >= sizeof pat) return NULL;
    const char *p = json;
    while ((p = strstr(p, pat)) != NULL) {
        const char *q = p + n;
        while (*q && isspace((unsigned char)*q)) q++;
        if (*q == ':') {
            q++;
            while (*q && isspace((unsigned char)*q)) q++;
            return q;
        }
        p += n;
    }
    return NULL;
}

static int read_float(const char *json, const char *key, float *out) {
    const char *v = find_key(json, key);
    if (!v) return 0;
    char *end = NULL;
    float f = strtof(v, &end);
    if (end == v) return 0;
    *out = f;
    return 1;
}

static int read_bool_or_int(const char *json, const char *key, int *out) {
    const char *v = find_key(json, key);
    if (!v) return 0;
    if (!strncmp(v, "true", 4)) { *out = 1; return 1; }
    if (!strncmp(v, "false", 5)) { *out = 0; return 1; }
    char *end = NULL;
    long val = strtol(v, &end, 10);
    if (end == v) return 0;
    *out = (int)val;
    return 1;
}

int snow_state_apply_json(snow_state *st, const char *json, int *persist_dirty, int *wants_status) {
    if (!st || !json) return -1;
    if (persist_dirty) *persist_dirty = 0;
    if (wants_status) *wants_status = 0;

    const char *op = find_key(json, "op");
    if (op && !strncmp(op, "\"status\"", 8)) {
        if (wants_status) *wants_status = 1;
        return 0;
    }

    int dirty = 0, iv = 0;
    float fv = 0.0f;

    if (read_bool_or_int(json, "enabled", &iv)) {
        int ne = iv ? 1 : 0;
        if (ne != st->enabled) { st->enabled = ne; dirty = 1; }
    }
    if (read_float(json, "density", &fv)) {
        float nd = clampf(fv, 0.0f, 1.0f);
        if (fabsf(nd - st->density) > 0.001f) { st->density = nd; dirty = 1; }
    }
    if (read_float(json, "size", &fv)) {
        float ns = clampf(fv, 0.35f, 2.0f);
        if (fabsf(ns - st->size) > 0.001f) { st->size = ns; dirty = 1; }
    }
    if (read_float(json, "opacity", &fv)) {
        float no = clampf(fv, 0.0f, 1.0f);
        if (fabsf(no - st->opacity) > 0.001f) { st->opacity = no; dirty = 1; }
    }
    if (read_bool_or_int(json, "palette", &iv)) {
        int np = iv < 0 ? 0 : (iv > 3 ? 3 : iv);
        if (np != st->palette) { st->palette = np; dirty = 1; }
    }
    if (read_float(json, "velX", &fv)) {
        st->vel_x = clampf(fv, -8.0f, 8.0f);
        st->silent_s = 0.0f;
    }
    if (read_float(json, "velY", &fv)) {
        st->vel_y = clampf(fv, 0.1f, 8.0f);
        st->silent_s = 0.0f;
    }

    if (persist_dirty) *persist_dirty = dirty;
    return 0;
}

int snow_state_format_json(const snow_state *st, int visible, int yielding, float fps, char *buf, size_t cap) {
    return snprintf(buf, cap,
        "{\"ok\":true,\"enabled\":%s,\"visible\":%s,\"yielding\":%s,\"fps\":%.1f,"
        "\"density\":%.3f,\"size\":%.3f,\"opacity\":%.3f,\"palette\":%d,"
        "\"velX\":%.3f,\"velY\":%.3f}\n",
        st->enabled ? "true" : "false",
        visible ? "true" : "false",
        yielding ? "true" : "false",
        fps,
        st->density, st->size, st->opacity, st->palette,
        st->vel_x, st->vel_y);
}

int snow_state_load_file(snow_state *st, const char *path) {
    FILE *f = fopen(path, "rb");
    if (!f) return -1;
    char buf[1024];
    size_t n = fread(buf, 1, sizeof buf - 1, f);
    fclose(f);
    buf[n] = '\0';
    int dirty = 0, status = 0;
    return snow_state_apply_json(st, buf, &dirty, &status);
}

int snow_state_save_file(const snow_state *st, const char *path) {
    char tmp[512];
    int n = snprintf(tmp, sizeof tmp, "%s.tmp", path);
    if (n <= 0 || (size_t)n >= sizeof tmp) return -1;
    FILE *f = fopen(tmp, "wb");
    if (!f) return -1;
    fprintf(f,
        "{\"enabled\":%s,\"density\":%.3f,\"size\":%.3f,\"opacity\":%.3f,\"palette\":%d}\n",
        st->enabled ? "true" : "false",
        st->density, st->size, st->opacity, st->palette);
    if (fclose(f) != 0) {
        remove(tmp);
        return -1;
    }
    return rename(tmp, path);
}
