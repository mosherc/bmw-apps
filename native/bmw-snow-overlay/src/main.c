/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * bmw-snow-overlay: click-through transparent 60 fps GLES2 snowfall overlay
 * for BMW iDrive 7 (MGU) centre display on Winston (wayland-0).
 *
 * Safety properties:
 *  - Empty Wayland input region: 100% click-through to BMW HMI and CarPlay.
 *  - Watches BMW camera/video yield surfaces (0x197, 0x198, 0x19d, 0x19f)
 *    and hides immediately whenever the reversing/PDC camera is visible.
 *  - Zero GPU/CPU rendering while disabled or yielded.
 *  - Unique IVI IDs (0x534e4f00 / 0x534e4f01), never colliding with mgu-render.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include <EGL/egl.h>
#include <GLES2/gl2.h>
#include <wayland-client.h>
#include <wayland-egl.h>

#include "ivi-application-client-protocol.h"
#include "ivi-controller-client-protocol.h"
#include "relist.h"
#include "snow_gl.h"
#include "state.h"

#define WAYLAND_DISPLAY_NAME "wayland-0"
#define DEFAULT_SOCKET_PATH  "/run/bmw-snow/snow.sock"
#define DEFAULT_STATE_PATH   "/var/opt/bmw-snow-overlay/state.json"

/* Unique "SNO" IVI IDs (mgu-render uses 0x4d52xxxx, community renderers 0x4d47xxxx) */
#define SNOW_LAYER_ID 0x534e4f00u
#define SNOW_SURF_ID  0x534e4f01u

#define MAX_CLIENTS   8
#define MAX_YIELD     8
#define DROP_WIN_US   10000000ull
#define DROP_MAX      8
#define MAX_FRAME_S   0.1f /* after a pause the snow carries on rather than jumping ahead */

static const uint32_t YIELD_IDS[] = { 0x197u, 0x198u, 0x19du, 0x19fu };
static const int N_YIELD_IDS = (int)(sizeof(YIELD_IDS) / sizeof(YIELD_IDS[0]));

static volatile sig_atomic_t stop_req;
static void on_sig(int s) { (void)s; stop_req = 1; }

static uint64_t now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000ull + (uint64_t)(ts.tv_nsec / 1000);
}

/* ---------------- Wayland / EGL / IVI state ---------------- */
static struct wl_display *dpy;
static struct wl_compositor *comp;
static struct ivi_application *iapp;
static struct ivi_controller *ictl;
static int noutputs;
static int screen_w = 1920, screen_h = 720;

static EGLDisplay edpy = EGL_NO_DISPLAY;
static EGLConfig ecfg;
static EGLContext ectx = EGL_NO_CONTEXT;
static EGLSurface esurf = EGL_NO_SURFACE;

static struct wl_surface *ws;
static struct ivi_surface *isurf;
static struct wl_egl_window *ewin;
static struct ivi_controller_surface *csurf;
static struct ivi_controller_layer *clayer;
static struct wl_callback *frame_cb;

static int listed = 0;
static int shown_on = 0;
static int yielding = 0;
static uint64_t drop_window_t = 0;
static int drop_count = 0;
static uint64_t relist_at = 0; /* when to try putting the layer on screen again; 0: not due */

static struct {
    uint32_t id;
    struct ivi_controller_surface *s;
    int visible;
    int w, h;
} ysurfs[MAX_YIELD];
static int nysurfs = 0;

static snow_state state;
static const char *state_path = DEFAULT_STATE_PATH;
static const char *sock_path = DEFAULT_SOCKET_PATH;
static uint64_t t_boot_us = 0;
static uint64_t last_frame_us = 0;
static uint64_t fps_window_t = 0;
static int fps_frames = 0;
static float current_fps = 0.0f;

static void apply_visibility(void);
static void schedule_frame(void);

static int is_idrive8(void) {
    return screen_w == 2880 && screen_h == 960;
}

