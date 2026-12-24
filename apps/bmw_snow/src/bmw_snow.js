// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * bmw_snow - G-force-reactive GPU snowfall across all three BMW iDrive 7 screens:
 *  - Centre display (1920x720 click-through over Home, menus, and CarPlay via bmw-snow-overlay)
 *  - Digital instrument cluster (1920x720 panel or 1088x480 map area via cluster-render)
 *  - Windshield HUD (800x480 via cluster-render, with Parked-only / Subtle safety modes)
 *
 * Runs on boot (mguAppStartType: autostart) and keeps physics + overlays alive in the
 * background even after you leave the Snowfall settings screen.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const logging = require('oap-sdk/src/logging/logging');
const someipBuilders = require('oap-sdk/src/someip/someipBuilders');

const {
    SNOW_WHEN,
    CLUSTER_MODES,
    HUD_MODES,
    INTENSITIES,
    PALETTES,
    FLAKE_SIZES,
    visualParams,
    isFreezing,
    isSnowing,
    snowsNow,
    SettingsStore,
} = require('./settings.js');
const { SnowPhysics } = require('./physics.js');
const { ClusterSnow } = require('./cluster_snow.js');
const { CenterOverlayClient } = require('./center_client.js');
const { CarSignals } = require('./signals.js');

const logger = logging.getSDKLogger();

const STATE_NAME = 'ST_OnlineApps_BmwSnow';
const PRESS_DEDUPE_MS = 350;
const TICK_MS = 33;             /* 30 Hz physics & uniform updates, matching the cluster's time_fps */
const UI_REFRESH_MS = 400;      /* Live telemetry label refresh while screen is visible */

const COMP = {
    HEAD_SCREENS: 'snowHeadScreens',
    ENABLED: 'snowEnabled',
    SNOW_WHEN: 'snowWhen',
    SNOW_WHEN_STATUS: 'snowWhenStatus',
    SYNC_PROFILES: 'snowSyncProfiles',
    CENTER: 'snowCenter',
    CLUSTER: 'snowCluster',
    HUD: 'snowHud',
    STATUS_SCREENS: 'snowStatusScreens',
    HEAD_LOOK: 'snowHeadLook',
    INTENSITY: 'snowIntensity',
    PALETTE: 'snowPalette',
    FLAKE_SIZE: 'snowFlakeSize',
    OPACITY: 'snowOpacity',
    HEAD_PHYSICS: 'snowHeadPhysics',
    GFORCE: 'snowGforce',
    GSENS: 'snowGsens',
    FLIP_LAT: 'snowFlipLat',
    SPEED_WIND: 'snowSpeedWind',
    TELEMETRY: 'snowTelemetry',
};

function fmtSigned(n) {
    const v = Number(n) || 0;
    return (v >= 0 ? '+' : '') + v.toFixed(2);
}

function fmtOutside(c) {
    return c + ' \u00b0C (' + Math.round(c * 9 / 5 + 32) + ' \u00b0F) outside';
}

class BmwSnowApp extends OnlineApp {
    constructor() {
        super();
        this._state = null;
        this._components = {};
        this._actionById = {};
        this._lastPress = {};
        this._written = {};
        this._visible = false;
        this._sawForeground = false;
        this._shutdownPromise = null;

        const dataCandidates = [
            path.resolve(__dirname, '..', '..', 'data'),
            path.resolve(process.cwd(), '..', 'data'),
            path.join(process.cwd(), 'data'),
        ];
        const dataDir = dataCandidates.find((d) => fs.existsSync(d)) || dataCandidates[1];
        this._logFile = path.join(dataDir, 'snow.log');
        this._rhmiReady = false;
        this._rhmiPromise = null;
        this._opening = null;
        this._store = new SettingsStore(path.join(dataDir, 'settings.json'), logger);
        this._cfg = this._store.load();

        const diagLog = {
            info: (m) => { logger.info(m); this._diag('INFO ' + m); },
            warn: (m) => { logger.warn(m); this._diag('WARN ' + m); },
            error: (m) => { logger.error(m); this._diag('ERR ' + m); },
        };

        this._physics = new SnowPhysics();
        this._signals = new CarSignals(someipBuilders, diagLog);
        this._cluster = new ClusterSnow({ log: diagLog });
        this._center = new CenterOverlayClient({ log: diagLog });

        this._tickTimer = null;
        this._uiTimer = null;
        this._lastTickMs = Date.now();
        this._lastCenterSent = 0;
        this._outside = { freezing: false, snowing: false };
        this._lastSnowS = null;
        this._snowing = false;

        this._cluster.on('change', () => {
            this._diag('cluster change: connected=' + this._cluster.connected +
                ' cluster=' + this._cluster.clusterState + ' hud=' + this._cluster.hudState);
            this._render();
        });
        this._center.on('change', () => this._render());
        this._signals.on('profile', (profileId) => this._onProfileChanged(profileId));

        this.on('initialized', () => {
            this._appInitialized()
                .catch((err) => logger.error('bmw_snow init failed: ' + (err && err.message)));
        });
        this.on('shutdown', (reason) => this._handleShutdown(reason));
        this.on('error', (err) => logger.warn('bmw_snow OnlineApp error: ' + (err && err.message)));
        this.on('entryPointExecute', (uuid) => this._onEntryPointExecute(uuid));
        this.on('changeVisibility', (data) => {
            if (data && data.visible === false) {
                this._setVisible(false);
            }
        });
    }

