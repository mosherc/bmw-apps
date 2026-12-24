// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

/**
 * Drives transparent GLSL snowfall effect layers on the BMW digital instrument
 * cluster (`panel` 1920x720 or `map` 1088x480) and windshield HUD (`hud` 800x480)
 * via robertnisipeanu's shared `cluster-render` daemon.
 */

const EventEmitter = require('events');
const { ClusterRender } = require('./cluster_render_client.js');
const { SNOW_KOMBI_FRAG_SRC } = require('./snow_shader.js');
const { ATLAS_SIZE, buildFlakeAtlas } = require('./flake_atlas.js');
const { visualParams, isParked, hudOpacityFor } = require('./settings.js');

const DEFAULT_SIZES = {
    panel: { w: 1920, h: 720 },
    map: { w: 1088, h: 480 },
    hud: { w: 800, h: 480 },
};
const SCREENS = ['cluster', 'hud'];
const TIME_FPS = 30;

class ClusterSnow extends EventEmitter {
    constructor(opts) {
        super();
        const o = opts || {};
        this._log = o.log || { info: function () {}, warn: function () {} };
        this._cr = o.client || new ClusterRender('bmw_snow', o.socketPath);
        this._sizes = Object.assign({}, DEFAULT_SIZES);
        this._layers = { cluster: null, hud: null };   /* screen -> { ref, target, size, sent } */
        this._states = { cluster: 'off', hud: 'off' };
        this._assets = {};
        this._parked = false;
        this.connected = false;

        /* The client makes every layer, asset and uniform again itself when it reconnects */
        this._cr.on('ready', () => {
            this.connected = true;
            this._updateTargetSizes(this._cr.targets);
            SCREENS.forEach((screen) => { this._states[screen] = this._layers[screen] ? 'waiting' : 'off'; });
            this._log.info('bmw_snow: cluster-render ready');
            this.emit('change');
        });

        this._cr.on('disconnected', () => {
            this.connected = false;
            SCREENS.forEach((screen) => { this._states[screen] = 'disconnected'; });
            this._log.warn('bmw_snow: cluster-render connection lost');
            this.emit('change');
        });

        this._cr.on('layer', (ref, state, reason) => {
            const screen = SCREENS.find((s) => this._layers[s] && this._layers[s].ref === ref);
            if (!screen) return;
            this._states[screen] = state;
            if (state === 'error') this._log.warn('bmw_snow: ' + screen + ' layer error: ' + reason);
            this.emit('change');
        });

        this._cr.on('refused', (op, ref, reason) => {
            this._log.warn('bmw_snow: cluster-render refused ' + op + ' (ref ' + ref + '): ' + reason);
        });

        this._cr.on('quarantine', (reason) => {
            this._log.warn('bmw_snow: cluster-render quarantine: ' + (reason || 'cleared'));
        });
    }

    get clusterState() { return this._states.cluster; }
    get hudState() { return this._states.hud; }

    connect() {
        this._cr.connect();
    }

    close() {
        SCREENS.forEach((screen) => this._drop(screen));
        this._cr.close();
    }

    _ensureAtlas(target) {
        if (!this._assets[target]) {
            const ref = this._cr.asset({
                target: target,
                format: 'r8',
                w: ATLAS_SIZE,
                h: ATLAS_SIZE,
                sampling: 'bilinear',
                wrap: 'clamp',
            });
            if (ref) this._cr.pixels(ref, null, buildFlakeAtlas());
            this._assets[target] = ref;
        }
        return this._assets[target];
    }

    /* targets: the sizes in the service's hello, "map:1088x480,panel:1920x720,hud:480x240" */
    _updateTargetSizes(targets) {
        String(targets || '').split(',').forEach((entry) => {
            const m = /^(\w+):(\d+)x(\d+)$/.exec(entry);
            if (m) this._sizes[m[1]] = { w: Number(m[2]), h: Number(m[3]) };
        });
        SCREENS.map((screen) => this._layers[screen]).filter(Boolean).forEach((layer) => {
            const size = this._sizes[layer.target];
            if (size.w === layer.size.w && size.h === layer.size.h) return;
            layer.size = size;
            this._cr.set(layer.ref, { w: size.w, h: size.h });
            this._pushAspect(layer);
        });
    }

    _drop(screen) {
        if (!this._layers[screen]) return;
        this._cr.drop(this._layers[screen].ref);
        this._layers[screen] = null;
        this._states[screen] = 'off';
    }

    _ensureLayer(screen, target) {
        const current = this._layers[screen];
        if (current && current.target === target) return current;
        this._drop(screen);

        const size = this._sizes[target];
        const atlasRef = this._ensureAtlas(target);
        const ref = this._cr.effect({
            target: target,
            klass: 'overlay',
            z: 500,
            x: 0,
            y: 0,
            w: size.w,
            h: size.h,
            fs: SNOW_KOMBI_FRAG_SRC,
            time_fps: TIME_FPS,
            blend: 'alpha',
            contend: false,
            guide_hold: false,
            yield: true,
            visible: true,
        });
        if (atlasRef) this._cr.bind(ref, 'u_atlas', atlasRef);
        const layer = { ref: ref, target: target, size: size, sent: {} };
        this._layers[screen] = layer;
        this._pushAspect(layer);
        return layer;
    }

    _pushAspect(layer) {
        this._pushUniform(layer, 'u_aspect', [layer.size.w / layer.size.h]);
    }

    _pushUniform(layer, name, values) {
        const key = values.join(' ');
        if (layer.sent[name] === key) return;
        layer.sent[name] = key;
        this._cr.uniform(layer.ref, name, values);
    }

    _draw(screen, target, phys, look) {
        const layer = this._ensureLayer(screen, target);
        this._pushUniform(layer, 'u_drift', [phys.driftX, phys.driftY]);
        this._pushUniform(layer, 'u_params', [look.density, look.size, look.opacity, look.paletteIndex]);
    }

    apply(cfg, phys, isNight) {
        const vp = visualParams(cfg);

        if (cfg.enabled && cfg.clusterMode !== 'off') {
            this._draw('cluster', cfg.clusterMode, phys, vp);
        } else {
            this._drop('cluster');
        }

        this._parked = isParked(phys.speedKmh, this._parked);
        const hudOpacity = hudOpacityFor(cfg, this._parked, isNight);
        if (hudOpacity > 0.005) {
            /* Keep HUD snowflakes slightly sparser for crisp road visibility */
            this._draw('hud', 'hud', phys, {
                density: vp.density * 0.72,
                size: vp.size * 0.92,
                opacity: hudOpacity,
                paletteIndex: vp.paletteIndex,
            });
        } else {
            this._drop('hud');
        }
    }
}

module.exports = {
    ClusterSnow,
};
