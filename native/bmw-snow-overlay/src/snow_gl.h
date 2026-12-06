/* SPDX-License-Identifier: GPL-3.0-or-later */
#ifndef BMW_SNOW_GL_H
#define BMW_SNOW_GL_H

#include "state.h"

int snow_gl_init(void);
void snow_gl_shutdown(void);
void snow_gl_draw(int w, int h, float time_s, const snow_state *st);

#endif
