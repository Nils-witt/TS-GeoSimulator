/*
 * LiveStateConnector.ts
 * ---------------------
 * Tracks the live state of every simulated entity for the web server.
 * Exports: LiveStateConnector, LiveUpdateListener, VehicleSummary, VehicleHistory
 * Purpose: keep the current status/position/route of each attached entity in memory, persist their history
 * in SQLite and notify subscribers (the server's event stream) about every change.
 */

import {Database} from 'sqlite';
import {AbstractExporter} from './AbstractExporter';
import {AbstractEntity} from '../entities/AbstractEntity';
import {Vehicle} from '../entities/Vehicle';
import {Alarm, ConnectorStatus, LatLonPosition, SimulatorDetails} from '../Types';
import {motionOf, roadSpeedOf} from '../utils/Geo';
import {ApplicationLogger} from '../utils/Logger';
import {PositionRecord, RouteRecord, SqliteConnector, StatusRecord} from './SqliteConnector';
import {DetailsEvent, PositionUpdateEvent, StatusEvent, RouteEvent} from '../events/Events';

const MAX_POSITIONS = 5000;
const MAX_STATUSES = 500;
const MAX_ROUTES = 50;

// Speeds in meters per second and course in degrees from north; null if the entity reports none.
export type LivePosition = LatLonPosition & {
    speed: number | null;
    course: number | null;
    // What the road allows at this position.
    roadSpeed: number | null;
};

function toLivePosition(position: LatLonPosition | null): LivePosition | null {
    return (
        position && {
            latitude: position.latitude,
            longitude: position.longitude,
            ...motionOf(position),
            roadSpeed: roadSpeedOf(position),
        }
    );
}

export interface VehicleSummary {
    id: string;
    name: string;
    simulator: string | null;
    status: number | null;
    position: LivePosition | null;
    // Speed the vehicle never exceeds (m/s).
    maxSpeed: number | null;
    route: LatLonPosition[];
    details: SimulatorDetails | null;
    // The last alarm sent to the unit with the vehicle's ID.
    lastAlarm: Alarm | null;
    updatedAt: number;
}

/** Whether `next` replaces `current` as a unit's last alarm: a correction of it, or one raised later. */
function supersedes(next: Alarm, current: Alarm): boolean {
    if (next.id === current.id || next.timestamp === current.timestamp) {
        return next.updatedAt > current.updatedAt;
    }
    return next.timestamp > current.timestamp;
}

export interface VehicleHistory {
    positions: PositionRecord[];
    statuses: StatusRecord[];
    routes: RouteRecord[];
}

export type LiveUpdateListener = (
    type: 'position' | 'status' | 'route' | 'details' | 'alarm' | 'connector' | 'reload',
    data: object,
) => void;

export class LiveStateConnector extends AbstractExporter {
    private states: Map<string, VehicleSummary> = new Map<string, VehicleSummary>();
    private listeners: Set<LiveUpdateListener> = new Set<LiveUpdateListener>();
    private store: SqliteConnector;
    private db: Database;
    // Last alarm of every unit by lower-case unit ID, also of units without a vehicle, which may be added later.
    private lastAlarms: Map<string, Alarm> = new Map<string, Alarm>();
    // Alarms are stored one after another, so that the newest one is written last.
    private alarmWrites: Promise<unknown> = Promise.resolve();

    constructor(id: string, db: Database) {
        super(id);
        this.db = db;
        this.store = new SqliteConnector(`${id}-store`, db);
    }

    async setup(): Promise<void> {
        await this.store.setup();
        await this.db.run(`CREATE TABLE IF NOT EXISTS last_alarms
                           (
                               unit_id TEXT PRIMARY KEY,
                               alarm   TEXT NOT NULL
                           )`);
        const rows = await this.db.all<{unit_id: string; alarm: string}[]>('SELECT unit_id, alarm FROM last_alarms');
        for (const row of rows) {
            this.lastAlarms.set(row.unit_id, JSON.parse(row.alarm) as Alarm);
        }
    }

    connect(): void {
        /* Nothing to connect to, the state is kept in memory and in the shared database. */
    }

    disconnect(): void {
        this.listeners.clear();
    }

    /** Registers a listener for live updates and returns a function that removes it again. */
    subscribe(listener: LiveUpdateListener): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    getVehicles(): VehicleSummary[] {
        return [...this.states.values()];
    }

    getVehicle(id: string): VehicleSummary | null {
        return this.states.get(id) ?? null;
    }

    async getHistory(id: string): Promise<VehicleHistory> {
        const [positions, statuses, routes] = await Promise.all([
            this.store.getPositions(id, MAX_POSITIONS),
            this.store.getStatuses(id, MAX_STATUSES),
            this.store.getRoutes(id, MAX_ROUTES),
        ]);
        return {positions, statuses, routes};
    }