    _diag(msg) {
        try {
            const line = new Date().toISOString() + ' ' + msg + '\n';
            try {
                const st = fs.statSync(this._logFile);
                if (st.size > 65536) fs.writeFileSync(this._logFile, '');
            } catch (e) { /* first write */ }
            fs.appendFileSync(this._logFile, line);
        } catch (e) { /* ignore */ }
    }

    _waitForRhmi(maxMs) {
        if (this.rhmiApplication) return Promise.resolve(this.rhmiApplication);
        const deadline = Date.now() + (maxMs || 15000);
        return new Promise((resolve) => {
            const poll = () => {
                if (this.rhmiApplication || this._shutdownPromise) {
                    resolve(this.rhmiApplication || null);
                    return;
                }
                if (Date.now() >= deadline) {
                    resolve(null);
                    return;
                }
                setTimeout(poll, 100);
            };
            poll();
        });
    }

    _ensureRhmiReady() {
        if (this._rhmiReady) return Promise.resolve(true);
        if (this._rhmiPromise) return this._rhmiPromise;
        if (!this.rhmiApplication) return Promise.resolve(false);
        this._rhmiPromise = this._setupRhmi()
            .then(() => this._registerEntryPoints())
            .then(() => {
                this._rhmiReady = true;
                this._diag('RHMI ready & entry point mapped');
                return true;
            })
            .catch((err) => {
                this._rhmiPromise = null;
                this._diag('RHMI setup error: ' + (err && (err.stack || err.message || err)));
                logger.error('bmw_snow RHMI setup failed: ' + (err && err.message));
                return false;
            });
        return this._rhmiPromise;
    }

    _appInitialized() {
        logger.info('bmw_snow starting (all-screens snowfall + G-force physics)');
        this._diag('initialized event fired (startReason=' + this.startReason + ', hasRhmi=' + (!!this.rhmiApplication) + ')');
        this._startEngine();

        const foregroundStart = this._startedForeground();
        return this._waitForRhmi(15000)
            .then((rhmi) => {
                if (!rhmi) {
                    this._diag('no RhmiApplication after wait; running headless');
                    return this.initialized();
                }
                return this._ensureRhmiReady()
                    .then(() => {
                        if (foregroundStart) {
                            this.registerActive();
                        }
                        return this.initialized();
                    })
                    .then(() => {
                        if (foregroundStart) {
                            this._sawForeground = true;
                            this._setVisible(true);
                        }
                        const lastUuid = this.getLastExecutedEntryPointUuid &&
                            this.getLastExecutedEntryPointUuid();
                        return lastUuid ? this._onEntryPointExecute(lastUuid) : undefined;
                    });
            });
    }

    _startedForeground() {
        const FOREGROUND_REASONS = ['ENTRY_POINT', 'LUM', 'BOOKMARK',
            'START_WIDGET', 'TRIGGER_HMI', 'SPEECH_COMMAND'];
        const data = this.getVisibilityData && this.getVisibilityData();
        const reason = (data && data.reason) || this.startReason;
        return FOREGROUND_REASONS.indexOf(reason) >= 0;
    }

    _startEngine() {
        this._signals.start();
        this._cluster.connect();
        this._center.connect();
        this._lastTickMs = Date.now();
        this._pushAll(true);

        if (!this._tickTimer) {
            this._tickTimer = setInterval(() => this._tick(), TICK_MS);
        }
    }

