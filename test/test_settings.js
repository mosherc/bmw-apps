// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalize, visualParams, isParked, hudOpacityFor, isFreezing, isSnowing, snowsNow, SettingsStore } = require('../apps/bmw_snow/src/settings.js');
const { decodeLatG, decodeLongG, decodeSpeedKmh, decodeIsNight, decodeOutsideC, decodeWeather, decodeProfileId } = require('../apps/bmw_snow/src/signals.js');

/* 1. Normalization clamps invalid values safely */
const cfg = normalize({ clusterMode: 'bogus', opacityStep: 99, gSensStep: -5, palette: 'holiday' });
assert.strictEqual(cfg.clusterMode, 'panel');
assert.strictEqual(cfg.opacityStep, 8);
assert.strictEqual(cfg.gSensStep, 0);
assert.strictEqual(cfg.palette, 'holiday');
assert.strictEqual(visualParams(cfg).paletteIndex, 3);
assert.strictEqual(visualParams(cfg).opacity, 1.0);

/* 2. HUD safety modes */
assert.strictEqual(isParked(null, true), false, 'unknown speed is never parked');
assert.strictEqual(isParked(0, false), true);
assert.strictEqual(isParked(10, true), false);
assert.strictEqual(isParked(2, true), true, 'a small roll keeps the parked state');
assert.strictEqual(isParked(2, false), false, 'creeping along does not bring it back');

const parkedCfg = normalize({ enabled: true, hudMode: 'parked', opacityStep: 8 });
assert(hudOpacityFor(parkedCfg, true, false) > 0.7, 'parked HUD mode should show while stopped');
assert.strictEqual(hudOpacityFor(parkedCfg, false, false), 0, 'parked HUD mode must hide while driving');

const subtleCfg = normalize({ enabled: true, hudMode: 'subtle', opacityStep: 8 });
assert(hudOpacityFor(subtleCfg, false, false) > 0.25 && hudOpacityFor(subtleCfg, false, false) < 0.45);
assert(hudOpacityFor(subtleCfg, false, true) < hudOpacityFor(subtleCfg, false, false), 'night should dim HUD snow');

/* When to snow */
assert.strictEqual(normalize({}).snowWhen, 'always', 'settings saved before this choice existed keep snowing');
assert.strictEqual(normalize({ snowWhen: 'bogus' }).snowWhen, 'always');

assert.strictEqual(isFreezing(0, false), true, 'freezing starts at 0 C');
assert.strictEqual(isFreezing(0.5, false), false);
assert.strictEqual(isFreezing(0.5, true), true, 'hovering just above 0 C does not flicker');
assert.strictEqual(isFreezing(1, true), false, 'freezing ends at 1 C');
assert.strictEqual(isFreezing(null, true), false, 'unknown temperature is never freezing');

assert.strictEqual(isSnowing(null, 1000), false, 'never seen snow');
assert.strictEqual(isSnowing(1000, 1000), true);
assert.strictEqual(isSnowing(1000, 1119), true, 'a short gap in the readings does not stop the snow');
assert.strictEqual(isSnowing(1000, 1120), false, 'two minutes without snow ends it');

const freezingCfg = normalize({ snowWhen: 'freezing' });
const snowingCfg = normalize({ snowWhen: 'snowing' });
const outside = (freezing, snowing) => ({ freezing: freezing, snowing: snowing });
assert.strictEqual(snowsNow(normalize({}), outside(false, false)), true);
assert.strictEqual(snowsNow(freezingCfg, outside(false, true)), false);
assert.strictEqual(snowsNow(freezingCfg, outside(true, false)), true);
assert.strictEqual(snowsNow(snowingCfg, outside(true, false)), false, 'cold is not snow');
assert.strictEqual(snowsNow(snowingCfg, outside(false, true)), true);
assert.strictEqual(snowsNow(normalize({ enabled: false, snowWhen: 'freezing' }), outside(true, true)), false, 'Snowfall off always wins');

