import {AbstractEntity} from '../entities/AbstractEntity';
import {DetailsEvent, PositionUpdateEvent, RouteEvent, StatusEvent} from '../events/Events';
import {AbstractConnector} from './AbstractConnector';

/** Outgoing data: a connector that forwards the updates of its attached entities. See AbstractExporter. */
export interface Exporter {
    /** Starts forwarding the updates of an entity. */
    attachEntity(entity: AbstractEntity): void;

    /** Forgets one attached entity; its events are no longer forwarded. */
    detachEntity(id: string): void;

    /** Forgets all attached entities. They must still be stopped by the caller. */
    detachAll(): void;

    onEntityPositionUpdate(event: PositionUpdateEvent): Promise<void>;

    onEntityStatusUpdate(event: StatusEvent): Promise<void>;

    onEntityRouteUpdate(event: RouteEvent): Promise<void>;

    onEntityDetailsUpdate(event: DetailsEvent): Promise<void>;
}

export function isExporter(connector: AbstractConnector): connector is AbstractConnector & Exporter {
    return 'attachEntity' in connector && 'detachEntity' in connector;
}
