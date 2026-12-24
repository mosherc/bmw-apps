// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

/* The app itself on a stubbed oap-sdk, with a fake centre overlay daemon. */

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const Module = require('module');
const net = require('net');
const os = require('os');
const path = require('path');

class OnlineApp extends EventEmitter {
    start() { return Promise.resolve(); }
    registerActive() {}
    registerInactive() {}
    registerHmiVisible() {}
    unregisterHmiVisible() {}
}
const quiet = { info() {}, warn() {}, error() {} };
const SDK = {
    'oap-sdk/src/core/OnlineApp.js': OnlineApp,
    'oap-sdk/src/logging/logging': { getSDKLogger: () => quiet },
    'oap-sdk/src/someip/someipBuilders': {},
};
const load = Module._load;
Module._load = function (request) {
    return SDK[request] || load.apply(this, arguments);
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bmw_snow_app_'));
const sockPath = path.join(tmp, 'snow.sock');
fs.mkdirSync(path.join(tmp, 'data'));
fs.mkdirSync(path.join(tmp, 'app'));
process.chdir(path.join(tmp, 'app'));

const BmwSnowApp = require('../apps/bmw_snow/src/bmw_snow.js');
const { CenterOverlayClient } = require('../apps/bmw_snow/src/center_client.js');

async function main() {
    /* The daemon answers each status request with its current frame rate */
    let fps = 0;
    const daemon = net.createServer((conn) => {
        conn.on('error', () => {});
        conn.on('data', (chunk) => {
            if (String(chunk).includes('"op":"status"')) conn.write(JSON.stringify({ ok: true, visible: true, yielding: false, fps: fps }) + '\n');
        });
    });
    await new Promise((resolve) => daemon.listen(sockPath, resolve));

    const app = new BmwSnowApp();
    app._center = new CenterOverlayClient({ socketPath: sockPath });
    app._state = {};
    const shown = {};
    const visible = {};
    app._components = new Proxy({}, {
        get: (_, name) => ({
            setValue: (row, cell, value) => { if (cell === 'Text') shown[name] = value; },
            setEnabled() {},
            setProperty: (prop, value) => { if (prop === 'Visible') visible[name] = value; },
        }),
    });
    app._center.connect();
    await wait(50);

    app._setVisible(true);
    await wait(500);
    assert.ok(shown.snowStatusScreens.includes('Center on (0 fps)'), shown.snowStatusScreens);
    assert.ok(shown.snowTelemetry.includes('-- mph'), 'unknown speed should not read as 0: ' + shown.snowTelemetry);

    fps = 60;
    await wait(1000);
    assert.ok(shown.snowStatusScreens.includes('Center on (60 fps)'), 'status must follow the overlay while the screen is open, got: ' + shown.snowStatusScreens);

    /* "At or below freezing" holds all three screens to the outside temperature */
    const drawn = {};
    app._cluster = { connected: false, apply: (cfg) => { drawn.cluster = cfg.enabled; } };
    app._center.sendState = (state) => { drawn.center = state.enabled; };
    const at = (outsideC) => { app._signals.outsideC = outsideC; app._tick(); return drawn; };

    app._updateCfg({ snowWhen: 'freezing' });
    assert.deepStrictEqual(at(3), { cluster: false, center: false });
    app._render();
    assert.strictEqual(shown.snowWhenStatus, 'Waiting: 3 \u00b0C (37 \u00b0F) outside');
    assert.strictEqual(visible.snowWhenStatus, 1);

    assert.deepStrictEqual(at(-2), { cluster: true, center: true });
    app._render();
    assert.strictEqual(shown.snowWhenStatus, 'Snowing: -2 \u00b0C (28 \u00b0F) outside');

    assert.deepStrictEqual(at(null), { cluster: false, center: false });
    app._render();
    assert.strictEqual(shown.snowWhenStatus, 'Waiting: no outside temperature');

    /* "When it's snowing" follows the weather the car reports, whatever the temperature */
    const inWeather = (weather) => { app._signals.weather = weather; return at(-2); };
    app._updateCfg({ snowWhen: 'snowing' });
    assert.deepStrictEqual(inWeather(null), { cluster: false, center: false });
    app._render();
    assert.strictEqual(shown.snowWhenStatus, "Waiting: can't tell if it's snowing");

    assert.deepStrictEqual(inWeather('CLEAR'), { cluster: false, center: false });
    app._render();
    assert.strictEqual(shown.snowWhenStatus, 'Waiting: no snow detected');

    assert.deepStrictEqual(inWeather('SNOW'), { cluster: true, center: true });
    app._render();
    assert.strictEqual(shown.snowWhenStatus, 'Snowing outside');

    app._updateCfg({ snowWhen: 'always' });
    assert.deepStrictEqual(drawn, { cluster: true, center: true });
    assert.strictEqual(visible.snowWhenStatus, 0, 'nothing to explain on Always');

    app._setVisible(false);
    app._center.close();
    console.log('test_app.js: ALL PASSED');
}

main()
    .catch((err) => { console.error(err); process.exitCode = 1; })
    .then(() => { process.chdir(os.tmpdir()); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(); });
