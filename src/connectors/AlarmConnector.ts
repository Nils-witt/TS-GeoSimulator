/*
 * AlarmConnector.ts
 * -----------------
 * Receives the alarms of a TMD-Units server (https://github.com/Nils-witt/TMD-units, docs/user/notifications.md).
 * Exports: AlarmConnector
 * Purpose: follow the WebSocket /api/notifications/events and pass on every alarm, also when its mission is updated
 * or aborted. The token of a notification receiver ("Only receive notifications" service account) is sufficient.
 * After a lost connection, missed notifications are replayed.
 */

import {WebSocket} from 'ws';
import {ApplicationLogger} from '../utils/Logger';
import {AbstractConnector} from './AbstractConnector';
import {AlarmIngestor, AlarmListener} from './Ingestor';
import {MissionNotification, MissionTracker} from './MissionTracker';

// The server replays at most the last 24 hours.
const MAX_REPLAY_MS = 24 * 60 * 60 * 1000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
// The server pings every 30 seconds; without any ping for this long the connection is dead.
const PING_TIMEOUT_MS = 75_000;
const MAX_RECONNECT_DELAY_MS = 60_000;

const KINDS = ['alarm', 'mission_update', 'mission_abort'] as const;

/** Parses a message of the notification stream. Returns null if it is not a valid notification of a known kind. */
function parseNotification(raw: string): {unitId: string; notification: MissionNotification} | null {
    let message;
    try {
        message = JSON.parse(raw);
    } catch {
        return null;
    }
    const unitId = message?.unit?.id;
    const n = message?.notification;
    if (message?.type !== 'notification' || typeof unitId !== 'string' || typeof n?.id !== 'string') {
        return null;
    }
    const text = (value: unknown) => (typeof value === 'string' ? value : null);
    const notification: MissionNotification = {
        id: n.id,
        kind: n.kind,
        title: text(n.title),
        address: text(n.address),
        details: text(n.details),
        referenceId: text(n.referenceId),
        position: Number.isFinite(n.lat) && Number.isFinite(n.lon) ? {latitude: n.lat, longitude: n.lon} : null,
        timestamp: Date.parse(n.timestamp),
        updatedAt: Date.parse(n.updatedAt),
    };
    const {kind, title, position, referenceId, timestamp, updatedAt} = notification;
    if (
        !KINDS.includes(kind) ||
        Number.isNaN(timestamp) ||
        Number.isNaN(updatedAt) ||
        (kind === 'alarm' ? !position : referenceId == null) ||
        (kind !== 'mission_abort' && title == null)
    ) {
        return null;
    }
    return {unitId, notification};
}

export class AlarmConnector extends AbstractConnector implements AlarmIngestor {
    private readonly url: string;
    private readonly token: string;
    // The current connection; events of any other socket are ignored.
    private socket: WebSocket | null = null;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private pingTimer: NodeJS.Timeout | null = null;
    private failedAttempts = 0;
    private readonly missions = new MissionTracker();
    // Newest `updatedAt` received, from which the server replays after a reconnect.
    private newestUpdate = 0;
    private listener: AlarmListener | null = null;
    // Alarms received before the listener was set.
    private buffered: Parameters<AlarmListener>[] = [];

    constructor(id: string, url: string, token: string) {
        super(id);
        // Accept both the server root and the /api base, like the ApiConnector.
        const base = url.replace(/\/+$/, '').replace(/\/api$/, '');
        this.url = `${base.replace(/^http/i, 'ws')}/api/notifications/events`;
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
        const socket = new WebSocket(`${this.url}?kinds=${KINDS.join(',')}&since=${new Date(since).toISOString()}`, {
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
        const parsed = parseNotification(raw);
        if (!parsed) {
            ApplicationLogger.warn('Ignoring an invalid message on the alarm stream.', this.logMeta());
            return;
        }
        const {unitId, notification} = parsed;
        this.newestUpdate = Math.max(this.newestUpdate, notification.updatedAt);
        const alarm = this.missions.apply(unitId, notification);
        if (!alarm) {
            return;
        }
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
