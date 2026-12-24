// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

/* ClusterSnow with the real cluster-render client, against a fake service. */

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { ClusterSnow } = require('../apps/bmw_snow/src/cluster_snow.js');
const { normalize } = require('../apps/bmw_snow/src/settings.js');

const JSON_TYPE = 0x4a;
const FRAME_TYPE = 0x46;
const sockPath = path.join(os.tmpdir(), 'bmw_snow_cluster_' + process.pid + '.sock');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function encode(obj) {
    const body = Buffer.from(JSON.stringify(obj));
    const head = Buffer.alloc(5);
    head.writeUInt32LE(body.length + 1, 0);
    head[4] = JSON_TYPE;
    return Buffer.concat([head, body]);
}

function startService(reply) {
    const service = { messages: [], frames: 0, conn: null };
    service.server = net.createServer((conn) => {
        service.conn = conn;
        let buf = Buffer.alloc(0);
        conn.on('error', () => {});
        conn.on('data', (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            while (buf.length >= 5 && buf.length >= 4 + buf.readUInt32LE(0)) {
                const end = 4 + buf.readUInt32LE(0);
                if (buf[4] === FRAME_TYPE) service.frames++;
                if (buf[4] === JSON_TYPE) {
                    const msg = JSON.parse(buf.slice(5, end));
                    service.messages.push(msg);
                    if (msg.op === 'hello') conn.write(encode(reply));
                }
                buf = buf.slice(end);
            }
        });
    });
    service.emit = (ev) => service.conn.write(encode(ev));
    service.stop = () => { service.server.close(); if (service.conn) service.conn.destroy(); };
    return new Promise((resolve) => service.server.listen(sockPath, () => resolve(service)));
}

async function main() {
    const warnings = [];
    const log = { info() {}, warn: (m) => warnings.push(m) };
    const cfg = normalize({ clusterMode: 'panel', hudMode: 'on' });
    const phys = { driftX: 0, driftY: 0, velX: 0, velY: 0.8, speedKmh: 0 };

    const service = await startService({
        ev: 'hello', proto: 1, backend: 'id7', targets: 'map:1088x480,panel:1920x720,hud:480x240',
    });
    const snow = new ClusterSnow({ socketPath: sockPath, log: log });
    snow.connect();
    snow.apply(cfg, phys, false);
    await wait(100);

    /* 1. Layers follow the sizes the service announces, even when made before its hello */
    const hud = service.messages.find((m) => m.op === 'layer' && m.target === 'hud');
    const hudFields = Object.assign({}, ...service.messages.filter((m) => m.ref === hud.ref && (m.op === 'layer' || m.op === 'set')));
    assert.strictEqual(hudFields.w + 'x' + hudFields.h, '480x240', 'HUD layer should use the announced size');
    const aspects = service.messages.filter((m) => m.op === 'uniform' && m.ref === hud.ref && m.name === 'u_aspect');
    assert.strictEqual(Number(aspects[aspects.length - 1].v), 2, 'HUD aspect should match the announced size');

    /* 2. Each target gets the atlas once per connection */
    assert.strictEqual(service.frames, 2);

    /* 3. Settings that did not change are not sent again */
    service.messages.length = 0;
    snow.apply(cfg, phys, false);
    await wait(30);
    assert.strictEqual(service.messages.filter((m) => m.name === 'u_params').length, 0);

    /* 4. Refusals and layer errors reach the log */
    service.emit({ ev: 'error', op: 'layer', ref: hud.ref, reason: 'shader compile failed' });
    service.emit({ ev: 'layer', ref: hud.ref, state: 'error', reason: 'renderer refused it' });
    await wait(30);
    assert.ok(warnings.some((m) => m.includes('shader compile failed')), 'refusal should be logged');
    assert.ok(warnings.some((m) => m.includes('renderer refused it')), 'layer error should be logged');

    /* 5. Losing the service is reported */
    assert.strictEqual(snow.connected, true);
    service.stop();
    await wait(50);
    assert.strictEqual(snow.connected, false, 'must notice the service is gone');
    assert.strictEqual(snow.hudState, 'disconnected');
    snow.close();

    /* 6. A quarantined app says so */
    const guard = await startService({ ev: 'quarantine', reason: 'display went away twice' });
    const held = new ClusterSnow({ socketPath: sockPath, log: log });
    held.connect();
    await wait(50);
    assert.ok(warnings.some((m) => m.includes('display went away twice')), 'quarantine should be logged');
    held.close();
    guard.stop();

    console.log('test_cluster_events.js: ALL PASSED');
}

main()
    .catch((err) => { console.error(err); process.exitCode = 1; })
    .then(() => { if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath); process.exit(); });