/* Puts the layer on the centre screen, or leaves it to the main loop to try later. */
static void relist_layer(void) {
    int ok = relist_put(WAYLAND_DISPLAY_NAME, 0, SNOW_LAYER_ID, screen_w, screen_h) == 0;
    relist_at = ok ? 0 : now_us() + DROP_WIN_US;
}

/* ---------------- Yield surface monitoring (reversing camera / video) ---------------- */
static void y_recompute(uint32_t changed_id) {
    int any = 0;
    for (int i = 0; i < nysurfs; i++) {
        if (ysurfs[i].visible && (!is_idrive8() || (ysurfs[i].w > 0 && ysurfs[i].h > 0))) {
            any = 1;
            break;
        }
    }
    if (any != yielding) {
        yielding = any;
        fprintf(stderr, "[bmw-snow-overlay] yield surface 0x%x -> %s\n",
                changed_id, any ? "hiding snow (camera/video active)" : "resuming snow");
        apply_visibility();
    }
}

static void y_vis(void *d, struct ivi_controller_surface *s, int32_t v) {
    (void)s;
    int i = (int)(intptr_t)d;
    ysurfs[i].visible = (v != 0);
    y_recompute(ysurfs[i].id);
}
static void y_op(void *d, struct ivi_controller_surface *s, wl_fixed_t o) { (void)d; (void)s; (void)o; }
static void y_rect(void *d, struct ivi_controller_surface *s, int32_t x, int32_t y, int32_t w, int32_t h) {
    (void)d; (void)s; (void)x; (void)y; (void)w; (void)h;
}
static void y_cfg(void *d, struct ivi_controller_surface *s, int32_t w, int32_t h) {
    (void)s;
    int i = (int)(intptr_t)d;
    ysurfs[i].w = w;
    ysurfs[i].h = h;
    y_recompute(ysurfs[i].id);
}
static void y_int(void *d, struct ivi_controller_surface *s, int32_t v) { (void)d; (void)s; (void)v; }
static void y_layer(void *d, struct ivi_controller_surface *s, struct ivi_controller_layer *l) { (void)d; (void)s; (void)l; }
static void y_stats(void *d, struct ivi_controller_surface *s, uint32_t a, uint32_t b, uint32_t c, uint32_t p, const char *n) {
    (void)d; (void)s; (void)a; (void)b; (void)c; (void)p; (void)n;
}
static void y_destroyed(void *d, struct ivi_controller_surface *s) {
    int i = (int)(intptr_t)d;
    wl_proxy_destroy((struct wl_proxy *)s);
    ysurfs[i].s = NULL;
    ysurfs[i].w = 0;
    ysurfs[i].h = 0;
    ysurfs[i].visible = 0;
    y_recompute(ysurfs[i].id);
}

static const struct ivi_controller_surface_listener yield_listener = {
    y_vis, y_op, y_rect, y_rect, y_cfg, y_int, y_int, y_layer, y_stats, y_destroyed, y_int
};

/* ---------------- IVI controller & layer listeners ---------------- */
static void c_screen(void *d, struct ivi_controller *c, uint32_t id, struct ivi_controller_screen *s) {
    (void)d; (void)c; (void)id; (void)s;
}
static void c_layer(void *d, struct ivi_controller *c, uint32_t id) { (void)d; (void)c; (void)id; }
static void c_surface(void *d, struct ivi_controller *c, uint32_t id) {
    (void)d;
    for (int i = 0; i < N_YIELD_IDS; i++) {
        if (YIELD_IDS[i] != id) continue;
        int k = 0;
        while (k < nysurfs && ysurfs[k].id != id) k++;
        if (k == nysurfs) {
            if (nysurfs >= MAX_YIELD) return;
            nysurfs++;
        }
        if (ysurfs[k].s) return;
        ysurfs[k].id = id;
        ysurfs[k].visible = 0;
        ysurfs[k].w = ysurfs[k].h = 0;
        ysurfs[k].s = ivi_controller_surface_create(c, id);
        ivi_controller_surface_add_listener(ysurfs[k].s, &yield_listener, (void *)(intptr_t)k);
        return;
    }
}
static void c_error(void *d, struct ivi_controller *c, int32_t oid, int32_t ot, int32_t code, const char *t) {
    (void)d; (void)c;
    fprintf(stderr, "[bmw-snow-overlay] ivi error obj=%d type=%d code=%d: %s\n", oid, ot, code, t ? t : "");
}
static const struct ivi_controller_listener ctl_listener = { c_screen, c_layer, c_surface, c_error };

