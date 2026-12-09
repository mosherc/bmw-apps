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
const SESSION_IFACE = 'de.bmw.infotainment.personalization.SessionManager';
const SESSION_INSTANCE = 'de.bmw.infotainment.personalization.SessionManager';
const SESSION_FIELD = 'currentUserAccountReference';
const SESSION_EVENT = 'currentUserOnChange';
const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@+={}-]{0,127}$/;

function decodeProfileId(msg) {
    const id = msg && typeof msg === 'object' ? msg[SESSION_FIELD] : msg;
    return typeof id === 'string' && PROFILE_ID_RE.test(id) ? id : null;
}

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
        this._profileTimer = null;
        this._stopped = false;
        this.gLat = 0;
        this.gLong = 0;
        this.speedKmh = 0;
        this.isNight = false;
        this.profileId = null;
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

        this._watchProfile();
    }

    stop() {
        this._stopped = true;
        if (this._profileTimer) {
            clearInterval(this._profileTimer);
            this._profileTimer = null;
        }
        this._proxies.forEach((p) => {
            try {
                if (p && typeof p.destroy === 'function') p.destroy();
            } catch (e) {
                /* ignore */
            }
        });
        this._proxies = [];
    }

    _handleProfile(raw) {
        const id = decodeProfileId(raw);
        if (!id || id === this.profileId) return;
        this.profileId = id;
        this._log.info('bmw_snow: active driver profile -> ' + id);
        this.emit('profile', id);
    }

    _watchProfile() {
        let proxy;
        Promise.resolve()
            .then(() => this._someip.buildTypedProxy(SESSION_IFACE, SESSION_INSTANCE))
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
                const field = proxy[SESSION_FIELD];
                const ev = proxy[SESSION_EVENT];
                const readNow = () => {
                    if (this._stopped || !field || typeof field.getValue !== 'function') return;
                    Promise.resolve(field.getValue())
                        .then((v) => this._handleProfile(v))
                        .catch(() => {});
                };
                if (ev && typeof ev.subscribe === 'function') {
                    Promise.resolve(ev.subscribe((v) => {
                        this._handleProfile(v);
                        readNow();
                    })).catch(() => {});
                }
                if (field && typeof field.subscribe === 'function') {
                    Promise.resolve(field.subscribe((v) => this._handleProfile(v))).catch(() => {});
                }
                readNow();
                if (!this._profileTimer) {
                    this._profileTimer = setInterval(readNow, 3000);
                }
            })
            .catch((err) => {
                this._log.warn('bmw_snow SessionManager: ' + (err && err.message));
            });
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
    decodeProfileId,
    CarSignals,
};
