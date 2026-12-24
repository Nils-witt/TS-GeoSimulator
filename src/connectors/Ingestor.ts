import {UUID} from 'crypto';
import {AbstractConnector} from './AbstractConnector';

/** A unit as reported by an external system. */
export interface IngestedUnit {
    id: string;
    name: string;
    position: {lat: number; lon: number} | null;
    updatedAt: string;
}

/** Incoming data: a connector that reads units from an external system. */
export interface Ingestor {
    /** Fetches all units fresh from the external system. Rejects if that fails. */
    fetchUnits(): Promise<IngestedUnit[]>;

    /** ID of an already fetched unit with this name, or null if there is none. */
    lookUpEntityUUID(name: string): UUID | null;
}

export function isIngestor(connector: AbstractConnector): connector is AbstractConnector & Ingestor {
    return 'fetchUnits' in connector && 'lookUpEntityUUID' in connector;
}
