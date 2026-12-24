// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

const fs = require('fs');
const path = require('path');

const SNOW_WHEN = ['always', 'freezing', 'snowing'];
const CLUSTER_MODES = ['panel', 'map', 'off'];
const HUD_MODES = ['off', 'parked', 'subtle', 'on'];
const INTENSITIES = ['gentle', 'steady', 'blizzard'];
const PALETTES = ['white', 'ice', 'warm', 'holiday'];
const FLAKE_SIZES = ['small', 'medium', 'large'];

const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@+={}-]{0,127}$/;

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
    snowWhen: 'always',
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

function validProfileId(id) {
    return typeof id === 'string' && PROFILE_ID_RE.test(id) ? id : null;
}

function normalize(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
        enabled: src.enabled !== undefined ? !!src.enabled : DEFAULTS.enabled,
        snowWhen: SNOW_WHEN.indexOf(src.snowWhen) >= 0 ? src.snowWhen : DEFAULTS.snowWhen,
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

/* Rolling faster than this ends "parked"; only a standstill starts it again, so
 * creeping in traffic does not rebuild the HUD layer over and over. */
const PARKED_EXIT_KMH = 3.0;
const PARKED_ENTER_KMH = 0.5;

/* speedKmh null: unknown, which must never count as parked. */
function isParked(speedKmh, wasParked) {
    if (speedKmh === null) return false;
    return speedKmh <= (wasParked ? PARKED_EXIT_KMH : PARKED_ENTER_KMH);
}

/* Freezing starts at 0 C and lasts until 1 C, so hovering at the edge does not
 * turn the snow on and off. */
const FREEZING_ENTER_C = 0;
const FREEZING_EXIT_C = 1;

/* outsideC null: unknown, which must never count as freezing. */
function isFreezing(outsideC, wasFreezing) {
    if (outsideC === null) return false;
    return outsideC <= FREEZING_ENTER_C || (wasFreezing && outsideC < FREEZING_EXIT_C);
}

/* It counts as snowing for this long after the last snow reading, so a gap in
 * the readings (a red light, an underpass) does not stop the snow. */
const SNOWING_HOLD_S = 120;

/* lastSnowS null: no snow seen yet. Both times are seconds on one clock. */
function isSnowing(lastSnowS, nowS) {
    return lastSnowS !== null && nowS - lastSnowS < SNOWING_HOLD_S;
}

/* outside: { freezing, snowing } */
function snowsNow(cfg, outside) {
    return cfg.enabled && (cfg.snowWhen === 'always' || outside[cfg.snowWhen]);
}

function hudOpacityFor(cfg, parked, isNight) {
    if (!cfg.enabled || cfg.hudMode === 'off') return 0;
    const base = visualParams(cfg).opacity;
    const nightMul = isNight ? 0.65 : 1.0;
    if (cfg.hudMode === 'parked') {
        return parked ? base * 0.85 * nightMul : 0;
    }
    if (cfg.hudMode === 'subtle') {
        return base * 0.35 * nightMul;
    }
    return base * 0.75 * nightMul;
}

function sameCfg(a, b) {
    if (!a || !b) return false;
    const keys = Object.keys(DEFAULTS);
    for (let i = 0; i < keys.length; i++) {
        if (a[keys[i]] !== b[keys[i]]) return false;
    }
    return true;
}

/**
 * Profile-aware settings store (schema 2, backward-compatible with v1 flat JSON).
 *
 * - syncProfiles = true:  all BMW driver profiles read & modify `shared`.
 * - syncProfiles = false: `shared` is frozen at the moment sync was turned off;
 *                         each driver profile gets its own independent copy
 *                         (seeded from frozen `shared` on first use) and edits
 *                         only its own entry in `profiles[profileId]`.
 */
class SettingsStore {
    constructor(filePath, log) {
        this._filePath = filePath;
        this._log = log || { warn: function () {} };
        this._syncProfiles = true;
        this._shared = normalize(DEFAULTS);
        this._profiles = {};
        this._profileId = null;
    }

    load() {
        try {
            if (fs.existsSync(this._filePath)) {
                const parsed = JSON.parse(fs.readFileSync(this._filePath, 'utf8'));
                if (parsed && parsed.schema === 2) {
                    this._syncProfiles = parsed.syncProfiles !== false;
                    this._shared = normalize(parsed.shared);
                    this._profiles = {};
                    const rawProfs = parsed.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : {};
                    Object.keys(rawProfs).forEach((k) => {
                        const id = validProfileId(k);
                        if (id) this._profiles[id] = normalize(rawProfs[k]);
                    });
                } else {
                    /* Migrate v1 flat settings.json seamlessly into shared */
                    this._syncProfiles = true;
                    this._shared = normalize(parsed);
                    this._profiles = {};
                }
            }
        } catch (err) {
            this._log.warn('bmw_snow settings load failed: ' + (err && err.message));
            this._syncProfiles = true;
            this._shared = normalize(DEFAULTS);
            this._profiles = {};
        }
        return this.get();
    }

    isSynced() {
        return this._syncProfiles;
    }

    getProfileId() {
        return this._profileId;
    }

    get() {
        if (!this._syncProfiles && this._profileId && this._profiles[this._profileId]) {
            return Object.assign({}, this._profiles[this._profileId]);
        }
        return Object.assign({}, this._shared);
    }

    /**
     * Switch active BMW driver profile.
     * When unsynced, seeds a first-time profile from frozen `shared` so it starts
     * where settings were when sync was turned off (or defaults if never edited).
     * Returns { cfg, changed }.
     */
    setProfile(profileId) {
        const id = validProfileId(profileId);
        if (!id) return { cfg: this.get(), changed: false };
        const prevCfg = this.get();
        this._profileId = id;
        let dirty = false;
        if (!this._syncProfiles && !this._profiles[id]) {
            this._profiles[id] = normalize(this._shared);
            dirty = true;
        }
        if (dirty) this._save();
        const nextCfg = this.get();
        return { cfg: nextCfg, changed: !sameCfg(prevCfg, nextCfg) };
    }

    /**
     * Toggle "Sync between profiles":
     * - ON -> OFF: freezes `shared` as the snapshot for other profiles and copies it
     *              into the current profile so both can now be edited independently.
     * - OFF -> ON: promotes current profile's settings into `shared` and clears old
     *              per-profile snapshots so both profiles share the same settings.
     */
    setSyncProfiles(sync) {
        const want = !!sync;
        if (want === this._syncProfiles) return this.get();
        if (!want) {
            /* Turning sync OFF: freeze shared where it is; snapshot into current profile */
            this._syncProfiles = false;
            if (this._profileId && !this._profiles[this._profileId]) {
                this._profiles[this._profileId] = normalize(this._shared);
            }
        } else {
            /* Turning sync ON: current driver's settings become the shared settings */
            this._shared = normalize(this.get());
            this._profiles = {};
            this._syncProfiles = true;
        }
        this._save();
        return this.get();
    }

    update(patch) {
        const next = normalize(Object.assign({}, this.get(), patch));
        if (this._syncProfiles || !this._profileId) {
            this._shared = next;
        } else {
            this._profiles[this._profileId] = next;
        }
        this._save();
        return this.get();
    }

    _save() {
        try {
            const dir = path.dirname(this._filePath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir);
            const payload = {
                schema: 2,
                syncProfiles: this._syncProfiles,
                shared: this._shared,
                profiles: this._profiles,
            };
            const tmp = this._filePath + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
            fs.renameSync(tmp, this._filePath);
        } catch (err) {
            this._log.warn('bmw_snow settings save failed: ' + (err && err.message));
        }
    }
}

module.exports = {
    SNOW_WHEN,
    CLUSTER_MODES,
    HUD_MODES,
    INTENSITIES,
    PALETTES,
    FLAKE_SIZES,
    PROFILE_ID_RE,
    DEFAULTS,
    validProfileId,
    normalize,
    visualParams,
    isParked,
    isFreezing,
    isSnowing,
    snowsNow,
    hudOpacityFor,
    SettingsStore,
};
