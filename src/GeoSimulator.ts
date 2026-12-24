/*
 * GeoSimulator.ts
 * ---------------
 * Owns the running connectors and vehicles and wires them together.
 * Every vehicle is also attached to the LiveStateConnector, which feeds the web server.
 */

import {Database} from 'sqlite';
import {Alarm, ConfigType, ConnectorStatus, SimulatorCommand, VehicleConfig} from './Types';
import {ApplicationLogger} from './utils/Logger';
import {Vehicle} from './entities/Vehicle';
import {AbstractConnector} from './connectors/AbstractConnector';
import {isExporter} from './connectors/Exporter';
import {isAlarmIngestor} from './connectors/Ingestor';
import {LiveStateConnector} from './connectors/LiveStateConnector';
import {createConnector} from './connectors/createConnector';
import {createSimulator} from './simulator/createSimulator';

const LOG_META = {service: 'GeoSimulator', id: 'Main'};

export class GeoSimulator {
    private vehicles = new Map<string, Vehicle>();
    private connectors = new Map<string, AbstractConnector>();
    // Removes the status listener of each running connector.
    private statusSubscriptions = new Map<string, () => void>();
    // Connectors from the stored config that could not be set up, by ID.
    private failedConnectors = new Map<string, ConnectorStatus>();
    // Last alarm of units without a running vehicle, by lower-case unit ID. Passed on once the vehicle is added,
    // e.g. for alarms replayed at startup before the vehicles are loaded.
    private undeliveredAlarms = new Map<string, Alarm>();
    private liveState: LiveStateConnector;

    constructor(db: Database) {
        this.liveState = new LiveStateConnector('live-state', db);
    }

    getLiveState(): LiveStateConnector {
        return this.liveState;
    }

    /**
     * Sets up all connectors and enabled vehicles of a stored config. A connector that cannot be set up is
     * skipped (and logged), so one unreachable endpoint does not prevent the rest from starting.
     */
    async load(config: ConfigType): Promise<void> {
        // Before any vehicle is attached: RouteSimulators already emit their route during setup.
        await this.liveState.setup();
        for (const connectorConfig of config.connectors) {
            try {
                this.addConnector(await createConnector(connectorConfig));
            } catch (e) {
                ApplicationLogger.error(`Connector "${connectorConfig.name}" could not be set up: ${e}`, LOG_META);
                this.failedConnectors.set(connectorConfig.id, {
                    state: 'error',
                    message: `Could not be set up: ${e instanceof Error ? e.message : e}`,
                    since: Date.now(),
                });
            }
        }
        for (const vehicleConfig of config.vehicles) {
            if (vehicleConfig.enabled) {
                await this.addVehicle(vehicleConfig);
            }
        }
    }

    /** Runs a connector that is already set up; its status changes and received alarms go to the live state. */
    addConnector(connector: AbstractConnector): void {
        const id = connector.getId();
        this.failedConnectors.delete(id);
        this.connectors.set(id, connector);
        this.statusSubscriptions.set(
            id,
            connector.onStatusChange((status) => this.liveState.notifyConnectorStatus(id, status)),
        );
        this.liveState.notifyConnectorStatus(id, connector.getStatus());
        if (isAlarmIngestor(connector)) {
            connector.setAlarmListener((unitId, alarm) => this.receiveAlarm(unitId, alarm));
        }
    }

    /** Records an alarm and passes it to the vehicle whose ID is the unit ID. */
    private receiveAlarm(unitId: string, alarm: Alarm): void {
        const isLast = this.liveState.recordAlarm(unitId, alarm);
        const key = unitId.toLowerCase();
        const vehicle = [...this.vehicles.values()].find((v) => v.getId().toLowerCase() === key);
        if (!isLast) {
            // Already known, e.g. replayed after a restart, or not the unit's last alarm. The latter can still be a
            // change of an alarm that the vehicle is responding to.
            vehicle?.correctAlarm(alarm);
        } else if (vehicle) {
            vehicle.receiveAlarm(alarm);
        } else {
            this.undeliveredAlarms.set(key, alarm);
        }
    }

    /** The running connector with this ID, if any. */
    getConnector(id: string): AbstractConnector | undefined {
        return this.connectors.get(id);
    }

    /** Status of every connector of the config, by ID: the running ones and those that could not be set up. */
    getConnectorStatuses(): Record<string, ConnectorStatus> {
        const statuses: Record<string, ConnectorStatus> = Object.fromEntries(this.failedConnectors);
        for (const [id, connector] of this.connectors) {
            statuses[id] = connector.getStatus();
        }
        return statuses;
    }

