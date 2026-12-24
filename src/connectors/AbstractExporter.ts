import {UUID} from 'crypto';
import {AbstractEntity} from '../entities/AbstractEntity';
import {DetailsEvent, PositionUpdateEvent, RouteEvent, StatusEvent} from '../events/Events';
import {ApplicationLogger} from '../utils/Logger';
import {AbstractConnector} from './AbstractConnector';
import {Exporter} from './Exporter';

/** Base of all exporting connectors: subscribes to the attached entities and dispatches their events. */
export abstract class AbstractExporter extends AbstractConnector implements Exporter {
    private entities: Map<UUID, AbstractEntity> = new Map<UUID, AbstractEntity>();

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
}
