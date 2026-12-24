// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

/**
 * Snowfall physics engine:
 *  - Reads live lateral G (gLat), longitudinal G (gLong), and vehicle speed (km/h).
 *  - Smooths sudden road bumps with a critically-damped exponential filter (~180 ms).
 *  - Turning LEFT pushes snowflakes smoothly to the RIGHT (positive windX / driftX).
 *  - Accelerating & higher speed accelerate fall/wind streak; braking eases downward speed.
 *  - Integrates driftX/driftY cleanly mod 64.0 so shader layers wrap with zero seams.
 */

const WRAP_PERIOD = 64.0;
const BASE_FALL_Y = 0.80;
const MAX_WIND_X = 5.5;
const MAX_EXTRA_FALL = 2.6;

function clamp(v, lo, hi) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return lo;
    return v < lo ? lo : (v > hi ? hi : v);
}

function wrap64(v) {
    if (!Number.isFinite(v)) return 0;
    const r = v % WRAP_PERIOD;
    return r < 0 ? r + WRAP_PERIOD : r;
}

class SnowPhysics {
    constructor() {
        this.rawLatG = 0;
        this.rawLongG = 0;
        this.rawSpeedKmh = 0;
        this.speedKnown = false;

        this.smoothLatG = 0;
        this.smoothLongG = 0;
        this.smoothSpeedKmh = 0;

        this.driftX = 0;
        this.driftY = 0;
        this.velX = 0;
        this.velY = BASE_FALL_Y;
    }

    setSignals(sig) {
        if (!sig) return;
        if (typeof sig.gLat === 'number' && Number.isFinite(sig.gLat)) {
            this.rawLatG = clamp(sig.gLat, -2.5, 2.5);
        }
        if (typeof sig.gLong === 'number' && Number.isFinite(sig.gLong)) {
            this.rawLongG = clamp(sig.gLong, -2.5, 2.5);
        }
        const known = typeof sig.speedKmh === 'number' && Number.isFinite(sig.speedKmh);
        if (known) {
            this.rawSpeedKmh = clamp(sig.speedKmh, 0, 320);
            /* Smoothing up from 0 would read as parked for a moment while driving */
            if (!this.speedKnown) this.smoothSpeedKmh = this.rawSpeedKmh;
        }
        this.speedKnown = known;
    }

    /**
     * Advance physics by dtSec seconds.
     * opts: { gForceEnabled, gSensitivity (0..2), flipLat, speedWind }
     */
    step(dtSec, opts) {
        const dt = clamp(dtSec, 0.001, 0.25);
        const o = opts || {};
        const gOn = o.gForceEnabled !== false;
        const gSens = typeof o.gSensitivity === 'number' ? clamp(o.gSensitivity, 0, 2.5) : 1.0;
        const sign = o.flipLat ? -1.0 : 1.0;
        const speedOn = o.speedWind !== false;

        /* Smooth IMU & speed signals so kerbs/potholes never cause visual jitter */
        const alphaLat = 1.0 - Math.exp(-dt / 0.18);
        const alphaLong = 1.0 - Math.exp(-dt / 0.24);
        const alphaSpd = 1.0 - Math.exp(-dt / 0.35);

        this.smoothLatG += (this.rawLatG - this.smoothLatG) * alphaLat;
        this.smoothLongG += (this.rawLongG - this.smoothLongG) * alphaLong;
        this.smoothSpeedKmh += (this.rawSpeedKmh - this.smoothSpeedKmh) * alphaSpd;

        /* BMW CDS2 lateralAccelerationCentreOfGravity:
         * Positive on a LEFT turn -> positive windX -> flakes drift to the RIGHT.
         * Deadband 0.025 g keeps parked/straight-line snow calm. */
        let latEff = Math.abs(this.smoothLatG) < 0.025 ? 0 : this.smoothLatG;
        let windX = 0;
        if (gOn) {
            windX = clamp(latEff * sign * 3.4 * gSens, -MAX_WIND_X, MAX_WIND_X);
        }

        /* Speed + longitudinal G modulate downward fall boost */
        let extraFallY = 0;
        if (speedOn) {
            /* Smooth speed ramp: 0 at standstill, ~1.25 at 120 km/h */
            extraFallY += Math.min(1.6, (this.smoothSpeedKmh / 100.0) * 1.15);
        }
        if (gOn) {
            /* Accelerating (+gLong) adds extra rush; braking (-gLong) gently eases fall */
            extraFallY += clamp(this.smoothLongG * 0.9 * gSens, -0.45, 1.1);
        }
        extraFallY = clamp(extraFallY, -0.45, MAX_EXTRA_FALL);

        this.velX = windX;
        this.velY = Math.max(0.25, BASE_FALL_Y + extraFallY);

        /* Integrate seamlessly mod 64.0 (matches shader/snow.frag parallax factors 0.5/1.0/1.5/2.0) */
        this.driftX = wrap64(this.driftX + this.velX * dt);
        this.driftY = wrap64(this.driftY + extraFallY * dt);

        return this.snapshot();
    }

    snapshot() {
        const angleDeg = Math.round(Math.atan2(this.velX, this.velY) * (180 / Math.PI));
        return {
            driftX: this.driftX,
            driftY: this.driftY,
            velX: this.velX,
            velY: this.velY,
            latG: this.smoothLatG,
            longG: this.smoothLongG,
            /* null until the car reports a valid speed */
            speedKmh: this.speedKnown ? this.smoothSpeedKmh : null,
            speedMph: this.speedKnown ? this.smoothSpeedKmh * 0.621371 : null,
            windAngleDeg: angleDeg,
        };
    }
}

module.exports = {
    WRAP_PERIOD,
    BASE_FALL_Y,
    SnowPhysics,
    wrap64,
};
