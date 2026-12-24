/*
 * MissionTracker.ts
 * -----------------
 * Merges the notifications about a mission (alarm, updates, abort) into one Alarm that describes it as it is now.
 * Exports: MissionTracker, MissionNotification
 * Purpose: the rest of the application only sees alarms that are corrected or aborted. Notifications can arrive
 * repeatedly and in any order; their timestamps decide which one holds.
 */

import {Alarm, LatLonPosition} from '../Types';

export interface MissionNotification {
    id: string;
    kind: 'alarm' | 'mission_update' | 'mission_abort';
    // The same in all notifications about a mission; only an alarm can lack it.
    referenceId: string | null;
    title: string | null;
    address: string | null;
    details: string | null;
    position: LatLonPosition | null;
    // When the alarm was raised, or the mission changed.
    timestamp: number;
    updatedAt: number;
}

/** Newest notification of each sort, by timestamp. */
interface Mission {
    alarm?: MissionNotification;
    update?: MissionNotification;
    abort?: MissionNotification;
    // An update can come without a position; an earlier one still holds then.
    located?: MissionNotification;
}

function newer(next: MissionNotification, current?: MissionNotification): MissionNotification {
    if (!current || next.timestamp > current.timestamp) {
        return next;
    }
    return next.timestamp === current.timestamp && next.updatedAt >= current.updatedAt ? next : current;
}

export class MissionTracker {
    private missions = new Map<string, Mission>();

    /**
     * Returns the mission as it is now, or null while it cannot be described: only an abort is known, or no
     * position. An update of an unknown mission is treated as its alarm, since it holds the whole mission.
     */
    apply(unitId: string, n: MissionNotification): Alarm | null {
        // The reference ID is unique per unit. It identifies the mission even if the alarm itself was missed.
        const id = n.referenceId == null ? n.id : `mission:${n.referenceId}`;
        const key = `${unitId.toLowerCase()} ${id}`;
        const mission = this.missions.get(key) ?? {};
        this.missions.set(key, mission);

        if (n.kind === 'mission_abort') {
            mission.abort = newer(n, mission.abort);
        } else {
            if (n.kind === 'alarm') {
                // There is one alarm per mission; sending it again replaces it.
                if (!mission.alarm || n.updatedAt >= mission.alarm.updatedAt) mission.alarm = n;
            } else {
                mission.update = newer(n, mission.update);
            }
            if (n.position) mission.located = newer(n, mission.located);
        }

        const {alarm, update, abort, located} = mission;
        const latest = alarm && update ? newer(update, alarm) : (alarm ?? update);
        if (!latest || !located?.position) {
            return null;
        }
        // An alarm or update after the abort reopens the mission.
        const aborted = abort && abort.timestamp >= latest.timestamp ? abort : null;
        return {
            id,
            title: latest.title ?? '',
            address: latest.address,
            details: latest.details,
            referenceId: latest.referenceId,
            position: located.position,
            timestamp: (alarm ?? latest).timestamp,
            updatedAt: Math.max(...[alarm, update, abort].map((m) => m?.updatedAt ?? 0)),
            abortedAt: aborted?.timestamp ?? null,
            abortReason: aborted?.details ?? null,
        };
    }
}
