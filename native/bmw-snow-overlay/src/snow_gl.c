/* SPDX-License-Identifier: GPL-3.0-or-later */
#include <GLES2/gl2.h>
#include <stdio.h>
#include "snow_gl.h"
#include "snow_frag.h"

static GLuint prog;
static GLint a_pos = -1;
static GLint u_time = -1;
static GLint u_drift = -1;
static GLint u_vel = -1;
static GLint u_aspect = -1;
static GLint u_params = -1;

static const char *VERT_SRC =
    "attribute vec2 a_position;\n"
    "varying vec2 v_uv;\n"
    "void main() {\n"
    "    /* v_uv: (0,0) top-left, (1,1) bottom-right (matches cluster-render) */\n"
    "    v_uv = vec2(a_position.x * 0.5 + 0.5, 0.5 - a_position.y * 0.5);\n"
    "    gl_Position = vec4(a_position, 0.0, 1.0);\n"
    "}\n";

static const GLfloat QUAD_VERTS[8] = {
    -1.0f, -1.0f,
     1.0f, -1.0f,
    -1.0f,  1.0f,
     1.0f,  1.0f
};

static GLuint compile_shader(GLenum type, const char *src) {
    GLuint s = glCreateShader(type);
    glShaderSource(s, 1, &src, NULL);
    glCompileShader(s);
    GLint ok = 0;
    glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        char log[1024];
        glGetShaderInfoLog(s, sizeof log, NULL, log);
        fprintf(stderr, "[bmw-snow-overlay] shader compile failed (%s): %s\n",
                type == GL_VERTEX_SHADER ? "vs" : "fs", log);
        glDeleteShader(s);
        return 0;
    }
    return s;
}

int snow_gl_init(void) {
    GLuint vs = compile_shader(GL_VERTEX_SHADER, VERT_SRC);
    GLuint fs = compile_shader(GL_FRAGMENT_SHADER, SNOW_FRAG_SRC);
    if (!vs || !fs) {
        if (vs) glDeleteShader(vs);
        if (fs) glDeleteShader(fs);
        return -1;
    }

    prog = glCreateProgram();
    glAttachShader(prog, vs);
    glAttachShader(prog, fs);
    glLinkProgram(prog);
    glDeleteShader(vs);
    glDeleteShader(fs);

    GLint ok = 0;
    glGetProgramiv(prog, GL_LINK_STATUS, &ok);
    if (!ok) {
        char log[1024];
        glGetProgramInfoLog(prog, sizeof log, NULL, log);
        fprintf(stderr, "[bmw-snow-overlay] shader link failed: %s\n", log);
        glDeleteProgram(prog);
        prog = 0;
        return -1;
    }

    a_pos = glGetAttribLocation(prog, "a_position");
    u_time = glGetUniformLocation(prog, "u_time");
    u_drift = glGetUniformLocation(prog, "u_drift");
    u_vel = glGetUniformLocation(prog, "u_vel");
    u_aspect = glGetUniformLocation(prog, "u_aspect");
    u_params = glGetUniformLocation(prog, "u_params");
    return 0;
}

void snow_gl_shutdown(void) {
    if (prog) {
        glDeleteProgram(prog);
        prog = 0;
    }
}

void snow_gl_draw(int w, int h, float time_s, const snow_state *st) {
    glViewport(0, 0, w, h);
    glClearColor(0.0f, 0.0f, 0.0f, 0.0f);
    glClear(GL_COLOR_BUFFER_BIT);

    if (!prog || !st->enabled || st->opacity <= 0.005f || st->density <= 0.005f) {
        return;
    }

    /* Straight-alpha shader drawn onto cleared (0,0,0,0) framebuffer with
     * SRC_ALPHA / ONE yields exact premultiplied alpha for Wayland/Winston. */
    glEnable(GL_BLEND);
    glBlendFuncSeparate(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA, GL_ONE, GL_ONE_MINUS_SRC_ALPHA);

    glUseProgram(prog);
    if (u_time >= 0) glUniform1f(u_time, time_s);
    if (u_drift >= 0) glUniform2f(u_drift, st->drift_x, st->drift_y);
    if (u_vel >= 0) glUniform2f(u_vel, st->vel_x, st->vel_y);
    if (u_aspect >= 0) glUniform1f(u_aspect, h > 0 ? (float)w / (float)h : 2.6667f);
    if (u_params >= 0) glUniform4f(u_params, st->density, st->size, st->opacity, (float)st->palette);

    glEnableVertexAttribArray((GLuint)a_pos);
    glVertexAttribPointer((GLuint)a_pos, 2, GL_FLOAT, GL_FALSE, 0, QUAD_VERTS);
    glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
    glDisableVertexAttribArray((GLuint)a_pos);
    glDisable(GL_BLEND);
}
