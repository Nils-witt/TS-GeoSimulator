import {randomInt} from 'node:crypto';
import {Alarm, LatLonPosition, SimulatorCommand} from '../Types';
import {MultiRouteSimulator, MultiRouteSimulatorOptions} from './MultiRouteSimulator';

export interface EmergencyDispatchSimulatorOptions extends MultiRouteSimulatorOptions {
    homeLocation: LatLonPosition;
}

/** Where the vehicle is dispatched to; `alarm` is null for a destination set in the web UI. */
interface Dispatch {
    alarm: Alarm | null;
    position: LatLonPosition;
    // The vehicle was called off.
    aborted?: boolean;
}

// Random waiting time, in seconds.
const TIME_ON_SCENE_SECONDS: [number, number] = [5, 300];
// Older alarms, e.g. replayed ones after a long downtime, are over and no longer responded to.
const MAX_ALARM_AGE_MS = 30 * 60 * 1000;

/**
 * Waits at home for an alarm, drives to its location, waits there and returns home (status 2 → 3 → 4 → 1 → 2).
 * An alarm received on the way home is responded to right away, one received during a dispatch after it.
 * It drives on if the location of the alarm changes, and turns around if the alarm is aborted.
 * A destination set through control() is treated like an alarm.
 */
export class EmergencyDispatchSimulator extends MultiRouteSimulator<EmergencyDispatchSimulatorOptions> {
    private current: Dispatch | null = null;
    private activity: 'waiting' | 'responding' | 'onScene' | 'returning' = 'waiting';
    // Alarms still to be responded to, in the order received.
    private queue: Alarm[] = [];
    // IDs of the alarms already responded to: a later correction does not dispatch the vehicle again.
    private handled: Set<string> = new Set<string>();
    // Ends the wait at the station.
    private wake: (() => void) | null = null;
    private dispatches = 0;
    private lastResponseMs: number | null = null;

    start(): void {
        this.log('Starting simulation.');
        this.running = true;
        this.loop(this.options.homeLocation).catch((error) => this.logError(`Simulation failed: ${error}`));
    }

    override stop(): void {
        super.stop();
        this.wake?.();
    }

    override control(command: SimulatorCommand): void {
        super.control(command);
        if (command.action === 'setNextDestination' && command.position) {
            this.dispatchIfAvailable();
        }
    }

    override receiveAlarm(alarm: Alarm): void {
        if (this.correctAlarm(alarm)) {
            return;
        }
        if (alarm.abortedAt != null) {
            // The unit is alarmed again if the mission is reopened.
            this.handled.delete(alarm.id);
            return;
        }
        if (this.handled.has(alarm.id)) {
            return;
        }
        if (Date.now() - alarm.timestamp > MAX_ALARM_AGE_MS) {
            this.log(`Not responding to alarm "${alarm.title}", it is too old.`);
            return;
        }
        this.log(`Received alarm "${alarm.title}".`);
        this.queue.push(alarm);
        this.publishDetails();
        this.dispatchIfAvailable();
    }

    override correctAlarm(alarm: Alarm): boolean {
        const current = this.current;
        if (current?.alarm?.id === alarm.id && !current.aborted) {
            // Replayed alarms can be older than what is known.
            if (alarm.updatedAt < current.alarm.updatedAt) {
                return true;
            }
            if (alarm.abortedAt != null) {
                this.abortCurrent(current, alarm);
            } else {
                this.correctCurrent(current, alarm);
            }
            return true;
        }
        const queued = this.queue.findIndex((a) => a.id === alarm.id);
        if (queued < 0) {
            return false;
        }
        if (alarm.updatedAt < this.queue[queued].updatedAt) {
            return true;
        }
        if (alarm.abortedAt != null) {
            this.log(`Queued alarm "${alarm.title}" was aborted.`);
            this.queue.splice(queued, 1);
        } else {
            this.queue[queued] = alarm;
        }
        this.publishDetails();
        return true;
    }

    /** Calls the vehicle off, on the way or on scene. */
    private abortCurrent(current: Dispatch, alarm: Alarm): void {
        this.log(`Alarm "${alarm.title}" was aborted.`);
        current.alarm = alarm;
        current.aborted = true;
        this.handled.delete(alarm.id);
        this.leave();
    }

