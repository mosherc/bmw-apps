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

async function withSignals(fake, body) {
    const signals = new CarSignals(fake, log, { retryMs: [5] });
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

    /* 4. stop() ends the retries */
    const stopped = fakeBuilders('build', Infinity, 0);
    await withSignals(stopped, async () => { await wait(12); });
    const attempts = stopped.attempts;
    await wait(30);
    assert.strictEqual(stopped.attempts, attempts, 'no retries after stop()');

    console.log('test_signals.js: ALL PASSED');
}

main().catch((err) => { console.error(err); process.exit(1); });