    /**
     * Replaces the running connector with the same ID (if any) by `connector` and, if it is an exporter, attaches
     * the given running vehicles to it.
     */
    replaceConnector(connector: AbstractConnector, vehicleIds: string[]): void {
        this.removeConnector(connector.getId());
        this.addConnector(connector);
        if (!isExporter(connector)) {
            return;
        }
        for (const id of vehicleIds) {
            const vehicle = this.vehicles.get(id);
            if (vehicle) {
                connector.attachEntity(vehicle);
            }
        }
    }

    /** Disconnects a connector and detaches it from all vehicles. Returns false if it is not running. */
    removeConnector(id: string): boolean {
        this.failedConnectors.delete(id);
        const connector = this.connectors.get(id);
        if (!connector) {
            return false;
        }
        // A replaced connector must not report its shutdown as the state of its successor with the same ID.
        this.statusSubscriptions.get(id)?.();
        this.statusSubscriptions.delete(id);
        if (isExporter(connector)) {
            connector.detachAll();
        }
        connector.disconnect();
        this.connectors.delete(id);
        return true;
    }

    /** Creates a vehicle with its simulator and attaches it to its exporters, without starting it. */
    async addVehicle(vehicleConfig: VehicleConfig): Promise<void> {
        if (this.vehicles.has(vehicleConfig.id)) {
            ApplicationLogger.warn(`Vehicle with ID ${vehicleConfig.id} already exists. Skipping addition.`, LOG_META);
            return;
        }
        const simulator = createSimulator(vehicleConfig);
        if (!simulator) {
            ApplicationLogger.error(
                `Unknown simulator "${vehicleConfig.simulator}" for vehicle ${vehicleConfig.id}.`,
                LOG_META,
            );
            return;
        }

        const vehicle = new Vehicle(vehicleConfig.id, vehicleConfig.name, simulator);
        this.vehicles.set(vehicle.getId(), vehicle);
        this.liveState.attachEntity(vehicle);
        for (const connId of vehicleConfig.connectors) {
            const connector = this.connectors.get(connId);
            if (connector && isExporter(connector)) {
                connector.attachEntity(vehicle);
            }
        }
        const alarmKey = vehicle.getId().toLowerCase();
        const alarm = this.undeliveredAlarms.get(alarmKey);
        if (alarm) {
            this.undeliveredAlarms.delete(alarmKey);
            vehicle.receiveAlarm(alarm);
        }
        await vehicle.setup();
    }

    /** Adds a vehicle to the running simulation and starts it. */
    async launchVehicle(vehicleConfig: VehicleConfig): Promise<void> {
        await this.addVehicle(vehicleConfig);
        this.vehicles.get(vehicleConfig.id)?.start();
        this.liveState.notifyReloaded();
    }

    /** Stops a vehicle and detaches it from all exporters. Returns false if it is not running. */
    removeVehicle(id: string): boolean {
        const vehicle = this.vehicles.get(id);
        if (!vehicle) {
            return false;
        }
        vehicle.stop();
        for (const connector of this.connectors.values()) {
            if (isExporter(connector)) {
                connector.detachEntity(id);
            }
        }
        this.liveState.detachEntity(id);
        this.vehicles.delete(id);
        this.liveState.notifyReloaded();
        return true;
    }

    /**
     * Passes a command to a running vehicle's simulator. Returns false if the vehicle is not running;
     * throws a ControlError if the command cannot be applied right now.
     */
    controlVehicle(id: string, command: SimulatorCommand): boolean {
        const vehicle = this.vehicles.get(id);
        if (!vehicle) {
            return false;
        }
        vehicle.control(command);
        return true;
    }

    /** Starts all loaded vehicles. */
    start(): void {
        ApplicationLogger.info('Starting GeoSimulator', LOG_META);
        for (const vehicle of this.vehicles.values()) {
            vehicle.start();
        }
        this.liveState.notifyReloaded();
    }

    stop(): void {
        for (const vehicle of this.vehicles.values()) {
            vehicle.stop();
        }
        for (const unsubscribe of this.statusSubscriptions.values()) {
            unsubscribe();
        }
        this.statusSubscriptions.clear();
        for (const connector of this.connectors.values()) {
            connector.disconnect();
        }
        this.vehicles.clear();
        this.connectors.clear();
        this.liveState.detachAll();
        this.liveState.disconnect();
    }
}