static void l_vis(void *d, struct ivi_controller_layer *l, int32_t v) { (void)d; (void)l; (void)v; }
static void l_op(void *d, struct ivi_controller_layer *l, wl_fixed_t o) { (void)d; (void)l; (void)o; }
static void l_rect(void *d, struct ivi_controller_layer *l, int32_t x, int32_t y, int32_t w, int32_t h) {
    (void)d; (void)l; (void)x; (void)y; (void)w; (void)h;
}
static void l_cfg(void *d, struct ivi_controller_layer *l, int32_t w, int32_t h) {
    (void)d; (void)l; (void)w; (void)h;
}
static void l_int(void *d, struct ivi_controller_layer *l, int32_t v) { (void)d; (void)l; (void)v; }
static void l_screen(void *d, struct ivi_controller_layer *l, struct wl_output *o) {
    (void)d; (void)l;
    if (o) {
        listed = 1;
        return;
    }
    listed = 0;
    if (shown_on) {
        uint64_t now = now_us();
        if (now - drop_window_t > DROP_WIN_US) {
            drop_window_t = now;
            drop_count = 0;
        }
        if (++drop_count <= DROP_MAX) {
            relist_layer();
        } else {
            fprintf(stderr, "[bmw-snow-overlay] layer dropped repeatedly; pausing relist for 10s\n");
            relist_at = now + DROP_WIN_US;
        }
    }
}
static void l_destroyed(void *d, struct ivi_controller_layer *l) { (void)d; (void)l; listed = 0; }
static const struct ivi_controller_layer_listener layer_listener = {
    .visibility = l_vis,
    .opacity = l_op,
    .source_rectangle = l_rect,
    .destination_rectangle = l_rect,
    .configuration = l_cfg,
    .orientation = l_int,
    .screen = l_screen,
    .destroyed = l_destroyed,
};

/* ---------------- Output & Registry ---------------- */
static void o_geom(void *d, struct wl_output *o, int32_t x, int32_t y, int32_t pw, int32_t ph,
                   int32_t sp, const char *mk, const char *md, int32_t t) {
    (void)d; (void)o; (void)x; (void)y; (void)pw; (void)ph; (void)sp; (void)mk; (void)md; (void)t;
}
static void o_mode(void *d, struct wl_output *o, uint32_t flags, int32_t w, int32_t h, int32_t r) {
    (void)o; (void)r;
    if ((flags & WL_OUTPUT_MODE_CURRENT) && d == (void *)1) {
        screen_w = w;
        screen_h = h;
        fprintf(stderr, "[bmw-snow-overlay] centre output %dx%d\n", w, h);
    }
}
static void o_done(void *d, struct wl_output *o) { (void)d; (void)o; }
static void o_scale(void *d, struct wl_output *o, int32_t f) { (void)d; (void)o; (void)f; }
static const struct wl_output_listener out_listener = { o_geom, o_mode, o_done, o_scale };

static void reg_global(void *d, struct wl_registry *r, uint32_t name, const char *iface, uint32_t ver) {
    (void)d;
    if (!strcmp(iface, "wl_compositor")) {
        comp = (struct wl_compositor *)wl_registry_bind(r, name, &wl_compositor_interface, 1);
    } else if (!strcmp(iface, "ivi_application")) {
        iapp = (struct ivi_application *)wl_registry_bind(r, name, &ivi_application_interface, 1);
    } else if (!strcmp(iface, "ivi_controller")) {
        ictl = (struct ivi_controller *)wl_registry_bind(r, name, &ivi_controller_interface, 1);
        ivi_controller_add_listener(ictl, &ctl_listener, NULL);
    } else if (!strcmp(iface, "wl_output")) {
        struct wl_output *o = (struct wl_output *)wl_registry_bind(r, name, &wl_output_interface, ver < 2 ? ver : 2);
        wl_output_add_listener(o, &out_listener, (void *)(intptr_t)(++noutputs));
    }
}
static void reg_remove(void *d, struct wl_registry *r, uint32_t n) { (void)d; (void)r; (void)n; }
static const struct wl_registry_listener reg_listener = { reg_global, reg_remove };