    async moveHistory(from: string, to: string): Promise<void> {
        await this.store.moveHistory(from, to);
    }

    async clearHistory(id: string): Promise<void> {
        await this.store.clearHistory(id);
    }

    override detachAll(): void {
        super.detachAll();
        this.store.detachAll();
        this.states.clear();
    }

    override detachEntity(id: string): void {
        super.detachEntity(id);
        this.store.detachEntity(id);
        this.states.delete(id);
    }

    /**
     * Keeps the alarm if it is the unit's last one, and shows it on the vehicle with that ID.
     * Returns false if it was ignored, because it is already known or a later alarm is.
     */
    recordAlarm(unitId: string, alarm: Alarm): boolean {
        const key = unitId.toLowerCase();
        const current = this.lastAlarms.get(key);
        if (current && !supersedes(alarm, current)) {
            return false;
        }
        this.lastAlarms.set(key, alarm);
        this.alarmWrites = this.alarmWrites
            .then(() =>
                this.db.run(
                    'INSERT OR REPLACE INTO last_alarms (unit_id, alarm) VALUES (?, ?)',
                    key,
                    JSON.stringify(alarm),
                ),
            )
            .catch((e) => {
                ApplicationLogger.error(`Could not store the alarm of unit ${key}: ${e}`, {
                    service: this.constructor.name,
                    id: this.getId(),
                });
            });
        for (const state of this.states.values()) {
            if (state.id.toLowerCase() === key) {
                state.lastAlarm = alarm;
                this.publish('alarm', {id: state.id, alarm});
            }
        }
        return true;
    }

    /** Tells subscribers that the status of the connector `id` changed. */
    notifyConnectorStatus(id: string, status: ConnectorStatus): void {
        this.publish('connector', {id, ...status});
    }

    /** Tells subscribers that the set of vehicles changed. */
    notifyReloaded(): void {
        this.publish('reload', {});
    }

    override attachEntity(entity: AbstractEntity): void {
        super.attachEntity(entity);
        this.store.attachEntity(entity);
        if (this.states.has(entity.getId())) {
            return;
        }
        const state: VehicleSummary = {
            id: entity.getId(),
            name: entity.getName(),
            simulator: null,
            status: null,
            position: toLivePosition(entity.getPosition()),
            maxSpeed: null,
            route: [],
            details: null,
            lastAlarm: this.lastAlarms.get(entity.getId().toLowerCase()) ?? null,
            updatedAt: Date.now(),
        };
        if (entity instanceof Vehicle) {
            state.simulator = entity.getSimulatorName();
            state.status = entity.getStatus();
            state.maxSpeed = entity.getMaxSpeed();
            state.route = entity.getRoute();
            state.details = entity.getDetails();
            // A RouteSimulator fetches its route during setup(), before connectors are attached.
            if (state.route.length > 0) {
                this.store.onEntityRouteUpdate(new RouteEvent(entity, state.route));
            }
        }
        this.states.set(entity.getId(), state);
    }

    async onEntityPositionUpdate(event: PositionUpdateEvent): Promise<void> {
        const state = this.states.get(event.getSource().getId());
        if (!state) {
            return;
        }
        const position = event.getPosition();
        const timestamp = position && 'timestamp' in position ? position.timestamp : Date.now();
        state.position = toLivePosition(position);
        state.updatedAt = timestamp;
        this.publish('position', {
            id: state.id,
            latitude: position?.latitude ?? null,
            longitude: position?.longitude ?? null,
            ...motionOf(position),
            roadSpeed: roadSpeedOf(position),
            timestamp,
        });
    }

    async onEntityStatusUpdate(event: StatusEvent): Promise<void> {
        const state = this.states.get(event.getSource().getId());
        if (!state) {
            return;
        }
        state.status = event.getStatus();
        state.updatedAt = Date.now();
        this.publish('status', {id: state.id, status: state.status, timestamp: state.updatedAt});
    }

    async onEntityRouteUpdate(event: RouteEvent): Promise<void> {
        const state = this.states.get(event.getSource().getId());
        if (!state) {
            return;
        }
        state.route = event.getRoute();
        state.updatedAt = Date.now();
        this.publish('route', {id: state.id, route: state.route, timestamp: state.updatedAt});
    }

    override async onEntityDetailsUpdate(event: DetailsEvent): Promise<void> {
        const state = this.states.get(event.getSource().getId());
        if (!state) {
            return;
        }
        state.details = event.getDetails();
        this.publish('details', {id: state.id, details: state.details, timestamp: Date.now()});
    }

    private publish(type: Parameters<LiveUpdateListener>[0], data: object): void {
        for (const listener of this.listeners) {
            listener(type, data);
        }
    }
}