/* 3. SettingsStore persistence roundtrip */
const tmpFile = path.join(os.tmpdir(), 'bmw_snow_test_settings_' + process.pid + '.json');
try {
    const store = new SettingsStore(tmpFile);
    store.update({ palette: 'ice', intensity: 'blizzard', flipLat: true, snowWhen: 'freezing' });
    const store2 = new SettingsStore(tmpFile);
    const loaded = store2.load();
    assert.strictEqual(loaded.palette, 'ice');
    assert.strictEqual(loaded.intensity, 'blizzard');
    assert.strictEqual(loaded.flipLat, true);
    assert.strictEqual(loaded.snowWhen, 'freezing');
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
assert.strictEqual(decodeOutsideC({ temperatureExterior: 80 }), 0, '80 * 0.5 - 40 = 0 C');
assert.strictEqual(decodeOutsideC({ temperatureExterior: 255 }), null, '255 is no reading');
assert.strictEqual(decodeWeather({ statusWeatherCamera: 1 }), 'SNOW');
assert.strictEqual(decodeWeather({ statusWeatherCamera: 'SNOW' }), 'SNOW', 'the car may name the value or number it');
assert.strictEqual(decodeWeather({ statusWeatherCamera: 0 }), 'RAIN');
assert.strictEqual(decodeWeather({ statusWeatherCamera: 255 }), null, '255 is no reading');
assert.strictEqual(decodeWeather({ statusWeatherCamera: 'UNKNOWN' }), null);
assert.strictEqual(decodeWeather(undefined), null);
assert.strictEqual(decodeIsNight({ dayNightChangeOver: 'NIGHT' }), true);
assert.strictEqual(decodeIsNight({ dayNightChangeOver: 'DAY' }), false);

/* 5. Profile sync & freeze semantics */
const profFile = path.join(os.tmpdir(), 'bmw_snow_test_profiles_' + process.pid + '.json');
try {
    const P1 = 'de.bmw.infotainment.personalization.UserAccountManager.i01';
    const P2 = 'de.bmw.infotainment.personalization.UserAccountManager.i02';
    const st = new SettingsStore(profFile);
    assert.strictEqual(st.isSynced(), true, 'syncProfiles defaults to true');

    /* While synced, both profiles see & edit shared settings */
    st.setProfile(P1);
    st.update({ palette: 'ice', intensity: 'blizzard' });
    let sw = st.setProfile(P2);
    assert.strictEqual(sw.changed, false);
    assert.strictEqual(sw.cfg.palette, 'ice');
    st.update({ hudMode: 'subtle' });
    sw = st.setProfile(P1);
    assert.strictEqual(sw.cfg.hudMode, 'subtle', 'synced edits apply to both profiles');

    /* Turn sync OFF on P1 -> freezes shared snapshot (ice, blizzard, subtle) */
    st.setSyncProfiles(false);
    assert.strictEqual(st.isSynced(), false);
    st.update({ palette: 'holiday', enabled: true });
    assert.strictEqual(st.get().palette, 'holiday');

    /* P2 logs in for the first time after sync turned off -> gets frozen snapshot */
    sw = st.setProfile(P2);
    assert.strictEqual(sw.changed, true);
    assert.strictEqual(sw.cfg.palette, 'ice', 'P2 starts at frozen snapshot when sync turned off');
    assert.strictEqual(sw.cfg.hudMode, 'subtle');

    /* P2 edits its own settings independently */
    st.update({ enabled: false, palette: 'warm' });
    assert.strictEqual(st.get().enabled, false);

    /* Reload from disk and verify both profiles stayed independent */
    const st2 = new SettingsStore(profFile);
    st2.load();
    assert.strictEqual(st2.isSynced(), false);
    assert.strictEqual(st2.setProfile(P1).cfg.palette, 'holiday');
    assert.strictEqual(st2.setProfile(P1).cfg.enabled, true);
    assert.strictEqual(st2.setProfile(P2).cfg.palette, 'warm');
    assert.strictEqual(st2.setProfile(P2).cfg.enabled, false);

    /* Turn sync back ON from P1 -> promotes P1 settings to shared for both */
    st2.setProfile(P1);
    st2.setSyncProfiles(true);
    assert.strictEqual(st2.isSynced(), true);
    assert.strictEqual(st2.setProfile(P2).cfg.palette, 'holiday');
    assert.strictEqual(st2.setProfile(P2).cfg.enabled, true);

    /* SessionManager profile id decoder */
    assert.strictEqual(decodeProfileId({ currentUserAccountReference: P1 }), P1);
    assert.strictEqual(decodeProfileId({ currentUserAccountReference: '' }), null);
    assert.strictEqual(decodeProfileId(null), null);
} finally {
    if (fs.existsSync(profFile)) fs.unlinkSync(profFile);
}

console.log('test_settings.js: ALL PASSED');