    /** Applies a correction of the alarm being responded to; the vehicle drives on to a new location. */
    private correctCurrent(current: Dispatch, alarm: Alarm): void {
        const {latitude, longitude} = current.position;
        const moved = alarm.position.latitude !== latitude || alarm.position.longitude !== longitude;
        current.alarm = alarm;
        if (moved) {
            this.log('The location of the alarm changed, rerouting.');
            current.position = alarm.position;
            this.leave();
        }
        this.publishDetails();
    }

    /** Ends the drive to the current location or the stay there. */
    private leave(): void {
        if (this.activity === 'onScene') {
            this.endWait();
        } else {
            this.interruptLeg();
        }
    }

    private dispatchIfAvailable(): void {
        this.wake?.();
        if (this.activity === 'returning') {
            this.interruptLeg();
        }
    }

    private hasNextDispatch(): boolean {
        return this.nextDestination !== null || this.queue.length > 0;
    }

    private takeNextDispatch(): Dispatch | null {
        const position = this.takeNextDestination();
        if (position) {
            return {alarm: null, position};
        }
        const alarm = this.queue.shift();
        if (!alarm) {
            return null;
        }
        this.handled.add(alarm.id);
        return {alarm, position: alarm.position};
    }

    private waitForDispatch(): Promise<void> {
        return new Promise<void>((resolve) => {
            this.wake = resolve;
            this.setPhase('Waiting for alarm');
        }).finally(() => {
            this.wake = null;
        });
    }

    private async loop(home: LatLonPosition): Promise<void> {
        this.setStatus(2);
        this.setPosition(home);

        while (this.running) {
            const dispatch = this.takeNextDispatch();
            if (!dispatch) {
                this.activity = 'waiting';
                await this.waitForDispatch();
                continue;
            }
            await this.respond(dispatch, home);
            // The next alarm is responded to from where the vehicle is.
            if (this.running && !this.hasNextDispatch()) {
                await this.returnHome(home);
            }
        }
    }

    private async respond(dispatch: Dispatch, home: LatLonPosition): Promise<void> {
        this.current = dispatch;
        this.dispatches++;
        const dispatchedAt = Date.now();
        let destination: LatLonPosition | null = null;
        let reached = false;
        // Drives on if the location is corrected, on the way or on scene.
        while (this.running && !dispatch.aborted && destination !== dispatch.position) {
            destination = dispatch.position;
            this.log(`Dispatching to location: ${destination.latitude}, ${destination.longitude}`);
            this.activity = 'responding';
            if (this.getStatus() !== 3) this.setStatus(3);
            const arrived = await this.runLeg(this.getPosition() ?? home, destination, 'Responding to emergency');
            if (!arrived || dispatch.aborted || destination !== dispatch.position) {
                continue;
            }
            if (!reached) {
                this.lastResponseMs = Date.now() - dispatchedAt;
                reached = true;
            }
            this.activity = 'onScene';
            this.setStatus(4);
            await this.waitPhase('On scene', randomInt(...TIME_ON_SCENE_SECONDS) * 1000);
        }
        this.current = null;
    }

    /** Drives home, unless there is another dispatch on the way. */
    private async returnHome(home: LatLonPosition): Promise<void> {
        this.log('Returning to home location.');
        this.activity = 'returning';
        this.setStatus(1);
        let arrived = false;
        while (this.running && !arrived && !this.hasNextDispatch()) {
            arrived = await this.runLeg(this.getPosition() ?? home, home, 'Returning to station');
        }
        if (!this.running || !arrived) {
            return;
        }
        this.setPosition(home);
        this.setStatus(2);
        this.log('Arrived at home location.');
    }

    protected describePlaces(): Record<string, LatLonPosition> {
        const places: Record<string, LatLonPosition> = {};
        if (this.current) places['Emergency'] = this.current.position;
        places['Home station'] = this.options.homeLocation;
        return places;
    }

    protected describeStats(): Record<string, string | number> {
        const stats: Record<string, string | number> = {};
        if (this.current) {
            stats['Current alarm'] = this.current.alarm?.title ?? 'Set manually';
        }
        if (this.queue.length > 0) {
            stats['Queued alarms'] = this.queue.length;
        }
        stats['Dispatches'] = this.dispatches;
        stats['Time on scene'] = `${TIME_ON_SCENE_SECONDS[0]}–${TIME_ON_SCENE_SECONDS[1]} s`;
        if (this.lastResponseMs != null) {
            stats['Last response time'] = `${Math.round(this.lastResponseMs / 1000)} s`;
        }
        return stats;
    }
}
