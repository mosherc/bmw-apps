// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

/**
 * Read-only BMW SOME-IP signal subscriber for live vehicle dynamics:
 *  - CDS2: statusLateralAccelerationMassCenter, statusLongitudinalAccelerationMassCenter
 *  - Vehicle2: statusCarSpeed2
 *  - Vehicle: statusDayNightChangeOver
 */

const EventEmitter = require('events');

const G0 = 9.80665;

function scaleRaw(raw, factor, offset, invalid) {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw === invalid) return null;
    return raw * factor + offset;
}

function decodeLatG(msg) {
    const a = scaleRaw(msg && msg.lateralAccelerationCentreOfGravity, 0.002, -65, 65535);
    return a === null ? null : a / G0;
}

function decodeLongG(msg) {
    const a = scaleRaw(msg && msg.longitudinalAccelerationCentreOfGravity, 0.002, -65, 65535);
    return a === null ? null : a / G0;
}

function decodeSpeedKmh(msg) {
    return scaleRaw(msg && msg.speedVehicleCentreOfGravity, 0.015625, 0, 65535);
}

function decodeIsNight(msg) {
    if (!msg) return null;
    const raw = msg.dayNightChangeOver !== undefined ? msg.dayNightChangeOver : msg;
    if (typeof raw === 'number') return raw === 1 || raw === 2;
    const s = String(raw).toUpperCase();
    if (s.indexOf('NIGHT') >= 0) return true;
    if (s.indexOf('DAY') >= 0) return false;
    return null;
}

class CarSignals extends EventEmitter {
    constructor(someipBuilders, log) {
        super();
        this._someip = someipBuilders;
        this._log = log || { info: function () {}, warn: function () {} };
        this._proxies = [];
        this._stopped = false;
        this.gLat = 0;
        this.gLong = 0;
        this.speedKmh = 0;
        this.isNight = false;
        this.live = false;
    }

    start() {
        this._stopped = false;
        if (!this._someip || typeof this._someip.buildTypedProxy !== 'function') {
            this._log.warn('bmw_snow: someipBuilders unavailable; running with static 0g signals');
            return;
        }

        this._watch('de.bmw.infotainment.vehicle.CDS2', '1', {
            statusLateralAccelerationMassCenter: (v) => {
                const g = decodeLatG(v);
                if (g !== null) {
                    this.gLat = g;
                    this.live = true;
                    this.emit('signal');
                }
            },
            statusLongitudinalAccelerationMassCenter: (v) => {
                const g = decodeLongG(v);
                if (g !== null) {
                    this.gLong = g;
                    this.live = true;
                    this.emit('signal');
                }
            },
        });

        this._watch('de.bmw.infotainment.vehicle.Vehicle2', '1', {
            statusCarSpeed2: (v) => {
                const kmh = decodeSpeedKmh(v);
                if (kmh !== null) {
                    this.speedKmh = kmh;
                    this.live = true;
                    this.emit('signal');
                }
            },
        });

        this._watch('de.bmw.infotainment.vehicle.Vehicle', '1', {
            statusDayNightChangeOver: (v) => {
                const n = decodeIsNight(v);
                if (n !== null) {
                    this.isNight = n;
                    this.emit('signal');
                }
            },
        });
    }

    stop() {
        this._stopped = true;
        this._proxies.forEach((p) => {
            try {
                if (p && typeof p.destroy === 'function') p.destroy();
            } catch (e) {
                /* ignore */
            }
        });
        this._proxies = [];
    }

    _watch(iface, instance, attrs) {
        let proxy;
        Promise.resolve()
            .then(() => this._someip.buildTypedProxy(iface, instance))
            .then((p) => {
                proxy = p;
                if (this._stopped) return null;
                this._proxies.push(proxy);
                return proxy.init();
            })
            .then(() => {
                if (this._stopped || !proxy) return null;
                return proxy.waitUntilAvailable();
            })
            .then(() => {
                if (this._stopped || !proxy) return null;
                Object.keys(attrs).forEach((name) => {
                    const attr = proxy[name];
                    if (!attr) return;
                    const handler = attrs[name];
                    if (typeof attr.subscribe === 'function') {
                        Promise.resolve(attr.subscribe(handler)).catch(() => {});
                    }
                    if (typeof attr.getValue === 'function') {
                        Promise.resolve(attr.getValue()).then(handler).catch(() => {});
                    }
                });
            })
            .catch((err) => {
                this._log.warn('bmw_snow signal ' + iface + ': ' + (err && err.message));
            });
    }
}

module.exports = {
    decodeLatG,
    decodeLongG,
    decodeSpeedKmh,
    decodeIsNight,
    CarSignals,
};