    _tick() {
        if (this._shutdownPromise) return;
        const now = Date.now();
        const dt = (now - this._lastTickMs) / 1000;
        this._lastTickMs = now;

        this._physics.setSignals({
            gLat: this._signals.gLat,
            gLong: this._signals.gLong,
            speedKmh: this._signals.speedKmh,
        });

        const vp = visualParams(this._cfg);
        const snap = this._physics.step(dt, {
            gForceEnabled: this._cfg.gForceEnabled,
            gSensitivity: vp.gSensitivity,
            flipLat: this._cfg.flipLat,
            speedWind: this._cfg.speedWind,
        });

        this._updateOutside();
        if (snowsNow(this._cfg, this._outside) !== this._snowing) this._pushAll(true);
        if (!this._snowing) return;

        /* Always keep Cluster & HUD uniforms smoothly integrated */
        this._cluster.apply(this._cfg, snap, this._signals.isNight);

        /* The overlay moves the snow itself between updates: every tick while
         * moving/turning, 2 Hz while parked (it calms the wind after 1.5 s of silence) */
        const activeMotion = Math.abs(snap.velX) > 0.02 || snap.speedKmh > 1.0;
        if (activeMotion || (now - this._lastCenterSent) >= 500) {
            this._sendCenter(snap, vp);
            this._lastCenterSent = now;
        }
    }

    _updateOutside() {
        const nowS = process.uptime();
        if (this._signals.weather === 'SNOW') this._lastSnowS = nowS;
        this._outside.freezing = isFreezing(this._signals.outsideC, this._outside.freezing);
        this._outside.snowing = isSnowing(this._lastSnowS, nowS);
    }

    _sendCenter(snap, vp) {
        this._center.sendState({
            enabled: this._snowing && this._cfg.centerEnabled,
            density: vp.density,
            size: vp.size,
            opacity: vp.opacity,
            palette: vp.paletteIndex,
            velX: snap.velX,
            velY: snap.velY,
        });
    }

    _pushAll(forceCenter) {
        const vp = visualParams(this._cfg);
        const snap = this._physics.snapshot();
        this._snowing = snowsNow(this._cfg, this._outside);
        this._cluster.apply(Object.assign({}, this._cfg, { enabled: this._snowing }), snap, this._signals.isNight);
        if (forceCenter) {
            this._sendCenter(snap, vp);
            this._lastCenterSent = Date.now();
        }
    }

    _updateCfg(patch) {
        this._cfg = this._store.update(patch);
        this._pushAll(true);
        this._render();
    }

    _toggleSyncProfiles() {
        const nextSync = !this._store.isSynced();
        this._diag('syncProfiles -> ' + nextSync + ' (profile=' + (this._store.getProfileId() || 'unknown') + ')');
        this._cfg = this._store.setSyncProfiles(nextSync);
        this._pushAll(true);
        this._render();
    }

    _onProfileChanged(profileId) {
        const res = this._store.setProfile(profileId);
        this._cfg = res.cfg;
        this._diag('profile switched -> ' + profileId + ' synced=' + this._store.isSynced() + ' cfgChanged=' + res.changed);
        if (res.changed) {
            this._pushAll(true);
        }
        this._render();
    }

