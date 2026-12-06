// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalize, visualParams, hudOpacityFor, SettingsStore } = require('../apps/bmw_snow/src/settings.js');
const { decodeLatG, decodeLongG, decodeSpeedKmh, decodeIsNight } = require('../apps/bmw_snow/src/signals.js');

/* 1. Normalization clamps invalid values safely */
const cfg = normalize({ clusterMode: 'bogus', opacityStep: 99, gSensStep: -5, palette: 'holiday' });
assert.strictEqual(cfg.clusterMode, 'panel');
assert.strictEqual(cfg.opacityStep, 8);
assert.strictEqual(cfg.gSensStep, 0);
assert.strictEqual(cfg.palette, 'holiday');
assert.strictEqual(visualParams(cfg).paletteIndex, 3);
assert.strictEqual(visualParams(cfg).opacity, 1.0);

/* 2. HUD safety modes */
const parkedCfg = normalize({ enabled: true, hudMode: 'parked', opacityStep: 8 });
assert(hudOpacityFor(parkedCfg, 0, false) > 0.7, 'parked HUD mode should show while stopped');
assert.strictEqual(hudOpacityFor(parkedCfg, 10, false), 0, 'parked HUD mode must hide while driving');

const subtleCfg = normalize({ enabled: true, hudMode: 'subtle', opacityStep: 8 });
assert(hudOpacityFor(subtleCfg, 80, false) > 0.25 && hudOpacityFor(subtleCfg, 80, false) < 0.45);
assert(hudOpacityFor(subtleCfg, 80, true) < hudOpacityFor(subtleCfg, 80, false), 'night should dim HUD snow');

/* 3. SettingsStore persistence roundtrip */
const tmpFile = path.join(os.tmpdir(), 'bmw_snow_test_settings_' + process.pid + '.json');
try {
    const store = new SettingsStore(tmpFile);
    store.update({ palette: 'ice', intensity: 'blizzard', flipLat: true });
    const store2 = new SettingsStore(tmpFile);
    const loaded = store2.load();
    assert.strictEqual(loaded.palette, 'ice');
    assert.strictEqual(loaded.intensity, 'blizzard');
    assert.strictEqual(loaded.flipLat, true);
} finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
}

/* 4. BMW CDS2 / Vehicle2 SOME-IP signal decoders */
assert(Math.abs(decodeLatG({ lateralAccelerationCentreOfGravity: 32500 })) < 0.001, '32500 raw -> 0 m/s^2 -> 0g');
assert(decodeLatG({ lateralAccelerationCentreOfGravity: 37403 }) > 0.99, '+9.806 m/s^2 -> ~+1.0g');
assert.strictEqual(decodeLatG({ lateralAccelerationCentreOfGravity: 65535 }), null, '65535 is invalid sentinel');
assert(Math.abs(decodeLongG({ longitudinalAccelerationCentreOfGravity: 32500 })) < 0.001);
assert(Math.abs(decodeSpeedKmh({ speedVehicleCentreOfGravity: 6400 }) - 100) < 0.01, '6400 * 0.015625 = 100 km/h');
assert.strictEqual(decodeSpeedKmh({ speedVehicleCentreOfGravity: 65535 }), null);
assert.strictEqual(decodeIsNight({ dayNightChangeOver: 'NIGHT' }), true);
assert.strictEqual(decodeIsNight({ dayNightChangeOver: 'DAY' }), false);

console.log('test_settings.js: ALL PASSED');
