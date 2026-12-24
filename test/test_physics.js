// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { SnowPhysics, WRAP_PERIOD } = require('../apps/bmw_snow/src/physics.js');
const shaders = require('../apps/bmw_snow/src/snow_shader.js');

/* 1. Shader sync check: apps/bmw_snow/src/snow_shader.js matches shader/ */
[['SNOW_FRAG_SRC', 'snow.frag'], ['SNOW_KOMBI_FRAG_SRC', 'snow_kombi.frag']].forEach(([key, file]) => {
    const disk = fs.readFileSync(path.join(__dirname, '..', 'shader', file), 'utf8');
    assert.strictEqual(shaders[key], disk, 'snow_shader.js must stay byte-identical to shader/' + file);
});

/* 2. Parked car stays calm & straight down */
{
    const p = new SnowPhysics();
    p.setSignals({ gLat: 0.01, gLong: 0, speedKmh: 0 });
    const s = p.step(0.1, { gForceEnabled: true, gSensitivity: 1.0, flipLat: false, speedWind: true });
    assert.strictEqual(s.velX, 0, 'small sensor noise inside 0.025g deadband should produce zero wind');
    assert.strictEqual(s.windAngleDeg, 0);
}

/* 3. Turning LEFT (positive gLat) blows snowflakes to the RIGHT (positive velX / positive driftX) */
{
    const p = new SnowPhysics();
    p.setSignals({ gLat: 0.65, gLong: 0, speedKmh: 50 });
    let s;
    for (let i = 0; i < 20; i++) {
        s = p.step(0.05, { gForceEnabled: true, gSensitivity: 1.0, flipLat: false, speedWind: true });
    }
    assert(s.velX > 1.5, 'left turn should push windX positive (rightward), got ' + s.velX);
    assert(s.driftX > 0, 'driftX should integrate rightward');
    assert(s.windAngleDeg > 25, 'wind angle should lean right, got ' + s.windAngleDeg);
}

/* 4. Turning RIGHT (negative gLat) blows snowflakes to the LEFT (negative velX) */
{
    const p = new SnowPhysics();
    p.setSignals({ gLat: -0.65, gLong: 0, speedKmh: 50 });
    let s;
    for (let i = 0; i < 20; i++) {
        s = p.step(0.05, { gForceEnabled: true, gSensitivity: 1.0, flipLat: false, speedWind: true });
    }
    assert(s.velX < -1.5, 'right turn should push windX negative (leftward), got ' + s.velX);
    assert(s.windAngleDeg < -25, 'wind angle should lean left, got ' + s.windAngleDeg);
}

/* 5. Flip Left/Right inverts wind sign cleanly */
{
    const p = new SnowPhysics();
    p.setSignals({ gLat: 0.5, gLong: 0, speedKmh: 40 });
    let s;
    for (let i = 0; i < 15; i++) {
        s = p.step(0.05, { gForceEnabled: true, gSensitivity: 1.0, flipLat: true, speedWind: true });
    }
    assert(s.velX < -1.0, 'flipLat should reverse lateral wind');
}

/* 6. Seamless wrapping stays strictly in [0, 64) after hours of driving */
{
    const p = new SnowPhysics();
    p.setSignals({ gLat: 1.2, gLong: 0.4, speedKmh: 160 });
    for (let i = 0; i < 5000; i++) {
        const s = p.step(0.1, { gForceEnabled: true, gSensitivity: 2.0, flipLat: false, speedWind: true });
        assert(s.driftX >= 0 && s.driftX < WRAP_PERIOD, 'driftX out of wrap range');
        assert(s.driftY >= 0 && s.driftY < WRAP_PERIOD, 'driftY out of wrap range');
    }
}

/* 7. Acceleration boosts fall speed; braking eases it */
{
    const pAcc = new SnowPhysics();
    const pBrk = new SnowPhysics();
    pAcc.setSignals({ gLat: 0, gLong: 0.6, speedKmh: 60 });
    pBrk.setSignals({ gLat: 0, gLong: -0.6, speedKmh: 60 });
    let sAcc, sBrk;
    for (let i = 0; i < 20; i++) {
        sAcc = pAcc.step(0.05, { gForceEnabled: true, gSensitivity: 1.0, speedWind: true });
        sBrk = pBrk.step(0.05, { gForceEnabled: true, gSensitivity: 1.0, speedWind: true });
    }
    assert(sAcc.velY > sBrk.velY + 0.5, 'acceleration should make flakes rush faster than braking');
}

/* 8. Speed is unknown until reported, and the first report counts at once */
{
    const p = new SnowPhysics();
    assert.strictEqual(p.step(0.05, {}).speedKmh, null, 'no speed signal yet: unknown, not parked');
    p.setSignals({ gLat: 0, gLong: 0, speedKmh: 20 });
    assert.strictEqual(p.step(0.05, {}).speedKmh, 20, 'must not ramp up from 0 as if parked');
    p.setSignals({ gLat: 0, gLong: 0, speedKmh: null });
    assert.strictEqual(p.step(0.05, {}).speedKmh, null, 'lost speed signal: unknown again');
}

console.log('test_physics.js: ALL PASSED');