    /* ---- RHMI ---- */
    _setupRhmi() {
        const rhmi = this.rhmiApplication;
        this._state = rhmi.getByName(STATE_NAME);
        if (!this._state) {
            return Promise.reject(new Error('uiDescription has no ' + STATE_NAME));
        }

        const names = Object.keys(COMP).map((k) => COMP[k]);
        names.forEach((name) => { this._components[name] = rhmi.getByName(name); });
        const missing = names.filter((n) => !this._components[n]);
        if (missing.length) {
            return Promise.reject(new Error('uiDescription lacks ' + missing.join(', ')));
        }

        this._bindCheck(COMP.ENABLED, () => this._updateCfg({ enabled: !this._cfg.enabled }));
        this._bindCheck(COMP.SYNC_PROFILES, () => this._toggleSyncProfiles());
        this._bindCheck(COMP.CENTER, () => this._updateCfg({ centerEnabled: !this._cfg.centerEnabled }));
        this._bindCheck(COMP.GFORCE, () => this._updateCfg({ gForceEnabled: !this._cfg.gForceEnabled }));
        this._bindCheck(COMP.FLIP_LAT, () => this._updateCfg({ flipLat: !this._cfg.flipLat }));
        this._bindCheck(COMP.SPEED_WIND, () => this._updateCfg({ speedWind: !this._cfg.speedWind }));

        this._bindDropdown(COMP.SNOW_WHEN, SNOW_WHEN, (v) => this._updateCfg({ snowWhen: v }));
        this._bindDropdown(COMP.CLUSTER, CLUSTER_MODES, (v) => this._updateCfg({ clusterMode: v }));
        this._bindDropdown(COMP.HUD, HUD_MODES, (v) => this._updateCfg({ hudMode: v }));
        this._bindDropdown(COMP.INTENSITY, INTENSITIES, (v) => this._updateCfg({ intensity: v }));
        this._bindDropdown(COMP.PALETTE, PALETTES, (v) => this._updateCfg({ palette: v }));
        this._bindDropdown(COMP.FLAKE_SIZE, FLAKE_SIZES, (v) => this._updateCfg({ flakeSize: v }));

        this._bindSlider(COMP.OPACITY, (step) => this._updateCfg({ opacityStep: step }));
        this._bindSlider(COMP.GSENS, (step) => this._updateCfg({ gSensStep: step }));

        rhmi.on('userEvent', (ev) => {
            const entry = ev && ev.eventType === 'ACTION' && this._actionById[Number(ev.sourceId)];
            if (entry) this._press(entry.name, entry.handler);
        });

        rhmi.on('applicationStackChanged', (stack) => {
            const keys = stack && typeof stack === 'object' ? Object.keys(stack) : [];
            if (!keys.length) return;
            if (Object.prototype.hasOwnProperty.call(stack, 'ROOT_APP')) {
                this._sawForeground = true;
                this._setVisible(true);
            } else if (this._sawForeground) {
                this._setVisible(false);
            }
        });

        const pushResources = (this._state && typeof this._state.updateResources === 'function')
            ? Promise.resolve(this._state.updateResources()).catch((err) => {
                this._diag('updateResources warn: ' + (err && err.message));
            })
            : Promise.resolve();

        return pushResources.then(() => {
            this._render();
        });
    }

    _bindCheck(name, handler) {
        const comp = this._components[name];
        let id = null;
        try { id = comp.getId(); } catch (e) { id = null; }
        const wrapped = () => {
            delete this._written['selected:' + name];
            handler();
        };
        if (id !== null) this._actionById[Number(id)] = { name: name, handler: wrapped };
        comp.on('action', () => this._press(name, wrapped));
    }

    _bindDropdown(name, list, onChoice) {
        this._components[name].on('action', (ev) => this._press(name, () => {
            delete this._written['cell:' + name + ':SelectedItem'];
            const idx = ev && typeof ev.row === 'number' ? ev.row : 0;
            if (idx >= 0 && idx < list.length) onChoice(list[idx]);
        }));
    }

    _bindSlider(name, onStep) {
        this._components[name].on('changed', (step) => {
            if (step !== this._written['cell:' + name + ':0:Value']) {
                delete this._written['cell:' + name + ':0:Value'];
                onStep(step);
                setImmediate(() => this._render());
            }
        });
    }

    _press(name, handler) {
        const now = Date.now();
        if (now - (this._lastPress[name] || 0) < PRESS_DEDUPE_MS) return;
        this._lastPress[name] = now;
        try { handler(); } catch (err) {
            logger.warn('bmw_snow action ' + name + ' failed: ' + (err && err.message));
        }
    }

    _registerEntryPoints() {
        const descriptions = (this.appDescription &&
            this.appDescription.application.entryPoints) || [];
        const ours = this.getEntryPoints().find(
            (ep) => descriptions.some((d) => d.uuid === ep.getDescription().uuid));
        if (!ours) {
            return Promise.reject(new Error('no entry point handed over by manager'));
        }
        const desc = ours.getDescription();
        return ours.init()
            .then(() => this.rhmiApplication.mapEntryState(desc.uuid, this._state))
            .then(() => ours.setAvailability('ENABLED').catch((err) => {
                this._diag('setAvailability warn: ' + (err && err.message));
            }));
    }

