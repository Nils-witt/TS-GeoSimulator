/*
 * ApiConnector.ts
 * ---------------
 * Client for the go-unit-mangement JSON API (see api/openapi.yaml of that project).
 * Exports: ApiConnector
 * Ingestor: provides the units of the API. Exporter: sends positions and statuses to them.
 * Purpose: load and create units, push simulated positions (with speed and course) via PUT /api/units/{id}/position
 * and FMS statuses via PUT /api/units/{id}/status, and keep the local unit cache in sync through the /api/units/events stream.
 */

import {Unit} from '../entities/Unit';
import {AbstractExporter} from './AbstractExporter';
import {UnitIngestor} from './Ingestor';
import {ApplicationLogger} from '../utils/Logger';
import {UUID} from 'crypto';
import {LatLonPosition, TimedLatLonPosition} from '../Types';
import {PositionUpdateEvent, StatusEvent, RouteEvent} from '../events/Events';
import {motionOf} from '../utils/Geo';

interface ApiPosition {
    lat: number;
    lon: number;
    height?: number | null;
    // Meters per second and degrees clockwise from true north; null when unknown.
    speed?: number | null;
    course?: number | null;
    timestamp?: string | null;
}

export interface ApiUnit {
    id: string;
    name: string;
    position: ApiPosition | null;
    symbol: Record<string, string> | null;
    tacticalName: Record<string, string> | null;
    createdAt: string;
    updatedAt: string;
}

interface ApiStatus {
    // FMS status 0 to 9.
    code: number;
    timestamp: string;
}

interface ApiLoginResponse {
    token: string;
    tokenType: 'Bearer';
    expiresAt: string;
}

export class ApiConnector extends AbstractExporter implements UnitIngestor {
    private apiUrl: string;
    private apiToken: string;
    private units: Record<string, Unit> = {};

    private eventSocket: WebSocket | null = null;
    private reconnectTimer: NodeJS.Timeout | null = null;

    // Updates are sent one request at a time per unit and kind, in order. A newer position replaces a queued one;
    // statuses are all sent, since each change matters to dispatch.
    private pendingUpdates: Map<string, {path: string; body: object}[]> = new Map<
        string,
        {path: string; body: object}[]
    >();
    private updatesInFlight: Set<string> = new Set<string>();

    constructor(uuid: string, apiUrl: string, apiToken: string) {
        super(uuid);
        // Accept both the server root and the /api base as configured URL.
        this.apiUrl = apiUrl.replace(/\/+$/, '').replace(/\/api$/, '') + '/api';
        this.apiToken = apiToken;
    }

    connect(): void {
        ApplicationLogger.info('Connecting ApiConnector...', {service: this.constructor.name, id: this.getId()});
    }

    disconnect(): void {
        ApplicationLogger.info('Disconnecting ApiConnector...', {service: this.constructor.name, id: this.getId()});
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.eventSocket?.close();
        this.eventSocket = null;
        this.setStatus('disconnected');
    }

    async setup(): Promise<void> {
        await this.loadAllUnits();
        this.connect();
    }

    public lookUpEntityUUID(name: string): UUID | null {
        for (const unit of Object.values(this.units)) {
            if (unit.getName() == name) {
                return unit.getId() as UUID;
            }
        }
        return null;
    }

    async onEntityPositionUpdate(event: PositionUpdateEvent): Promise<void> {
        const position = event.getPosition();
        if (!position) {
            return;
        }
        const unitId = event.getSource().getId();
        await this.queueUpdate(unitId, 'position', `/units/${unitId}/position`, this.toApiPosition(position));
    }

    async onEntityStatusUpdate(event: StatusEvent): Promise<void> {
        const unitId = event.getSource().getId();
        const code = event.getStatus();
        if (!Number.isInteger(code) || code < 0 || code > 9) {
            ApplicationLogger.warn(`Ignoring invalid FMS status ${code} for unit ${unitId}`, {
                service: this.constructor.name,
                id: this.getId(),
            });
            return;
        }
        const status: ApiStatus = {code, timestamp: new Date().toISOString()};
        await this.queueUpdate(unitId, 'status', `/units/${unitId}/status`, status);
    }

    async onEntityRouteUpdate(event: RouteEvent): Promise<void> {
        // The API has no unit route field.
        ApplicationLogger.debug(`Ignoring route update for ${event.getSource().getId()}`, {
            service: this.constructor.name,
            id: this.getId(),
        });
        return Promise.resolve();
    }

    public async testLogin(): Promise<boolean> {
        try {
            await this.callApi('/auth/me', 'GET');
            return true;
        } catch (e) {
            ApplicationLogger.warn(`Token verification failed: ${e}`, {
                service: this.constructor.name,
                id: this.getId(),
            });
            return false;
        }
    }

    public async login(username: string, password: string): Promise<string> {
        const data = (await this.callApi('/auth/login', 'POST', {username, password}, false)) as ApiLoginResponse;
        this.apiToken = data.token;
        return data.token;
    }

