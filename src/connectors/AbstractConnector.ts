import {AbstractEntity} from '../entities/AbstractEntity';
import {UUID} from 'crypto';
import {DetailsEvent, PositionUpdateEvent, StatusEvent, RouteEvent} from '../events/Events';
import {ConnectorState, ConnectorStatus} from '../Types';
import {ApplicationLogger} from '../utils/Logger';

export type ConnectorStatusListener = (status: ConnectorStatus) => void;

export abstract class AbstractConnector {
    private id: string;
    private entities: Map<UUID, AbstractEntity> = new Map<UUID, AbstractEntity>();
    private status: ConnectorStatus = {state: 'connecting', message: null, since: Date.now()};
    private statusListeners: Set<ConnectorStatusListener> = new Set<ConnectorStatusListener>();

    constructor(id: string) {
        this.id = id;
    }

    abstract connect(): void;

    abstract disconnect(): void;

    abstract setup(): Promise<void>;

    abstract onEntityPositionUpdate(event: PositionUpdateEvent): Promise<void>;

    abstract onEntityStatusUpdate(event: StatusEvent): Promise<void>;

    abstract onEntityRouteUpdate(event: RouteEvent): Promise<void>;

    /** Simulator details are only shown in the web UI; other connectors ignore them. */
    onEntityDetailsUpdate(_event: DetailsEvent): Promise<void> {
        return Promise.resolve();
    }

    attachEntity(entity: AbstractEntity): void {
        if (this.entities.has(entity.getId())) {
            return;
        }
        this.entities.set(entity.getId(), entity);

        // Entities cannot remove listeners, so events are dropped once the entity is detached.
        const attached = () => this.entities.get(entity.getId()) === entity;
        entity.on('positionUpdate', (event) => {
            if (attached()) this.dispatch(this.onEntityPositionUpdate(event as PositionUpdateEvent));
        });
        entity.on('statusUpdate', (event) => {
            if (attached()) this.dispatch(this.onEntityStatusUpdate(event as StatusEvent));
        });
        entity.on('routeUpdate', (event) => {
            if (attached()) this.dispatch(this.onEntityRouteUpdate(event as RouteEvent));
        });
        entity.on('detailsUpdate', (event) => {
            if (attached()) this.dispatch(this.onEntityDetailsUpdate(event as DetailsEvent));
        });
    }

    /** A failed update is logged and shown as the connector's error instead of becoming an unhandled rejection. */
    private dispatch(update: Promise<void>): void {
        update.catch((e) => {
            const message = e instanceof Error ? e.message : String(e);
            ApplicationLogger.error(`Update failed: ${message}`, {service: this.constructor.name, id: this.getId()});
            this.setStatus('error', message);
        });
    }

    getStatus(): ConnectorStatus {
        return this.status;
    }

    /** Registers a listener for status changes and returns a function that removes it again. */
    onStatusChange(listener: ConnectorStatusListener): () => void {
        this.statusListeners.add(listener);
        return () => this.statusListeners.delete(listener);
    }

    /** Updates the status; listeners are only notified if the state or the message changed. */
    protected setStatus(state: ConnectorState, message: string | null = null): void {
        if (this.status.state === state && this.status.message === message) {
            return;
        }
        this.status = {state, message, since: Date.now()};
        for (const listener of this.statusListeners) {
            listener(this.status);
        }
    }

    /**
     * Forgets one attached entity; its events are no longer forwarded to this connector.
     */
    detachEntity(id: string): void {
        this.entities.delete(id as UUID);
    }

    /**
     * Forgets all attached entities, e.g. before the simulations are rebuilt.
     * Their events are no longer forwarded; the old entities must still be stopped by the caller.
     */
    detachAll(): void {
        this.entities.clear();
    }

    public getId(): string {
        return this.id;
    }

    public lookUpEntityUUID(name: string): UUID | null {
        for (const [uuid, entity] of this.entities) {
            if (entity.getName() === name) {
                return uuid;
            }
        }
        return null;
    }
}
