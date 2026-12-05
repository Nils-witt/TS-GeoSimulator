import {AbstractConnector} from './AbstractConnector';
import sqlite3 from 'sqlite3';
import {Database, open} from 'sqlite';
import {LatLonPosition, TimedLatLonPosition} from '../Types';
import {ApplicationLogger} from '../utils/Logger';
import {motionOf} from '../utils/Geo';
import {PositionUpdateEvent, StatusEvent, RouteEvent} from '../events/Events';

export interface PositionRecord {
    latitude: number | null;
    longitude: number | null;
    // Meters per second and degrees from north; null if the position carried none.
    speed: number | null;
    course: number | null;
    timestamp: number;
}

export interface StatusRecord {
    status: number;
    timestamp: number;
}

export interface RouteRecord {
    route: LatLonPosition[];
    timestamp: number;
}

export class SqliteConnector extends AbstractConnector {
    private db: Database | null = null;
    private path: string | null = null;
    // Whether this connector opened the database itself (and therefore has to close it).
    private ownsDatabase = true;

    constructor(id: string, database: string | Database) {
        super(id);
        if (typeof database === 'string') {
            this.path = database;
        } else {
            this.db = database;
            this.ownsDatabase = false;
        }
    }

    async onEntityPositionUpdate(event: PositionUpdateEvent): Promise<void> {
        if (this.db && event.getSource()) {
            const entity = event.getSource();
            const position = event.getPosition();
            if (position) {
                let timestamp = Date.now();
                if ('timestamp' in position) {
                    timestamp = (position as TimedLatLonPosition).timestamp;
                }
                const {speed, course} = motionOf(position);
                await this.db.run(
                    'INSERT INTO positions (entity_id, latitude, longitude, speed, course, timestamp) VALUES (?, ?, ?, ?, ?, ?)',
                    entity.getId(),
                    position.latitude,
                    position.longitude,
                    speed,
                    course,
                    timestamp,
                );
                this.setStatus('connected');
            }
        }
    }

    async onEntityStatusUpdate(event: StatusEvent): Promise<void> {
        if (this.db && event.getSource()) {
            const entity = event.getSource();
            const status = event.getStatus();
            if (status != null) {
                const timestamp = Date.now();
                await this.db.run(
                    'INSERT INTO unit_status (entity_id, status, timestamp) VALUES (?,  ?, ?)',
                    entity.getId(),
                    status,
                    timestamp,
                );
                this.setStatus('connected');
            }
        }
    }

    async onEntityRouteUpdate(event: RouteEvent): Promise<void> {
        if (this.db && event.getSource()) {
            const entity = event.getSource();
            const route = event.getRoute();
            const timestamp = Date.now();
            await this.db.run(
                'INSERT INTO unit_routes (entity_id, route, timestamp) VALUES (?,  ?, ?)',
                entity.getId(),
                JSON.stringify(route),
                timestamp,
            );
            this.setStatus('connected');
        }
    }

    connect(): void {
        /* Connection is handled in setup() */
    }

    disconnect(): void {
        if (this.db && this.ownsDatabase) {
            this.db.close();
            ApplicationLogger.info('Disconnected from SQLite database.', {
                service: this.constructor.name,
                id: this.getId(),
            });
        }
        this.setStatus('disconnected');
    }

    async setup(): Promise<void> {
        if (!this.db) {
            this.db = await open({
                filename: this.path as string,
                driver: sqlite3.Database,
            });
            ApplicationLogger.info('Connected to SQLite database.', {service: this.constructor.name, id: this.getId()});
        }

        await this.db.run(`CREATE TABLE IF NOT EXISTS positions
                           (
                               id        INTEGER PRIMARY KEY AUTOINCREMENT,
                               entity_id TEXT    NOT NULL,
                               latitude  REAL    NULL,
                               longitude REAL    NULL,
                               speed     REAL    NULL,
                               course    REAL    NULL,
                               timestamp INTEGER NOT NULL
                           )`);
        // Databases created before speed and course were recorded lack these columns.
        const positionColumns = await this.db.all<{name: string}[]>('PRAGMA table_info(positions)');
        for (const column of ['speed', 'course']) {
            if (!positionColumns.some((c) => c.name === column)) {
                await this.db.run(`ALTER TABLE positions ADD COLUMN ${column} REAL NULL`);
            }
        }
        await this.db.run(`CREATE TABLE IF NOT EXISTS unit_status
                           (
                               id        INTEGER PRIMARY KEY AUTOINCREMENT,
                               entity_id TEXT    NOT NULL,
                               status    INTEGER NOT NULL,
                               timestamp INTEGER NOT NULL
                           )`);
        await this.db.run(`CREATE TABLE IF NOT EXISTS unit_routes
                           (
                               id        INTEGER PRIMARY KEY AUTOINCREMENT,
                               entity_id TEXT    NOT NULL,
                               route     TEXT    NOT NULL,
                               timestamp INTEGER NOT NULL
                           )`);
        await this.db.run('CREATE INDEX IF NOT EXISTS positions_entity ON positions (entity_id, timestamp)');
        await this.db.run('CREATE INDEX IF NOT EXISTS unit_status_entity ON unit_status (entity_id, timestamp)');
        await this.db.run('CREATE INDEX IF NOT EXISTS unit_routes_entity ON unit_routes (entity_id, timestamp)');
        ApplicationLogger.info('SQLite database setup complete.', {service: this.constructor.name, id: this.getId()});
        this.setStatus('connected');
    }

    // The history queries return the newest `limit` rows in chronological order.

    async getPositions(entityId: string, limit: number): Promise<PositionRecord[]> {
        if (!this.db) {
            return [];
        }
        const rows = await this.db.all<PositionRecord[]>(
            'SELECT latitude, longitude, speed, course, timestamp FROM positions WHERE entity_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?',
            entityId,
            limit,
        );
        return rows.reverse();
    }

    async getStatuses(entityId: string, limit: number): Promise<StatusRecord[]> {
        if (!this.db) {
            return [];
        }
        const rows = await this.db.all<StatusRecord[]>(
            'SELECT status, timestamp FROM unit_status WHERE entity_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?',
            entityId,
            limit,
        );
        return rows.reverse();
    }

    async getRoutes(entityId: string, limit: number): Promise<RouteRecord[]> {
        if (!this.db) {
            return [];
        }
        const rows = await this.db.all<{route: string; timestamp: number}[]>(
            'SELECT route, timestamp FROM unit_routes WHERE entity_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?',
            entityId,
            limit,
        );
        return rows.reverse().map((r) => ({route: JSON.parse(r.route) as LatLonPosition[], timestamp: r.timestamp}));
    }

    /**
     * Moves all stored positions, status changes and routes of an entity to another entity ID. Rows already stored
     * under `to` are kept, so both histories are merged.
     */
    async moveHistory(from: string, to: string): Promise<void> {
        if (!this.db) {
            return;
        }
        for (const table of ['positions', 'unit_status', 'unit_routes']) {
            await this.db.run(`UPDATE ${table} SET entity_id = ? WHERE entity_id = ?`, to, from);
        }
    }

    /** Deletes all stored positions, status changes and routes of an entity. */
    async clearHistory(entityId: string): Promise<void> {
        if (!this.db) {
            return;
        }
        for (const table of ['positions', 'unit_status', 'unit_routes']) {
            await this.db.run(`DELETE FROM ${table} WHERE entity_id = ?`, entityId);
        }
    }
}
