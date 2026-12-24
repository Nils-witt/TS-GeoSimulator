/*
 * AlarmConnector.ts
 * -----------------
 * Receives the alarms of a TMD-Units server (https://github.com/Nils-witt/TMD-units, docs/user/alarms.md).
 * Exports: AlarmConnector
 * Purpose: follow the WebSocket /api/alarms/events and pass every alarm on. The token of an alarm receiver
 * ("Only receive alarms" service account) is sufficient. After a lost connection, missed alarms are replayed.
 */

import {WebSocket} from 'ws';
import {Alarm} from '../Types';
import {ApplicationLogger} from '../utils/Logger';
import {AbstractConnector} from './AbstractConnector';
import {AlarmIngestor, AlarmListener} from './Ingestor';

// The server replays at most the last 24 hours.
const MAX_REPLAY_MS = 24 * 60 * 60 * 1000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
// The server pings every 30 seconds; without any ping for this long the connection is dead.
const PING_TIMEOUT_MS = 75_000;
const MAX_RECONNECT_DELAY_MS = 60_000;

/** Parses a message of the alarm stream. Returns null if it is not a valid alarm. */
function parseAlarm(raw: string): {unitId: string; alarm: Alarm} | null {
    let message;
    try {
        message = JSON.parse(raw);
    } catch {
        return null;
    }
    const unitId = message?.unit?.id;
    const a = message?.alarm;
    if (message?.type !== 'alarm' || typeof unitId !== 'string' || typeof a?.id !== 'string') {
        return null;
    }
    const timestamp = Date.parse(a.timestamp);
    const updatedAt = Date.parse(a.updatedAt);
    if (
        typeof a.title !== 'string' ||
        !Number.isFinite(a.lat) ||
        !Number.isFinite(a.lon) ||
        Number.isNaN(timestamp) ||
        Number.isNaN(updatedAt)
    ) {
        return null;
    }
    const text = (value: unknown) => (typeof value === 'string' ? value : null);
    return {
        unitId,
        alarm: {
            id: a.id,
            title: a.title,
            address: text(a.address),
            details: text(a.details),
            referenceId: text(a.referenceId),
            position: {latitude: a.lat, longitude: a.lon},
            timestamp,
            updatedAt,
        },
    };
}

export class AlarmConnector extends AbstractConnector implements AlarmIngestor {
    private readonly url: string;
    private readonly token: string;
    // The current connection; events of any other socket are ignored.
    private socket: WebSocket | null = null;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private pingTimer: NodeJS.Timeout | null = null;
    private failedAttempts = 0;
    // Newest `updatedAt` received, from which the server replays after a reconnect.
    private newestUpdate = 0;
    private listener: AlarmListener | null = null;
    // Alarms received before the listener was set.
    private buffered: Parameters<AlarmListener>[] = [];

    constructor(id: string, url: string, token: string) {
        super(id);
        // Accept both the server root and the /api base, like the ApiConnector.
        const base = url.replace(/\/+$/, '').replace(/\/api$/, '');
        this.url = `${base.replace(/^http/i, 'ws')}/api/alarms/events`;
        this.token = token;
    }

    /** Rejects if the URL is invalid. An unreachable server is retried and shown in the status instead. */
    async setup(): Promise<void> {
        this.connect();
    }

    setAlarmListener(listener: AlarmListener): void {
        this.listener = listener;
        for (const args of this.buffered.splice(0)) {
            listener(...args);
        }
    }

    connect(): void {
        const since = Math.max(this.newestUpdate, Date.now() - MAX_REPLAY_MS);
        const socket = new WebSocket(`${this.url}?since=${new Date(since).toISOString()}`, {
            headers: {Authorization: `Bearer ${this.token}`},
            handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        });
        this.socket = socket;
        let error: string | null = null;

        socket.on('open', () => {
            if (this.socket !== socket) return;
            ApplicationLogger.info('Connected to the alarm stream.', this.logMeta());
            this.failedAttempts = 0;
            this.setStatus('connected');
            this.expectPing(socket);
        });
        socket.on('ping', () => {
            if (this.socket === socket) this.expectPing(socket);
        });
        socket.on('message', (data) => {
            if (this.socket === socket) this.receive(data.toString());
        });
        // Always followed by "close".
        socket.on('error', (e) => {
            error = e.message || String(e);
        });
        socket.on('close', (code, reason) => {
            if (this.socket !== socket) return;
            this.socket = null;
            this.clearPingTimer();
            const cause = error ?? (reason.toString() || `code ${code}`);
            const delay = Math.min(1000 * 2 ** this.failedAttempts, MAX_RECONNECT_DELAY_MS);
            this.failedAttempts++;
            ApplicationLogger.warn(`Alarm stream closed (${cause}), reconnecting in ${delay / 1000}s.`, this.logMeta());
            this.setStatus('error', `Connection lost: ${cause}`);
            this.reconnectTimer = setTimeout(() => this.connect(), delay);
        });
    }

    disconnect(): void {
        const socket = this.socket;
        this.socket = null;
        this.listener = null;
        this.buffered = [];
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.clearPingTimer();
        socket?.close();
        this.setStatus('disconnected');
    }

    private receive(raw: string): void {
        const parsed = parseAlarm(raw);
        if (!parsed) {
            ApplicationLogger.warn('Ignoring an invalid message on the alarm stream.', this.logMeta());
            return;
        }
        const {unitId, alarm} = parsed;
        this.newestUpdate = Math.max(this.newestUpdate, alarm.updatedAt);
        if (this.listener) {
            this.listener(unitId, alarm);
        } else {
            this.buffered.push([unitId, alarm]);
        }
    }

    private expectPing(socket: WebSocket): void {
        this.clearPingTimer();
        this.pingTimer = setTimeout(() => socket.terminate(), PING_TIMEOUT_MS);
    }

    private clearPingTimer(): void {
        if (this.pingTimer) {
            clearTimeout(this.pingTimer);
            this.pingTimer = null;
        }
    }

    private logMeta() {
        return {service: this.constructor.name, id: this.getId()};
    }
}