/* ---------------- Rendering loop ---------------- */
static void render_frame(void) {
    if (!shown_on || esurf == EGL_NO_SURFACE) return;

    uint64_t now = now_us();
    float dt_s = (float)(now - last_frame_us) * 1e-6f;
    last_frame_us = now;
    snow_state_advance(&state, dt_s < MAX_FRAME_S ? dt_s : MAX_FRAME_S);

    eglMakeCurrent(edpy, esurf, esurf, ectx);
    snow_gl_draw(screen_w, screen_h, snow_clock_s(now - t_boot_us), &state);
    schedule_frame();
    eglSwapBuffers(edpy, esurf);

    fps_frames++;
    if (now - fps_window_t >= 1000000ull) {
        current_fps = (float)fps_frames * 1e6f / (float)(now - fps_window_t);
        fps_frames = 0;
        fps_window_t = now;
    }
}

static void on_frame_done(void *d, struct wl_callback *cb, uint32_t t) {
    (void)d; (void)t;
    wl_callback_destroy(cb);
    if (frame_cb == cb) frame_cb = NULL;
    if (shown_on) render_frame();
}
static const struct wl_callback_listener frame_listener = { on_frame_done };

static void schedule_frame(void) {
    if (frame_cb) {
        wl_callback_destroy(frame_cb);
        frame_cb = NULL;
    }
    frame_cb = wl_surface_frame(ws);
    wl_callback_add_listener(frame_cb, &frame_listener, NULL);
}

static void apply_visibility(void) {
    int want = (state.enabled && !yielding && state.opacity > 0.005f && state.density > 0.005f) ? 1 : 0;
    if (want == shown_on) return;
    shown_on = want;

    if (!csurf || !clayer || !ictl) return;

    if (want) {
        if (!listed) {
            relist_layer();
        }
        ivi_controller_surface_set_visibility(csurf, 1);
        ivi_controller_layer_set_visibility(clayer, 1);
        ivi_controller_commit_changes(ictl);
        wl_display_flush(dpy);
        fps_window_t = now_us();
        fps_frames = 0;
        render_frame();
    } else {
        if (frame_cb) {
            wl_callback_destroy(frame_cb);
            frame_cb = NULL;
        }
        ivi_controller_surface_set_visibility(csurf, 0);
        ivi_controller_layer_set_visibility(clayer, 0);
        ivi_controller_commit_changes(ictl);
        wl_display_flush(dpy);
        current_fps = 0.0f;
    }
}

