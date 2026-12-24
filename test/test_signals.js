// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

const assert = require('assert');
const { CarSignals } = require('../apps/bmw_snow/src/signals.js');

const SPEED_IFACE = 'de.bmw.infotainment.vehicle.Vehicle2';
const log = { info() {}, warn() {} };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const speedMsg = (kmh) => ({ speedVehicleCentreOfGravity: kmh / 0.015625 });

/* Builders whose Vehicle2 proxy fails `failures` times at `step` before working. */
function fakeBuilders(step, failures, initialKmh) {
    const fake = { attempts: 0, destroyed: 0, notify: null };
    fake.buildTypedProxy = (iface) => {
        if (iface !== SPEED_IFACE) return new Promise(() => {});
        fake.attempts++;
        const failing = fake.attempts <= failures;
        const at = (name, value) => (failing && step === name ? Promise.reject(new Error(name + ' failed')) : Promise.resolve(value));
        return at('build', {
            init: () => at('init'),
            waitUntilAvailable: () => Promise.resolve(),
            destroy: () => { fake.destroyed++; },
            statusCarSpeed2: {
                subscribe: (cb) => { fake.notify = cb; return at('subscribe'); },
                getValue: () => Promise.resolve(speedMsg(initialKmh)),
            },
        });
    };
    return fake;
}

async function withSignals(fake, body, useLog) {
    const signals = new CarSignals(fake, useLog || log, { retryMs: [5] });
    signals.start();
    try { await body(signals); } finally { signals.stop(); }
}

async function main() {
    /* 1. Speed is unknown, not zero, until the car reports it */
    await withSignals({ buildTypedProxy: () => new Promise(() => {}) }, async (signals) => {
        assert.strictEqual(signals.speedKmh, null, 'speed must start unknown');
    });

    /* 2. A failure at any setup step is retried until the signal arrives */
    for (const step of ['build', 'init', 'subscribe']) {
        const fake = fakeBuilders(step, 2, 50);
        await withSignals(fake, async (signals) => {
            await wait(60);
            assert.strictEqual(fake.attempts, 3, step + ' failure should be retried');
            assert.strictEqual(signals.speedKmh, 50, step + ' retry should deliver speed');
            if (step !== 'build') assert.strictEqual(fake.destroyed, 2, step + ' failure must release its proxy');
        });
    }

    /* 3. An invalid reading makes the speed unknown again */
    const live = fakeBuilders('none', 0, 0);
    await withSignals(live, async (signals) => {
        await wait(20);
        assert.strictEqual(signals.speedKmh, 0);
        live.notify({ speedVehicleCentreOfGravity: 65535 });
        assert.strictEqual(signals.speedKmh, null, 'invalid speed must not be reported as the last speed');
    });

    /* The outside temperature arrives, and an invalid reading clears it */
    let notifyTemp = null;
    const env = {
        buildTypedProxy: (iface) => (iface !== 'de.bmw.infrastructure.EnvironmentalInformation' ? new Promise(() => {}) : Promise.resolve({
            init: () => Promise.resolve(),
            waitUntilAvailable: () => Promise.resolve(),
            ExteriorTemperature: {
                subscribe: (cb) => { notifyTemp = cb; return Promise.resolve(); },
                getValue: () => Promise.reject(new Error('not readable')),
            },
        })),
    };
    await withSignals(env, async (signals) => {
        await wait(20);
        assert.strictEqual(signals.outsideC, null, 'temperature must start unknown');
        notifyTemp({ temperatureExterior: 76 });
        assert.strictEqual(signals.outsideC, -2);
        notifyTemp({ temperatureExterior: 255 });
        assert.strictEqual(signals.outsideC, null);
    });

    /* The weather arrives, a lost reading clears it, and only changes are logged */
    let notifyWeather = null;
    const camera = {
        buildTypedProxy: (iface) => (iface !== 'de.bmw.environmentalmodel.environmentalconditions.Weather' ? new Promise(() => {}) : Promise.resolve({
            init: () => Promise.resolve(),
            waitUntilAvailable: () => Promise.resolve(),
            RecognitionWeather: { subscribe: (cb) => { notifyWeather = cb; return Promise.resolve(); } },
        })),
    };
    const logged = [];
    await withSignals(camera, async (signals) => {
        await wait(20);
        assert.strictEqual(signals.weather, null, 'weather must start unknown');
        notifyWeather({ statusWeatherCamera: 1, statusWeatherIntensityCamera: 2 });
        notifyWeather({ statusWeatherCamera: 1, statusWeatherIntensityCamera: 3 });
        assert.strictEqual(signals.weather, 'SNOW');
        notifyWeather({ statusWeatherCamera: 255 });
        assert.strictEqual(signals.weather, null);
    }, { info: (m) => logged.push(m), warn() {} });
    assert.strictEqual(logged.length, 2, 'one line per change: ' + logged.join(' / '));

    /* 4. stop() ends the retries */
    const stopped = fakeBuilders('build', Infinity, 0);
    await withSignals(stopped, async () => { await wait(12); });
    const attempts = stopped.attempts;
    await wait(30);
    assert.strictEqual(stopped.attempts, attempts, 'no retries after stop()');

    /* 5. One refused attribute leaves the others on the same proxy running */
    const cds = { attempts: 0 };
    cds.buildTypedProxy = (iface) => {
        if (iface !== 'de.bmw.infotainment.vehicle.CDS2') return new Promise(() => {});
        cds.attempts++;
        return Promise.resolve({
            init: () => Promise.resolve(),
            waitUntilAvailable: () => Promise.resolve(),
            statusLateralAccelerationMassCenter: { subscribe: () => Promise.resolve(), getValue: () => Promise.resolve({}) },
            statusLongitudinalAccelerationMassCenter: { subscribe: () => Promise.reject(new Error('refused')), getValue: () => Promise.resolve({}) },
        });
    };
    await withSignals(cds, async () => { await wait(60); });
    assert.strictEqual(cds.attempts, 1, 'a refused attribute must not rebuild the working proxy');

    /* 6. A proxy whose teardown fails must not leave an unhandled rejection */
    let unhandled = 0;
    const count = () => { unhandled++; };
    process.on('unhandledRejection', count);
    const messy = {
        buildTypedProxy: (iface) => (iface !== SPEED_IFACE ? new Promise(() => {}) : Promise.resolve({
            init: () => Promise.reject(new Error('init failed')),
            destroy: () => Promise.reject(new Error('teardown failed')),
        })),
    };
    await withSignals(messy, async () => { await wait(30); });
    await wait(10);
    process.removeListener('unhandledRejection', count);
    assert.strictEqual(unhandled, 0, 'teardown failures must be handled');

    console.log('test_signals.js: ALL PASSED');
}

main().catch((err) => { console.error(err); process.exit(1); });
