import {UUID} from 'crypto';
import {Alarm} from '../Types';
import {AbstractConnector} from './AbstractConnector';

/** A unit as reported by an external system. */
export interface IngestedUnit {
    id: string;
    name: string;
    position: {lat: number; lon: number} | null;
    updatedAt: string;
}

/** Incoming data: a connector that reads units from an external system. */
export interface UnitIngestor {
    /** Fetches all units fresh from the external system. Rejects if that fails. */
    fetchUnits(): Promise<IngestedUnit[]>;

    /** ID of an already fetched unit with this name, or null if there is none. */
    lookUpEntityUUID(name: string): UUID | null;
}

export type AlarmListener = (unitId: string, alarm: Alarm) => void;

/** Incoming data: a connector that receives the alarms sent to units. */
export interface AlarmIngestor {
    /**
     * Sets the receiver of all alarms, new, corrected and aborted, including those that arrived before it was set. An alarm can be passed on
     * more than once, and in any order. Nothing is passed on after disconnect().
     */
    setAlarmListener(listener: AlarmListener): void;
}

/** A connector for incoming data implements at least one of these. */
export type Ingestor = UnitIngestor | AlarmIngestor;

export function isUnitIngestor(connector: AbstractConnector): connector is AbstractConnector & UnitIngestor {
    return 'fetchUnits' in connector && 'lookUpEntityUUID' in connector;
}

export function isAlarmIngestor(connector: AbstractConnector): connector is AbstractConnector & AlarmIngestor {
    return 'setAlarmListener' in connector;
}
