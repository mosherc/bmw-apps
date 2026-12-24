// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

/**
 * Read-only BMW SOME-IP signal subscriber for live vehicle dynamics:
 *  - CDS2: statusLateralAccelerationMassCenter, statusLongitudinalAccelerationMassCenter
 *  - Vehicle2: statusCarSpeed2
 *  - Vehicle: statusDayNightChangeOver
 *  - EnvironmentalInformation: ExteriorTemperature
 *  - Weather: RecognitionWeather (what the front camera sees)
 */

const EventEmitter = require('events');

const G0 = 9.80665;
const SESSION_IFACE = 'de.bmw.infotainment.personalization.SessionManager';
const SESSION_INSTANCE = 'de.bmw.infotainment.personalization.SessionManager';
const SESSION_FIELD = 'currentUserAccountReference';
const SESSION_EVENT = 'currentUserOnChange';
/* Waits between setup attempts for a signal, the last one repeated */
const RETRY_MS = [1000, 2000, 5000, 15000, 30000];
/* statusWeatherCamera by number; 255 is no reading */
const WEATHER = ['RAIN', 'SNOW', 'FOG', 'GLARE', 'CLEAR'];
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

function decodeOutsideC(msg) {
    return scaleRaw(msg && msg.temperatureExterior, 0.5, -40, 255);
}

function decodeWeather(msg) {
    const raw = msg && msg.statusWeatherCamera;
    const name = typeof raw === 'number' ? WEATHER[raw] : raw;
    return WEATHER.indexOf(name) >= 0 ? name : null;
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

function destroyProxy(proxy) {
    if (!proxy || typeof proxy.destroy !== 'function') return;
    new Promise((resolve) => resolve(proxy.destroy())).catch(() => {});
}

class CarSignals extends EventEmitter {
    constructor(someipBuilders, log, opts) {
        super();
        this._someip = someipBuilders;
        this._log = log || { info: function () {}, warn: function () {} };
        this._retryMs = (opts && opts.retryMs) || RETRY_MS;
        this._proxies = new Set();
        this._retryTimers = new Set();
        this._profileTimer = null;
        this._stopped = false;
        this.gLat = 0;
        this.gLong = 0;
        this.speedKmh = null;   /* null: unknown, which is not the same as parked */
        this.outsideC = null;   /* null: unknown */
        this.weather = null;    /* null: unknown, else one of WEATHER */
        this.isNight = false;
        this.profileId = null;
    }

    start() {
        this._stopped = false;
        if (!this._someip || typeof this._someip.buildTypedProxy !== 'function') {
            this._log.warn('bmw_snow: someipBuilders unavailable; running with static 0g signals');
            return;
        }

        this._watch('de.bmw.infotainment.vehicle.CDS2', {
            statusLateralAccelerationMassCenter: (v) => {
                const g = decodeLatG(v);
                if (g !== null) this.gLat = g;
            },
            statusLongitudinalAccelerationMassCenter: (v) => {
                const g = decodeLongG(v);
                if (g !== null) this.gLong = g;
            },
        });

        this._watch('de.bmw.infotainment.vehicle.Vehicle2', {
            statusCarSpeed2: (v) => { this.speedKmh = decodeSpeedKmh(v); },
        }, () => { this.speedKmh = null; });

        this._watch('de.bmw.infotainment.vehicle.Vehicle', {
            statusDayNightChangeOver: (v) => {
                const n = decodeIsNight(v);
                if (n !== null) this.isNight = n;
            },
        });

        this._watch('de.bmw.infrastructure.EnvironmentalInformation', {
            ExteriorTemperature: (v) => { this.outsideC = decodeOutsideC(v); },
        }, () => { this.outsideC = null; });

        this._watch('de.bmw.environmentalmodel.environmentalconditions.Weather', {
            RecognitionWeather: (v) => this._setWeather(decodeWeather(v)),
        }, () => this._setWeather(null));

        this._connect(SESSION_IFACE, SESSION_INSTANCE, (proxy) => this._followProfile(proxy));
    }

    stop() {
        this._stopped = true;
        if (this._profileTimer) {
            clearInterval(this._profileTimer);
            this._profileTimer = null;
        }
        this._retryTimers.forEach(clearTimeout);
        this._retryTimers.clear();
        this._proxies.forEach(destroyProxy);
        this._proxies.clear();
    }

    /* Sets a proxy up and hands it to onReady, starting over after any failure
     * (onLost first), with growing waits, until it works or stop(). */
    async _connect(iface, instance, onReady, onLost) {
        for (let attempt = 0; !this._stopped; attempt++) {
            let proxy = null;
            try {
                proxy = await this._someip.buildTypedProxy(iface, instance);
                if (this._stopped) {
                    destroyProxy(proxy);
                    return;
                }
                this._proxies.add(proxy);
                await proxy.init();
                await proxy.waitUntilAvailable();
                if (this._stopped) return;
                await onReady(proxy);
                if (attempt > 0) this._log.info('bmw_snow signal ' + iface + ': up after ' + attempt + ' retries');
                return;
            } catch (err) {
                if (this._stopped) return;
                if (attempt === 0) this._log.warn('bmw_snow signal ' + iface + ': ' + (err && err.message) + '; retrying');
            }
            this._proxies.delete(proxy);
            destroyProxy(proxy);
            if (onLost) onLost();
            await this._retryDelay(attempt);
        }
    }

    _retryDelay(attempt) {
        const ms = this._retryMs[Math.min(attempt, this._retryMs.length - 1)];
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this._retryTimers.delete(timer);
                resolve();
            }, ms);
            this._retryTimers.add(timer);
        });
    }

    /* handlers: attribute name -> called with each of its values */
    _watch(iface, handlers, onLost) {
        const follow = async (proxy, name) => {
            const attr = proxy[name];
            if (!attr) {
                this._log.warn('bmw_snow signal ' + iface + ' has no ' + name);
                return;
            }
            let notified = false;
            await attr.subscribe((value) => {
                notified = true;
                handlers[name](value);
            });
            /* Not every attribute can be read, and a change may already have come in */
            const value = await new Promise((resolve) => resolve(attr.getValue())).catch(() => undefined);
            if (!notified && value !== undefined) handlers[name](value);
        };
        /* Starts over only when every attribute failed: one refused must not cost the others */
        const followAll = async (proxy) => {
            const failures = [];
            const names = Object.keys(handlers);
            await Promise.all(names.map((name) => follow(proxy, name).catch((err) => failures.push({ name: name, err: err }))));
            if (failures.length === names.length) throw failures[0].err;
            failures.forEach((f) => this._log.warn('bmw_snow signal ' + iface + ' ' + f.name + ': ' + (f.err && f.err.message)));
        };
        this._connect(iface, '1', followAll, onLost);
    }

    _setWeather(weather) {
        if (weather === this.weather) return;
        this.weather = weather;
        this._log.info('bmw_snow: weather outside -> ' + (weather || 'unknown'));
    }

    _handleProfile(raw) {
        const id = decodeProfileId(raw);
        if (!id || id === this.profileId) return;
        this.profileId = id;
        this._log.info('bmw_snow: active driver profile -> ' + id);
        this.emit('profile', id);
    }

    _followProfile(proxy) {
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
    }
}

module.exports = {
    decodeLatG,
    decodeLongG,
    decodeSpeedKmh,
    decodeIsNight,
    decodeOutsideC,
    decodeWeather,
    decodeProfileId,
    CarSignals,
};
