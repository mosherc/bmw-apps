/* SPDX-License-Identifier: GPL-3.0-or-later */
#include <assert.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "state.h"

static int approx(float a, float b) {
    return fabsf(a - b) < 0.002f;
}

int main(void) {
    snow_state st;
    snow_state_defaults(&st);
    assert(st.enabled == 1);
    assert(approx(st.density, 0.55f));

    int dirty = 0, wants_status = 0;
    assert(snow_state_apply_json(&st, "{\"op\":\"status\"}", &dirty, &wants_status) == 0);
    assert(dirty == 0);
    assert(wants_status == 1);

    /* Apply visual & G-force physics update */
    const char *msg =
        "{\"enabled\":true,\"density\":0.90,\"size\":1.35,\"opacity\":0.80,\"palette\":3,"
        "\"velX\":2.1,\"velY\":1.4}";
    assert(snow_state_apply_json(&st, msg, &dirty, &wants_status) == 0);
    assert(dirty == 1);
    assert(wants_status == 0);
    assert(approx(st.density, 0.90f));
    assert(approx(st.size, 1.35f));
    assert(approx(st.opacity, 0.80f));
    assert(st.palette == 3);
    assert(approx(st.vel_x, 2.1f));
    assert(approx(st.vel_y, 1.4f));

    /* Every frame moves the snow, not just the 20-30 updates a second from the app */
    snow_state_advance(&st, 0.1f);
    assert(approx(st.drift_x, 0.21f));
    assert(approx(st.drift_y, 0.06f)); /* the shader adds the 0.8 base fall itself */

    /* Motion-only updates should NOT mark disk persistence dirty */
    assert(snow_state_apply_json(&st, "{\"velX\":-1.2}", &dirty, &wants_status) == 0);
    assert(dirty == 0);
    assert(approx(st.vel_x, -1.2f));

    /* Drift wraps seamlessly mod 64.0 */
    snow_state_advance(&st, 0.5f);
    assert(approx(st.drift_x, 63.61f));

    /* Wind dies down when the app stops sending, and picks up again with it */
    for (int i = 0; i < 600; i++) snow_state_advance(&st, 1.0f / 60.0f);
    assert(approx(st.vel_x, 0.0f));
    assert(approx(st.vel_y, 0.8f));
    assert(snow_state_apply_json(&st, "{\"velX\":2.0}", &dirty, &wants_status) == 0);
    for (int i = 0; i < 30; i++) snow_state_advance(&st, 1.0f / 60.0f);
    assert(approx(st.vel_x, 2.0f));

    /* The shader clock keeps its frame steps after days of uptime, and wraps hourly */
    const uint64_t days = 48ull * 3600ull * 1000000ull;
    assert(approx(snow_clock_s(days + 1016667ull) - snow_clock_s(days + 1000000ull), 0.016667f));
    assert(approx(snow_clock_s(3600ull * 1000000ull + 500000ull), 0.5f));

    /* Save & reload persistence */
    const char *tmp = "build/test_state.json";
    assert(snow_state_save_file(&st, tmp) == 0);
    snow_state loaded;
    snow_state_defaults(&loaded);
    assert(snow_state_load_file(&loaded, tmp) == 0);
    assert(loaded.enabled == 1);
    assert(approx(loaded.density, 0.90f));
    assert(loaded.palette == 3);

    /* Status JSON output */
    char out[512];
    int n = snow_state_format_json(&st, 1, 0, 59.8f, out, sizeof out);
    assert(n > 0);
    assert(strstr(out, "\"visible\":true") != NULL);
    assert(strstr(out, "\"yielding\":false") != NULL);
    assert(strstr(out, "\"palette\":3") != NULL);

    remove(tmp);
    printf("test_state.c: ALL PASSED\n");
    return 0;
}
