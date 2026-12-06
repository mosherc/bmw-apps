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
        this.effects = [];
        this.uniforms = {};
        this.dropped = [];
    }
    connect() {}
    close() {}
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
assert.strictEqual(mock.effects[0].target, 'panel');
assert.strictEqual(mock.effects[0].w, 1920);
assert.strictEqual(mock.effects[0].h, 720);
assert.strictEqual(mock.effects[0].blend, 'alpha');
assert.strictEqual(mock.effects[0].time, true);
assert.strictEqual(mock.effects[1].target, 'hud');
assert.strictEqual(mock.effects[1].w, 800);
assert.strictEqual(mock.effects[1].h, 480);

/* Start driving -> parked-only HUD layer is dropped while cluster stays active */
const physDriving = { driftX: 4.5, driftY: 2.0, velX: 2.2, velY: 1.6, speedKmh: 45 };
cs.apply(cfg, physDriving, false);
assert.strictEqual(mock.dropped.length, 1, 'HUD layer should drop when moving in parked-only mode');
assert.strictEqual(mock.dropped[0], mock.effects[1].ref);
assert.deepStrictEqual(mock.uniforms[mock.effects[0].ref + ':u_vel'].v, [2.2, 1.6]);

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