/* ---------------- Wayland + EGL initialization ---------------- */
static int init_wayland_egl(void) {
    dpy = wl_display_connect(WAYLAND_DISPLAY_NAME);
    if (!dpy) {
        fprintf(stderr, "[bmw-snow-overlay] wl_display_connect(%s) failed: %s\n",
                WAYLAND_DISPLAY_NAME, strerror(errno));
        return -1;
    }
    struct wl_registry *reg = wl_display_get_registry(dpy);
    wl_registry_add_listener(reg, &reg_listener, NULL);
    wl_display_roundtrip(dpy);
    wl_display_roundtrip(dpy);
    wl_registry_destroy(reg);

    if (!comp || !iapp || !ictl) {
        fprintf(stderr, "[bmw-snow-overlay] missing Wayland globals (comp=%p iapp=%p ictl=%p)\n",
                (void *)comp, (void *)iapp, (void *)ictl);
        return -1;
    }

    edpy = eglGetDisplay((EGLNativeDisplayType)dpy);
    if (edpy == EGL_NO_DISPLAY || !eglInitialize(edpy, NULL, NULL)) {
        fprintf(stderr, "[bmw-snow-overlay] eglInitialize failed 0x%x\n", eglGetError());
        return -1;
    }
    eglBindAPI(EGL_OPENGL_ES_API);
    EGLint attr[] = {
        EGL_SURFACE_TYPE, EGL_WINDOW_BIT,
        EGL_RED_SIZE, 8,
        EGL_GREEN_SIZE, 8,
        EGL_BLUE_SIZE, 8,
        EGL_ALPHA_SIZE, 8,
        EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
        EGL_NONE
    };
    EGLint n = 0;
    if (!eglChooseConfig(edpy, attr, &ecfg, 1, &n) || n < 1) {
        fprintf(stderr, "[bmw-snow-overlay] no RGBA8 GLES2 EGL config\n");
        return -1;
    }
    EGLint cattr[] = { EGL_CONTEXT_CLIENT_VERSION, 2, EGL_NONE };
    ectx = eglCreateContext(edpy, ecfg, EGL_NO_CONTEXT, cattr);
    if (ectx == EGL_NO_CONTEXT) {
        fprintf(stderr, "[bmw-snow-overlay] eglCreateContext failed 0x%x\n", eglGetError());
        return -1;
    }

    /* Create click-through Wayland surface */
    ws = wl_compositor_create_surface(comp);
    struct wl_region *empty = wl_compositor_create_region(comp);
    wl_surface_set_input_region(ws, empty);
    wl_region_destroy(empty);

    isurf = ivi_application_surface_create(iapp, SNOW_SURF_ID, ws);
    ewin = wl_egl_window_create(ws, screen_w, screen_h);
    esurf = eglCreateWindowSurface(edpy, ecfg, (EGLNativeWindowType)ewin, NULL);
    if (esurf == EGL_NO_SURFACE) {
        fprintf(stderr, "[bmw-snow-overlay] eglCreateWindowSurface failed 0x%x\n", eglGetError());
        return -1;
    }

    eglMakeCurrent(edpy, esurf, esurf, ectx);
    eglSwapInterval(edpy, 0);
    if (snow_gl_init() != 0) return -1;

    /* Commit initial transparent buffer so Winston registers the surface */
    glViewport(0, 0, screen_w, screen_h);
    glClearColor(0.0f, 0.0f, 0.0f, 0.0f);
    glClear(GL_COLOR_BUFFER_BIT);
    eglSwapBuffers(edpy, esurf);
    wl_display_roundtrip(dpy);

    /* Configure IVI surface & layer (hidden until apply_visibility turns it on) */
    csurf = ivi_controller_surface_create(ictl, SNOW_SURF_ID);
    ivi_controller_surface_set_source_rectangle(csurf, 0, 0, screen_w, screen_h);
    ivi_controller_surface_set_destination_rectangle(csurf, 0, 0, screen_w, screen_h);
    ivi_controller_surface_set_visibility(csurf, 0);

    clayer = ivi_controller_layer_create(ictl, SNOW_LAYER_ID, screen_w, screen_h);
    ivi_controller_layer_set_source_rectangle(clayer, 0, 0, screen_w, screen_h);
    ivi_controller_layer_set_destination_rectangle(clayer, 0, 0, screen_w, screen_h);
    ivi_controller_layer_set_opacity(clayer, wl_fixed_from_int(1));
    ivi_controller_layer_add_surface(clayer, csurf);
    ivi_controller_layer_set_visibility(clayer, 0);
    ivi_controller_layer_add_listener(clayer, &layer_listener, NULL);
    ivi_controller_commit_changes(ictl);
    wl_display_roundtrip(dpy);

    return 0;
}

