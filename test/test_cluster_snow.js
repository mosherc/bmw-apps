// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const { ClusterSnow } = require('../apps/bmw_snow/src/cluster_snow.js');
const { normalize } = require('../apps/bmw_snow/src/settings.js');

class MockClusterRender extends EventEmitter {
    constructor() {
        super();
        this.nextRef = 1;
        this.assets = [];
        this.pixelUploads = [];
        this.binds = [];
        this.effects = [];
        this.uniforms = {};
        this.dropped = [];
    }
    connect() {}
    close() {}
    asset(opts) {
        const ref = this.nextRef++;
        this.assets.push(Object.assign({ ref: ref }, opts));
        return ref;
    }
    pixels(ref, rects, buf) {
        this.pixelUploads.push({ ref: ref, rects: rects, len: buf ? buf.length : 0 });
        return true;
    }
    bind(ref, sampler, assetRef) {
        this.binds.push({ ref: ref, sampler: sampler, asset: assetRef });
    }
    effect(opts) {
        const ref = this.nextRef++;
        this.effects.push(Object.assign({ ref: ref }, opts));
        return ref;
    }
    uniform(ref, name, v, opts) {
        this.uniforms[ref + ':' + name] = { v: v, opts: opts };
    }
    drop(ref) {
        this.dropped.push(ref);
    }
}

const mock = new MockClusterRender();
const cs = new ClusterSnow({ client: mock });
const cfg = normalize({ enabled: true, clusterMode: 'panel', hudMode: 'parked', palette: 'ice' });
const physParked = { driftX: 1.2, driftY: 0.4, velX: 0.8, velY: 0.9, speedKmh: 0 };

/* Connect & apply while parked -> creates BOTH panel (1920x720) and hud (800x480) */
cs.apply(cfg, physParked, false);
assert.strictEqual(mock.effects.length, 2, 'should create panel + hud layers when parked');
assert.strictEqual(mock.assets.length, 2, 'should create r8 crystal atlas per target');
assert.strictEqual(mock.assets[0].format, 'r8');
assert.strictEqual(mock.pixelUploads[0].len, 256 * 256, 'atlas should be 256x256 r8');
assert.strictEqual(mock.binds.length, 2, 'each layer should bind u_atlas');
assert.strictEqual(mock.binds[0].sampler, 'u_atlas');
assert.strictEqual(mock.effects[0].target, 'panel');
assert.strictEqual(mock.effects[0].w, 1920);
assert.strictEqual(mock.effects[0].h, 720);
assert.strictEqual(mock.effects[0].blend, 'alpha');
assert.strictEqual(mock.effects[0].time_fps, 30);
assert.ok(Array.isArray(mock.uniforms[mock.effects[0].ref + ':u_aspect'].v), 'u_aspect must be an array');
assert.ok(Math.abs(mock.uniforms[mock.effects[0].ref + ':u_aspect'].v[0] - 1920 / 720) < 0.01);
assert.strictEqual(mock.effects[1].target, 'hud');
assert.strictEqual(mock.effects[1].w, 800);
assert.strictEqual(mock.effects[1].h, 480);

/* Start driving -> parked-only HUD layer is dropped while cluster stays active */
const physDriving = { driftX: 4.5, driftY: 2.0, velX: 2.2, velY: 1.6, speedKmh: 45 };
cs.apply(cfg, physDriving, false);
assert.strictEqual(mock.dropped.length, 1, 'HUD layer should drop when moving in parked-only mode');
assert.strictEqual(mock.dropped[0], mock.effects[1].ref);
assert.deepStrictEqual(mock.uniforms[mock.effects[0].ref + ':u_drift'].v, [4.5, 2.0]);

/* Stop-and-go creep must not rebuild the HUD layer over and over */
{
    const creep = new MockClusterRender();
    const snow = new ClusterSnow({ client: creep });
    [0, 2, 4, 2, 4, 2, 4, 2].forEach((speedKmh) => snow.apply(cfg, Object.assign({}, physParked, { speedKmh: speedKmh }), false));
    assert.strictEqual(creep.effects.filter((e) => e.target === 'hud').length, 1, 'HUD layer should not flap around walking pace');
    snow.apply(cfg, physParked, false);
    assert.strictEqual(creep.effects.filter((e) => e.target === 'hud').length, 2, 'HUD snow returns at a standstill');
}

/* Unknown speed: parked-only HUD snow stays off */
{
    const blind = new MockClusterRender();
    new ClusterSnow({ client: blind }).apply(cfg, Object.assign({}, physParked, { speedKmh: null }), false);
    assert.strictEqual(blind.effects.filter((e) => e.target === 'hud').length, 0, 'no HUD snow without a speed signal');
}

/* Switch cluster to map-only -> drops panel, creates map (1088x480) */
cs.apply(normalize({ enabled: true, clusterMode: 'map', hudMode: 'off' }), physDriving, false);
assert.strictEqual(mock.effects.length, 3);
assert.strictEqual(mock.effects[2].target, 'map');
assert.strictEqual(mock.effects[2].w, 1088);
assert.strictEqual(mock.effects[2].h, 480);

/* Turn snowfall off -> drops remaining layers */
cs.apply(normalize({ enabled: false }), physDriving, false);
assert.strictEqual(mock.dropped.length, 3);

console.log('test_cluster_snow.js: ALL PASSED');
