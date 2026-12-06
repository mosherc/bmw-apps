/* SPDX-License-Identifier: GPL-3.0-or-later */
#ifndef BMW_SNOW_RELIST_H
#define BMW_SNOW_RELIST_H

#include <stdint.h>

/* Adds an existing IVI layer onto the centre screen through a short-lived
 * Wayland connection so the layer stays owned by the compositor scene. */
int relist_put(const char *display, uint32_t screen_id, uint32_t layer_id, int w, int h);

#endif