    _onEntryPointExecute(uuid) {
        this._diag('entryPointExecute uuid=' + uuid + ' hasRhmi=' + (!!this.rhmiApplication));
        if (this._shutdownPromise || !uuid) return Promise.resolve();
        if (this._opening) return this._opening;
        this._opening = this._waitForRhmi(5000)
            .then((rhmi) => {
                if (!rhmi) return undefined;
                return this._ensureRhmiReady().then(() => {
                    this._sawForeground = true;
                    this._setVisible(true);
                    const updateRes = (this._state && typeof this._state.updateResources === 'function')
                        ? Promise.resolve(this._state.updateResources()).catch(() => {})
                        : Promise.resolve();
                    const tryOpen = () => {
                        if (this.rhmiApplication.openEntryState) {
                            return Promise.resolve(this.rhmiApplication.openEntryState(uuid))
                                .catch((err) => {
                                    this._diag('openEntryState retry after remap: ' + (err && err.message));
                                    return Promise.resolve(this.rhmiApplication.mapEntryState(uuid, this._state))
                                        .then(() => this.rhmiApplication.openEntryState(uuid));
                                });
                        }
                        return Promise.resolve(this.rhmiApplication.openState(STATE_NAME));
                    };
                    return updateRes
                        .then(() => tryOpen())
                        .then(() => {
                            this._diag('entry state opened');
                            this._render();
                        })
                        .catch((err) => {
                            this._diag('openEntryState failed: ' + (err && err.message));
                            logger.warn('bmw_snow openEntryState failed: ' + (err && err.message));
                        });
                });
            })
            .then(() => { this._opening = null; }, () => { this._opening = null; });
        return this._opening;
    }

    _setVisible(visible) {
        if (this._visible === visible) return;
        this._visible = visible;
        const reports = visible
            ? [this.registerActive(), this.registerHmiVisible()]
            : [this.unregisterHmiVisible(), this.registerInactive()];
        reports.forEach((r) => Promise.resolve(r).catch(() => {}));

        if (visible) {
            this._center.requestStatus();
            this._render();
            if (!this._uiTimer) {
                this._uiTimer = setInterval(() => {
                    this._center.requestStatus();
                    this._renderLive();
                }, UI_REFRESH_MS);
            }
        } else if (this._uiTimer) {
            clearInterval(this._uiTimer);
            this._uiTimer = null;
        }
    }

    _write(name, text) {
        if (this._written[name] !== text) {
            this._written[name] = text;
            Promise.resolve(this._components[name].setValue(0, 'Text', text, 'Text')).catch(() => {});
        }
    }

    _writeCell(name, cell, value, type, row) {
        const key = 'cell:' + name + ':' + (row == null ? '' : row + ':') + cell;
        if (this._written[key] !== value) {
            this._written[key] = value;
            const comp = this._components[name];
            Promise.resolve(cell === 'Value' && comp.setStepValue
                ? comp.setStepValue(value)
                : (row == null ? comp.setValue(cell, value, type) : comp.setValue(row, cell, value, type)))
                .catch(() => {});
        }
    }

    _setSelected(name, selected) {
        const key = 'selected:' + name;
        if (this._written[key] !== selected) {
            this._written[key] = selected;
            Promise.resolve(this._components[name].setValue(0, 'eParam_RowSelected', selected, 'Bool')).catch(() => {});
        }
    }

    _setEnabled(name, enabled) {
        const key = 'enabled:' + name;
        if (this._written[key] !== enabled) {
            this._written[key] = enabled;
            const comp = this._components[name];
            Promise.resolve(comp.setEnabled
                ? comp.setEnabled(enabled)
                : comp.setProperty('Enabled', enabled ? 1 : 0, 'UInt')).catch(() => {});
        }
    }

    _setShown(name, shown) {
        const key = 'shown:' + name;
        if (this._written[key] !== shown) {
            this._written[key] = shown;
            Promise.resolve(this._components[name].setProperty('Visible', shown ? 1 : 0, 'UInt')).catch(() => {});
        }
    }

    _renderSnowWhen() {
        const explain = this._cfg.enabled && this._cfg.snowWhen !== 'always';
        this._setShown(COMP.SNOW_WHEN_STATUS, explain);
        if (!explain) return;
        this._write(COMP.SNOW_WHEN_STATUS,
            this._cfg.snowWhen === 'freezing' ? this._freezingStatus() : this._snowingStatus());
    }

    _freezingStatus() {
        const outsideC = this._signals.outsideC;
        return (this._snowing ? 'Snowing: ' : 'Waiting: ') +
            (outsideC === null ? 'no outside temperature' : fmtOutside(outsideC));
    }

    _snowingStatus() {
        if (this._snowing) return 'Snowing outside';
        return this._signals.weather === null ? "Waiting: can't tell if it's snowing" : 'Waiting: no snow detected';
    }

