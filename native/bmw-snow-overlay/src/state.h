/* SPDX-License-Identifier: GPL-3.0-or-later */
#ifndef BMW_SNOW_STATE_H
#define BMW_SNOW_STATE_H

#include <stddef.h>
#include <stdint.h>

/* Fall speed of calm snow: BASE_FALL_Y in apps/bmw_snow/src/physics.js, built into the shader's layers */
#define SNOW_BASE_FALL 0.8f

typedef struct snow_state {
    int enabled;        /* 0 or 1 */
    float density;      /* 0.15 .. 1.0 */
    float size;         /* 0.5 .. 1.6 */
    float opacity;      /* 0.0 .. 1.0 */
    int palette;        /* 0 white, 1 ice, 2 warm, 3 holiday */
    float drift_x;      /* integrated lateral drift (wraps mod 64.0) */
    float drift_y;      /* integrated vertical boost drift (wraps mod 64.0) */
    float vel_x;        /* instantaneous lateral wind velocity */
    float vel_y;        /* instantaneous fall velocity */
    float silent_s;     /* seconds since the app last sent a velocity */
} snow_state;

void snow_state_defaults(snow_state *st);
/* Moves the snow on by dt_s seconds at its current velocity. */
void snow_state_advance(snow_state *st, float dt_s);
/* Shader time in seconds: uptime wrapped hourly, exact however long the uptime. */
float snow_clock_s(uint64_t uptime_us);
int snow_state_apply_json(snow_state *st, const char *json, int *persist_dirty, int *wants_status);
int snow_state_format_json(const snow_state *st, int visible, int yielding, float fps, char *buf, size_t cap);
int snow_state_load_file(snow_state *st, const char *path);
int snow_state_save_file(const snow_state *st, const char *path);

#endif
