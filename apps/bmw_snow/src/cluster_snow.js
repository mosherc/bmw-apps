// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

/**
 * Drives transparent GLSL snowfall effect layers on the BMW digital instrument
 * cluster (`panel` 1920x720 or `map` 1088x480) and windshield HUD (`hud` 800x480)
 * via robertnisipeanu's shared `cluster-render` daemon.
 */

const EventEmitter = require('events');
const { ClusterRender } = require('./cluster_render_client.js');
const { SNOW_KOMBI_FRAG_SRC, SNOW_FRAG_SRC } = require('./snow_shader.js');
const { ATLAS_SIZE, buildFlakeAtlas } = require('./flake_atlas.js');
const { visualParams, hudOpacityFor } = require('./settings.js');

const DEFAULT_SIZES = {
    panel: { w: 1920, h: 720 },
    map: { w: 1088, h: 480 },
    hud: { w: 800, h: 480 },
};

class ClusterSnow extends EventEmitter {
    constructor(opts) {
        super();
        const o = opts || {};
        this._log = o.log || { info: function () {}, warn: function () {} };
        this._cr = o.client || new ClusterRender('bmw_snow', o.socketPath);
        this._sizes = Object.assign({}, DEFAULT_SIZES);
        this._clusterRef = null;
        this._clusterTarget = null;
        this._hudRef = null;
        this._assets = {};
        this._atlasPixels = null;
        this._lastCfg = null;
        this._lastPhys = null;
        this._isNight = false;
        this.connected = false;
        this.clusterState = 'off';
        this.hudState = 'off';

        this._cr.on('ready', (hello) => {
            this.connected = true;
            this._updateTargetSizes(hello);
            this._log.info('bmw_snow: cluster-render ready');
            /* Re-upload 64 KB r8 crystal atlas for any existing target assets after reconnect */
            Object.keys(this._assets).forEach((t) => {
                const aref = this._assets[t];
                if (aref) this._cr.pixels(aref, null, this._getAtlas());
            });
            if (this._lastCfg) {
                this.apply(this._lastCfg, this._lastPhys, this._isNight);
            }
            this.emit('change');
        });

        this._cr.on('close', () => {
            this.connected = false;
            this.clusterState = 'disconnected';
            this.hudState = 'disconnected';
            this.emit('change');
        });

        this._cr.on('layer', (ref, state) => {
            if (ref === this._clusterRef) {
                this.clusterState = state;
                this.emit('change');
            } else if (ref === this._hudRef) {
                this.hudState = state;
                this.emit('change');
            }
        });

        this._cr.on('error', (err) => {
            this._log.warn('bmw_snow cluster-render error: ' + (err && (err.message || err)));
        });

        this._cr.on('quarantine', (reason) => {
            this._log.warn('bmw_snow cluster-render quarantine: ' + (reason || 'cleared'));
        });
    }

    _getAtlas() {
        if (!this._atlasPixels) {
            this._atlasPixels = buildFlakeAtlas();
        }
        return this._atlasPixels;
    }

    _ensureAtlas(target) {
        if (this._assets[target]) return this._assets[target];
        const aref = this._cr.asset({
            target: target,
            format: 'r8',
            w: ATLAS_SIZE,
            h: ATLAS_SIZE,
            sampling: 'bilinear',
            wrap: 'clamp',
        });
        if (aref) {
            this._assets[target] = aref;
            this._cr.pixels(aref, null, this._getAtlas());
        }
        return aref;
    }

    connect() {
        this._cr.connect();
    }

    close() {
        this._dropCluster();
        this._dropHud();
        this._cr.close();
    }

    _updateTargetSizes(hello) {
        if (!hello || typeof hello !== 'object') return;
        /* Parse optional target sizes announced in hello (e.g. hud:480x240) */
        ['panel', 'map', 'hud'].forEach((name) => {
            const v = hello[name];
            if (typeof v === 'string') {
                const m = /^(\d+)x(\d+)$/.exec(v);
                if (m) {
                    this._sizes[name] = { w: Number(m[1]), h: Number(m[2]) };
                }
            }
        });
    }