    public async logout(): Promise<void> {
        await this.callApi('/auth/logout', 'POST');
        this.apiToken = '';
    }

    /** Calls the API; the connector's status follows the outcome of the latest call. */
    private async callApi(path: string, method: string, body?: object, authenticate = true): Promise<object | null> {
        try {
            const result = await this.request(path, method, body, authenticate);
            this.setStatus('connected');
            return result;
        } catch (e) {
            // fetch() only says "fetch failed"; the reason (e.g. ECONNREFUSED) is in its cause.
            const cause = e instanceof Error && e.cause instanceof Error ? `: ${e.cause.message}` : '';
            this.setStatus('error', e instanceof Error ? e.message + cause : String(e));
            throw e;
        }
    }

    private async request(path: string, method: string, body?: object, authenticate = true): Promise<object | null> {
        const headers = new Headers();
        if (authenticate && this.apiToken) {
            headers.append('Authorization', `Bearer ${this.apiToken}`);
        }

        const requestOptions: RequestInit = {
            method: method,
            headers: headers,
        };
        if (body) {
            requestOptions['body'] = JSON.stringify(body);
            headers.append('Content-Type', 'application/json');
        }

        const response = await fetch(this.apiUrl + path, requestOptions);
        if (!response.ok) {
            let message = response.statusText;
            try {
                message = ((await response.json()) as {error: string}).error;
            } catch {
                // Body is not the documented {"error": "..."} object.
            }
            throw new Error(`${method} ${path} failed with status ${response.status}: ${message}`);
        }
        if (response.status === 204) {
            return null;
        }
        return (await response.json()) as object;
    }

    public async fetchData(path: string): Promise<object | null> {
        return this.callApi(path, 'GET');
    }

    async loadUnit(id: string): Promise<Unit | null> {
        try {
            const unit = this.toUnit((await this.callApi(`/units/${id}`, 'GET')) as ApiUnit);
            this.units[id] = unit;
            return unit;
        } catch (e) {
            ApplicationLogger.error(`Error loading unit ${id}: ${e}`, {
                service: this.constructor.name,
                id: this.getId(),
            });
            return null;
        }
    }

    /** Fetches all units from the API and refreshes the local cache. Rejects if the API call fails. */
    async fetchUnits(): Promise<ApiUnit[]> {
        const rawUnits = (await this.callApi('/units', 'GET')) as ApiUnit[];
        this.units = Object.fromEntries(rawUnits.map((u) => [u.id, this.toUnit(u)]));
        return rawUnits;
    }

    /** Like fetchUnits(), but logs a failure and returns no units instead of rejecting. */
    async loadAllUnits(): Promise<Record<string, Unit>> {
        try {
            await this.fetchUnits();
            return {...this.units};
        } catch (e) {
            ApplicationLogger.error(`Error fetching units: ${e}`, {service: this.constructor.name, id: this.getId()});
            return {};
        }
    }

    async saveUnit(unit: Unit): Promise<Unit> {
        const id = unit.getId();
        // PATCH for existing units, so that position, symbol and tactical name are kept.
        const res = id
            ? await this.callApi(`/units/${id}`, 'PATCH', {name: unit.getName()})
            : await this.callApi('/units', 'POST', {name: unit.getName()});
        const saved = this.toUnit(res as ApiUnit);
        this.units[saved.getId() as string] = saved;
        return saved;
    }

    private async queueUpdate(unitId: string, kind: 'position' | 'status', path: string, body: object): Promise<void> {
        const key = `${kind}:${unitId}`;
        const queue = kind === 'position' ? [] : (this.pendingUpdates.get(key) ?? []);
        queue.push({path, body});
        this.pendingUpdates.set(key, queue);
        if (this.updatesInFlight.has(key)) {
            return;
        }
        this.updatesInFlight.add(key);
        try {
            let next: {path: string; body: object} | undefined;
            while ((next = this.pendingUpdates.get(key)?.shift())) {
                try {
                    await this.callApi(next.path, 'PUT', next.body);
                } catch (e) {
                    ApplicationLogger.error(`Error updating ${kind} of unit ${unitId}: ${e}`, {
                        service: this.constructor.name,
                        id: this.getId(),
                    });
                }
            }
        } finally {
            this.pendingUpdates.delete(key);
            this.updatesInFlight.delete(key);
        }
    }

    private toUnit(raw: ApiUnit): Unit {
        return Unit.of({id: raw.id, name: raw.name});
    }

    private toApiPosition(position: LatLonPosition | TimedLatLonPosition): ApiPosition {
        const apiPosition: ApiPosition = {lat: position.latitude, lon: position.longitude, ...motionOf(position)};
        if ('timestamp' in position) {
            apiPosition.timestamp = new Date(position.timestamp).toISOString();
        }
        return apiPosition;
    }
}