static void cleanup_wayland_egl(void) {
    if (frame_cb) { wl_callback_destroy(frame_cb); frame_cb = NULL; }
    if (csurf && clayer && ictl) {
        ivi_controller_surface_set_visibility(csurf, 0);
        ivi_controller_layer_set_visibility(clayer, 0);
        ivi_controller_commit_changes(ictl);
        wl_display_flush(dpy);
    }
    snow_gl_shutdown();
    if (edpy != EGL_NO_DISPLAY) {
        eglMakeCurrent(edpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        if (esurf != EGL_NO_SURFACE) eglDestroySurface(edpy, esurf);
        if (ectx != EGL_NO_CONTEXT) eglDestroyContext(edpy, ectx);
        eglTerminate(edpy);
    }
    if (ewin) wl_egl_window_destroy(ewin);
    if (isurf) ivi_surface_destroy(isurf);
    if (ws) wl_surface_destroy(ws);
    if (clayer) ivi_controller_layer_destroy(clayer, 1);
    if (csurf) wl_proxy_destroy((struct wl_proxy *)csurf);
    if (ictl) wl_proxy_destroy((struct wl_proxy *)ictl);
    if (iapp) wl_proxy_destroy((struct wl_proxy *)iapp);
    if (comp) wl_compositor_destroy(comp);
    if (dpy) wl_display_disconnect(dpy);
}

/* ---------------- Unix IPC socket ---------------- */
typedef struct ipc_client {
    int fd;
    char buf[2048];
    size_t len;
} ipc_client;

static ipc_client clients[MAX_CLIENTS];

static int open_listen_socket(void) {
    /* Systemd socket activation (FD 3) when started by bmw-snow-overlay.socket */
    const char *lf = getenv("LISTEN_FDS");
    if (lf && atoi(lf) >= 1) {
        int fd = 3;
        int flags = fcntl(fd, F_GETFL, 0);
        if (flags >= 0) fcntl(fd, F_SETFL, flags | O_NONBLOCK);
        return fd;
    }

    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof addr);
    addr.sun_family = AF_UNIX;
    strncpy(addr.sun_path, sock_path, sizeof(addr.sun_path) - 1);

    /* Ensure parent directory exists */
    char dir[256];
    strncpy(dir, sock_path, sizeof(dir) - 1);
    dir[sizeof(dir) - 1] = '\0';
    char *slash = strrchr(dir, '/');
    if (slash) {
        *slash = '\0';
        mkdir(dir, 0755);
    }
    unlink(sock_path);

    if (bind(fd, (struct sockaddr *)&addr, sizeof addr) < 0 || listen(fd, 8) < 0) {
        fprintf(stderr, "[bmw-snow-overlay] bind/listen %s failed: %s\n", sock_path, strerror(errno));
        close(fd);
        return -1;
    }
    struct group *gr = getgrnam("tm_oap_app");
    if (gr) {
        if (chown(sock_path, 0, gr->gr_gid) != 0) {
            fprintf(stderr, "[bmw-snow-overlay] chown %s failed: %s\n", sock_path, strerror(errno));
        }
    }
    chmod(sock_path, 0660);
    return fd;
}

static void send_status(int fd) {
    char out[512];
    int n = snow_state_format_json(&state, shown_on, yielding, current_fps, out, sizeof out);
    if (n > 0) {
        ssize_t ignored = send(fd, out, (size_t)n, MSG_DONTWAIT | MSG_NOSIGNAL);
        (void)ignored;
    }
}

static void handle_client_line(int fd, const char *line) {
    int dirty = 0, wants_status = 0;
    if (snow_state_apply_json(&state, line, &dirty, &wants_status) == 0) {
        if (dirty) {
            snow_state_save_file(&state, state_path);
        }
        apply_visibility();
        if (wants_status || dirty) {
            send_status(fd);
        }
    }
}