    _dropCluster() {
        if (this._clusterRef !== null) {
            this._cr.drop(this._clusterRef);
            this._clusterRef = null;
            this._clusterTarget = null;
            this.clusterState = 'off';
        }
    }

    _dropHud() {
        if (this._hudRef !== null) {
            this._cr.drop(this._hudRef);
            this._hudRef = null;
            this.hudState = 'off';
        }
    }

    _ensureClusterLayer(target) {
        if (this._clusterRef !== null && this._clusterTarget === target) return;
        this._dropCluster();
        const sz = this._sizes[target] || DEFAULT_SIZES[target];
        const atlasRef = this._ensureAtlas(target);
        this._clusterTarget = target;
        this._clusterRef = this._cr.effect({
            target: target,
            klass: 'overlay',
            z: 500,
            x: 0,
            y: 0,
            w: sz.w,
            h: sz.h,
            fs: SNOW_KOMBI_FRAG_SRC || SNOW_FRAG_SRC,
            time: true,
            blend: 'alpha',
            contend: false,
            guide_hold: false,
            yield: true,
            visible: true,
        });
        if (atlasRef) this._cr.bind(this._clusterRef, 'u_atlas', atlasRef);
        this._cr.uniform(this._clusterRef, 'u_aspect', sz.w / sz.h, { type: 'float' });
    }

    _ensureHudLayer() {
        if (this._hudRef !== null) return;
        const sz = this._sizes.hud || DEFAULT_SIZES.hud;
        const atlasRef = this._ensureAtlas('hud');
        this._hudRef = this._cr.effect({
            target: 'hud',
            klass: 'overlay',
            z: 500,
            x: 0,
            y: 0,
            w: sz.w,
            h: sz.h,
            fs: SNOW_KOMBI_FRAG_SRC || SNOW_FRAG_SRC,
            time: true,
            blend: 'alpha',
            contend: false,
            yield: true,
            visible: true,
        });
        if (atlasRef) this._cr.bind(this._hudRef, 'u_atlas', atlasRef);
        this._cr.uniform(this._hudRef, 'u_aspect', sz.w / sz.h, { type: 'float' });
    }

    _pushUniforms(ref, phys, vp, opacityOverride) {
        const p = phys || { driftX: 0, driftY: 0, velX: 0, velY: 0.8 };
        const op = opacityOverride !== undefined ? opacityOverride : vp.opacity;
        this._cr.uniform(ref, 'u_drift', [p.driftX, p.driftY], { type: 'vec2' });
        this._cr.uniform(ref, 'u_vel', [p.velX, p.velY], { type: 'vec2' });
        this._cr.uniform(ref, 'u_params', [vp.density, vp.size, op, vp.paletteIndex], { type: 'vec4' });
    }

    apply(cfg, phys, isNight) {
        this._lastCfg = cfg;
        this._lastPhys = phys;
        this._isNight = !!isNight;

        const vp = visualParams(cfg);
        const speedKmh = phys ? phys.speedKmh : 0;

        /* Instrument cluster target (`panel` or `map`) */
        if (cfg.enabled && cfg.clusterMode !== 'off') {
            this._ensureClusterLayer(cfg.clusterMode);
            this._pushUniforms(this._clusterRef, phys, vp, vp.opacity);
        } else {
            this._dropCluster();
        }

        /* Windshield HUD target (`hud`) */
        const hudOp = hudOpacityFor(cfg, speedKmh, this._isNight);
        if (hudOp > 0.005) {
            this._ensureHudLayer();
            /* Keep HUD snowflakes slightly sparser for crisp road visibility */
            const hudVp = {
                density: vp.density * 0.72,
                size: vp.size * 0.92,
                opacity: hudOp,
                paletteIndex: vp.paletteIndex,
            };
            this._pushUniforms(this._hudRef, phys, hudVp, hudOp);
        } else {
            this._dropHud();
        }
    }
}

module.exports = {
    ClusterSnow,
};
