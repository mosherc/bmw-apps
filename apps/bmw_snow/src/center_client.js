// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

/**
 * Drives the native bmw-snow-overlay Wayland/GLES2 centre-display daemon over
 * /run/bmw-snow/snow.sock (newline-delimited JSON). Reconnects cleanly if the
 * daemon restarts, and degrades silently if the optional tool is not installed.
 */

const net = require('net');
const EventEmitter = require('events');

const DEFAULT_SOCK = '/run/bmw-snow/snow.sock';
const BACKOFF_MS = [500, 1000, 2000, 4000];

class CenterOverlayClient extends EventEmitter {
    constructor(opts) {
        super();
        const o = opts || {};
        this._path = o.socketPath || DEFAULT_SOCK;
        this._log = o.log || { info: function () {}, warn: function () {} };
        this._sock = null;
        this._closed = false;
        this._retryIdx = 0;
        this._retryTimer = null;
        this._buf = '';
        this._lastPayload = null;
        this.connected = false;
        this.status = { visible: false, yielding: false, fps: 0 };
    }

    connect() {
        this._closed = false;
        this._open();
    }

    close() {
        this._closed = true;
        if (this._retryTimer) {
            clearTimeout(this._retryTimer);
            this._retryTimer = null;
        }
        if (this._sock) {
            this._sock.destroy();
            this._sock = null;
        }
        this.connected = false;
    }

    sendState(payload) {
        this._lastPayload = payload;
        if (!this.connected || !this._sock) return false;
        try {
            this._sock.write(JSON.stringify(payload) + '\n');
            return true;
        } catch (err) {
            return false;
        }
    }

    requestStatus() {
        if (!this.connected || !this._sock) return false;
        try {
            this._sock.write('{"op":"status"}\n');
            return true;
        } catch (err) {
            return false;
        }
    }

    _open() {
        if (this._closed || this._sock) return;
        const s = net.createConnection(this._path);
        this._sock = s;
        this._buf = '';

        s.on('connect', () => {
            this.connected = true;
            this._retryIdx = 0;
            this._log.info('bmw_snow: connected to bmw-snow-overlay');
            if (this._lastPayload) {
                this.sendState(this._lastPayload);
            } else {
                this.requestStatus();
            }
            this.emit('change');
        });

        s.on('data', (chunk) => {
            this._buf += chunk.toString('utf8');
            let nl;
            while ((nl = this._buf.indexOf('\n')) >= 0) {
                const line = this._buf.slice(0, nl).trim();
                this._buf = this._buf.slice(nl + 1);
                if (!line) continue;
                try {
                    const msg = JSON.parse(line);
                    if (msg && msg.ok) {
                        this.status = {
                            visible: !!msg.visible,
                            yielding: !!msg.yielding,
                            fps: typeof msg.fps === 'number' ? msg.fps : 0,
                        };
                        this.emit('change');
                    }
                } catch (e) {
                    /* ignore malformed status line */
                }
            }
            if (this._buf.length > 4096) this._buf = '';
        });

        s.on('error', () => {
            /* handled in close */
        });

        s.on('close', () => {
            const wasConnected = this.connected;
            this.connected = false;
            this._sock = null;
            if (wasConnected) this.emit('change');
            if (!this._closed) {
                const wait = BACKOFF_MS[Math.min(this._retryIdx, BACKOFF_MS.length - 1)];
                this._retryIdx++;
                this._retryTimer = setTimeout(() => {
                    this._retryTimer = null;
                    this._open();
                }, wait);
            }
        });
    }
}

module.exports = {
    DEFAULT_SOCK,
    CenterOverlayClient,
};