int main(int argc, char **argv) {
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--socket") && i + 1 < argc) sock_path = argv[++i];
        else if (!strcmp(argv[i], "--state") && i + 1 < argc) state_path = argv[++i];
    }

    signal(SIGINT, on_sig);
    signal(SIGTERM, on_sig);
    signal(SIGPIPE, SIG_IGN);

    t_boot_us = now_us();
    snow_state_defaults(&state);
    if (snow_state_load_file(&state, state_path) == 0) {
        fprintf(stderr, "[bmw-snow-overlay] loaded saved state (enabled=%d palette=%d)\n",
                state.enabled, state.palette);
    }

    int lfd = open_listen_socket();
    if (lfd < 0) return 1;

    if (init_wayland_egl() != 0) {
        close(lfd);
        return 1;
    }

    for (int i = 0; i < MAX_CLIENTS; i++) clients[i].fd = -1;

    apply_visibility();
    fprintf(stderr, "[bmw-snow-overlay] ready on %s (%dx%d, enabled=%d)\n",
            sock_path, screen_w, screen_h, state.enabled);

    int wfd = wl_display_get_fd(dpy);
    while (!stop_req) {
        if (relist_at && now_us() >= relist_at) {
            relist_at = 0;
            if (shown_on && !listed) relist_layer();
        }

        int dispatched = 0;
        while (dispatched >= 0 && wl_display_prepare_read(dpy) != 0) {
            dispatched = wl_display_dispatch_pending(dpy);
        }
        if (dispatched < 0) break;
        wl_display_flush(dpy);

        struct pollfd pfds[2 + MAX_CLIENTS];
        int map[MAX_CLIENTS];
        int nfds = 0;
        pfds[nfds].fd = wfd; pfds[nfds].events = POLLIN; nfds++;
        pfds[nfds].fd = lfd; pfds[nfds].events = POLLIN; nfds++;

        for (int i = 0; i < MAX_CLIENTS; i++) {
            if (clients[i].fd >= 0) {
                map[nfds - 2] = i;
                pfds[nfds].fd = clients[i].fd;
                pfds[nfds].events = POLLIN;
                nfds++;
            }
        }

        int rc = poll(pfds, (nfds_t)nfds, 100);
        if (rc < 0) {
            wl_display_cancel_read(dpy);
            if (errno == EINTR) continue;
            break;
        }

        if (pfds[0].revents & POLLIN) {
            if (wl_display_read_events(dpy) < 0) break;
            if (wl_display_dispatch_pending(dpy) < 0) break;
        } else {
            wl_display_cancel_read(dpy);
            if (pfds[0].revents & (POLLERR | POLLHUP)) break;
        }

        if (pfds[1].revents & POLLIN) {
            int cfd = accept4(lfd, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
            if (cfd >= 0) {
                int slot = -1;
                for (int i = 0; i < MAX_CLIENTS; i++) {
                    if (clients[i].fd < 0) { slot = i; break; }
                }
                if (slot >= 0) {
                    clients[slot].fd = cfd;
                    clients[slot].len = 0;
                    send_status(cfd);
                } else {
                    close(cfd);
                }
            }
        }

        for (int p = 2; p < nfds; p++) {
            if (!(pfds[p].revents & (POLLIN | POLLHUP | POLLERR))) continue;
            int idx = map[p - 2];
            ipc_client *cl = &clients[idx];
            ssize_t n = recv(cl->fd, cl->buf + cl->len, sizeof(cl->buf) - 1 - cl->len, 0);
            if (n <= 0) {
                close(cl->fd);
                cl->fd = -1;
                cl->len = 0;
                continue;
            }
            cl->len += (size_t)n;
            cl->buf[cl->len] = '\0';

            char *line = cl->buf;
            char *nl;
            while ((nl = strchr(line, '\n')) != NULL) {
                *nl = '\0';
                if (nl > line) handle_client_line(cl->fd, line);
                line = nl + 1;
            }
            size_t rem = strlen(line);
            if (rem > 0 && line != cl->buf) memmove(cl->buf, line, rem);
            cl->len = rem;
            if (cl->len >= sizeof(cl->buf) - 2) cl->len = 0; /* guard against oversized line */
        }
    }

    for (int i = 0; i < MAX_CLIENTS; i++) {
        if (clients[i].fd >= 0) close(clients[i].fd);
    }
    close(lfd);
    cleanup_wayland_egl();
    if (!stop_req) {
        fprintf(stderr, "[bmw-snow-overlay] lost the display server; exiting for systemd to restart\n");
        return 1;
    }
    return 0;
}
