import {ConnectorState, ConnectorStatus} from '../Types';

export type ConnectorStatusListener = (status: ConnectorStatus) => void;

/** Lifecycle and status shared by all connectors. Data flows through the Ingestor (in) and Exporter (out) interfaces. */
export abstract class AbstractConnector {
    private id: string;
    private status: ConnectorStatus = {state: 'connecting', message: null, since: Date.now()};
    private statusListeners: Set<ConnectorStatusListener> = new Set<ConnectorStatusListener>();

    constructor(id: string) {
        this.id = id;
    }

    abstract connect(): void;

    abstract disconnect(): void;

    abstract setup(): Promise<void>;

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

    public getId(): string {
        return this.id;
    }
}
