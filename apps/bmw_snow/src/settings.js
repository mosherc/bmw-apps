// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

const fs = require('fs');
const path = require('path');

const CLUSTER_MODES = ['panel', 'map', 'off'];
const HUD_MODES = ['off', 'parked', 'subtle', 'on'];
const INTENSITIES = ['gentle', 'steady', 'blizzard'];
const PALETTES = ['white', 'ice', 'warm', 'holiday'];
const FLAKE_SIZES = ['small', 'medium', 'large'];

const INTENSITY_DENSITY = {
    gentle: 0.30,
    steady: 0.58,
    blizzard: 0.90,
};

const SIZE_MULTIPLIER = {
    small: 0.72,
    medium: 1.00,
    large: 1.35,
};

const DEFAULTS = {
    enabled: true,
    centerEnabled: true,
    clusterMode: 'panel',
    hudMode: 'parked',
    intensity: 'steady',
    palette: 'white',
    flakeSize: 'medium',
    opacityStep: 8,         /* 0..8 -> 20%..100% (step 10%) */
    gForceEnabled: true,
    gSensStep: 5,           /* 0..10 -> 0%..200% (step 20%), default 100% */
    flipLat: false,
    speedWind: true,
};

function clampInt(val, lo, hi, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    const r = Math.round(n);
    return r < lo ? lo : (r > hi ? hi : r);
}

function normalize(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
        enabled: src.enabled !== undefined ? !!src.enabled : DEFAULTS.enabled,
        centerEnabled: src.centerEnabled !== undefined ? !!src.centerEnabled : DEFAULTS.centerEnabled,
        clusterMode: CLUSTER_MODES.indexOf(src.clusterMode) >= 0 ? src.clusterMode : DEFAULTS.clusterMode,
        hudMode: HUD_MODES.indexOf(src.hudMode) >= 0 ? src.hudMode : DEFAULTS.hudMode,
        intensity: INTENSITIES.indexOf(src.intensity) >= 0 ? src.intensity : DEFAULTS.intensity,
        palette: PALETTES.indexOf(src.palette) >= 0 ? src.palette : DEFAULTS.palette,
        flakeSize: FLAKE_SIZES.indexOf(src.flakeSize) >= 0 ? src.flakeSize : DEFAULTS.flakeSize,
        opacityStep: clampInt(src.opacityStep, 0, 8, DEFAULTS.opacityStep),
        gForceEnabled: src.gForceEnabled !== undefined ? !!src.gForceEnabled : DEFAULTS.gForceEnabled,
        gSensStep: clampInt(src.gSensStep, 0, 10, DEFAULTS.gSensStep),
        flipLat: src.flipLat !== undefined ? !!src.flipLat : DEFAULTS.flipLat,
        speedWind: src.speedWind !== undefined ? !!src.speedWind : DEFAULTS.speedWind,
    };
}

function visualParams(cfg) {
    return {
        density: INTENSITY_DENSITY[cfg.intensity] || INTENSITY_DENSITY.steady,
        size: SIZE_MULTIPLIER[cfg.flakeSize] || 1.0,
        opacity: (20 + cfg.opacityStep * 10) / 100,
        paletteIndex: Math.max(0, PALETTES.indexOf(cfg.palette)),
        gSensitivity: (cfg.gSensStep * 20) / 100,
    };
}

function hudOpacityFor(cfg, speedKmh, isNight) {
    if (!cfg.enabled || cfg.hudMode === 'off') return 0;
    const base = visualParams(cfg).opacity;
    const nightMul = isNight ? 0.65 : 1.0;
    if (cfg.hudMode === 'parked') {
        return speedKmh <= 3.0 ? base * 0.85 * nightMul : 0;
    }
    if (cfg.hudMode === 'subtle') {
        return base * 0.35 * nightMul;
    }
    return base * 0.75 * nightMul;
}

class SettingsStore {
    constructor(filePath, log) {
        this._filePath = filePath;
        this._log = log || { warn: function () {} };
        this._data = normalize(DEFAULTS);
    }

    load() {
        try {
            if (fs.existsSync(this._filePath)) {
                const parsed = JSON.parse(fs.readFileSync(this._filePath, 'utf8'));
                this._data = normalize(parsed);
            }
        } catch (err) {
            this._log.warn('bmw_snow settings load failed: ' + (err && err.message));
            this._data = normalize(DEFAULTS);
        }
        return this.get();
    }

    get() {
        return Object.assign({}, this._data);
    }

    update(patch) {
        this._data = normalize(Object.assign({}, this._data, patch));
        this._save();
        return this.get();
    }

    _save() {
        try {
            const dir = path.dirname(this._filePath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir);
            const tmp = this._filePath + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(this._data, null, 2) + '\n', 'utf8');
            fs.renameSync(tmp, this._filePath);
        } catch (err) {
            this._log.warn('bmw_snow settings save failed: ' + (err && err.message));
        }
    }
}

module.exports = {
    CLUSTER_MODES,
    HUD_MODES,
    INTENSITIES,
    PALETTES,
    FLAKE_SIZES,
    DEFAULTS,
    normalize,
    visualParams,
    hudOpacityFor,
    SettingsStore,
};
