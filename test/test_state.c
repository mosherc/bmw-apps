/* SPDX-License-Identifier: GPL-3.0-or-later */
#include <assert.h>
#include <math.h>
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
        "\"driftX\":-5.25,\"driftY\":130.5,\"velX\":2.1,\"velY\":1.4}";
    assert(snow_state_apply_json(&st, msg, &dirty, &wants_status) == 0);
    assert(dirty == 1);
    assert(wants_status == 0);
    assert(approx(st.density, 0.90f));
    assert(approx(st.size, 1.35f));
    assert(approx(st.opacity, 0.80f));
    assert(st.palette == 3);
    /* Wrapped seamlessly mod 64.0 */
    assert(approx(st.drift_x, 58.75f));
    assert(approx(st.drift_y, 2.5f));
    assert(approx(st.vel_x, 2.1f));
    assert(approx(st.vel_y, 1.4f));

    /* Drift-only updates should NOT mark disk persistence dirty */
    assert(snow_state_apply_json(&st, "{\"driftX\":1.5,\"velX\":-1.2}", &dirty, &wants_status) == 0);
    assert(dirty == 0);
    assert(approx(st.drift_x, 1.5f));
    assert(approx(st.vel_x, -1.2f));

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