    _renderLive() {
        if (!this._state || !this._visible || this._shutdownPromise) return;
        const snap = this._physics.snapshot();
        const dir = snap.windAngleDeg > 2 ? 'right' : (snap.windAngleDeg < -2 ? 'left' : 'straight');
        const mph = snap.speedMph === null ? '--' : Math.round(snap.speedMph);
        const tel = 'Live: ' + mph + ' mph | Lat ' + fmtSigned(snap.latG) +
            'g | Long ' + fmtSigned(snap.longG) + 'g | Wind ' + Math.abs(snap.windAngleDeg) + ' deg ' + dir;
        this._write(COMP.TELEMETRY, tel);
        this._renderSnowWhen();

        const ctr = !this._center.connected
            ? 'not installed'
            : (this._center.status.yielding ? 'paused (camera)'
                : (this._center.status.visible ? 'on (' + Math.round(this._center.status.fps) + ' fps)' : 'off'));
        const cl = this._cluster.connected ? this._cluster.clusterState : 'waiting';
        const hd = this._cluster.connected ? this._cluster.hudState : 'waiting';
        this._write(COMP.STATUS_SCREENS, 'Screens: Center ' + ctr + ' | Cluster ' + cl + ' | HUD ' + hd);
    }

    _render() {
        if (!this._state || this._shutdownPromise) return;
        const c = this._cfg;
        const on = c.enabled;

        this._setSelected(COMP.ENABLED, on);
        this._setSelected(COMP.SYNC_PROFILES, this._store.isSynced());
        this._setSelected(COMP.CENTER, c.centerEnabled);
        this._setSelected(COMP.GFORCE, c.gForceEnabled);
        this._setSelected(COMP.FLIP_LAT, c.flipLat);
        this._setSelected(COMP.SPEED_WIND, c.speedWind);

        this._writeCell(COMP.SNOW_WHEN, 'SelectedItem', Math.max(0, SNOW_WHEN.indexOf(c.snowWhen)), 'UInt', null);
        this._writeCell(COMP.CLUSTER, 'SelectedItem', Math.max(0, CLUSTER_MODES.indexOf(c.clusterMode)), 'UInt', null);
        this._writeCell(COMP.HUD, 'SelectedItem', Math.max(0, HUD_MODES.indexOf(c.hudMode)), 'UInt', null);
        this._writeCell(COMP.INTENSITY, 'SelectedItem', Math.max(0, INTENSITIES.indexOf(c.intensity)), 'UInt', null);
        this._writeCell(COMP.PALETTE, 'SelectedItem', Math.max(0, PALETTES.indexOf(c.palette)), 'UInt', null);
        this._writeCell(COMP.FLAKE_SIZE, 'SelectedItem', Math.max(0, FLAKE_SIZES.indexOf(c.flakeSize)), 'UInt', null);

        const opPct = 20 + c.opacityStep * 10;
        this._writeCell(COMP.OPACITY, 'TextDescription', 'Brightness: ' + opPct + '%', 'Text', 0);
        this._writeCell(COMP.OPACITY, 'Value', c.opacityStep, 'SInt', 0);

        const gsPct = c.gSensStep * 20;
        this._writeCell(COMP.GSENS, 'TextDescription', 'G-Force Strength: ' + gsPct + '%', 'Text', 0);
        this._writeCell(COMP.GSENS, 'Value', c.gSensStep, 'SInt', 0);

        [COMP.SNOW_WHEN, COMP.CENTER, COMP.CLUSTER, COMP.HUD, COMP.INTENSITY, COMP.PALETTE,
            COMP.FLAKE_SIZE, COMP.OPACITY, COMP.GFORCE, COMP.SPEED_WIND]
            .forEach((n) => this._setEnabled(n, on));
        this._setEnabled(COMP.GSENS, on && c.gForceEnabled);
        this._setEnabled(COMP.FLIP_LAT, on && c.gForceEnabled);

        this._renderLive();
    }

    _handleShutdown(reason) {
        if (this._shutdownPromise) return this._shutdownPromise;
        logger.info('bmw_snow shutting down: ' + reason);
        if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = null; }
        if (this._uiTimer) { clearInterval(this._uiTimer); this._uiTimer = null; }
        this._signals.stop();
        this._cluster.close();
        this._center.close();
        this._shutdownPromise = Promise.resolve()
            .then(() => (this.destroyBundles ? this.destroyBundles().catch(() => {}) : undefined))
            .then(() => process.exit(0));
        return this._shutdownPromise;
    }
}

const app = new BmwSnowApp();
app._diag('calling app.start() v1.0.9');
app.start().catch((err) => {
    app._diag('app.start() rejected: ' + (err && (err.stack || err.message || err)));
    logger.error('bmw_snow failed to start: ' + (err && err.message));
});

module.exports = BmwSnowApp;
