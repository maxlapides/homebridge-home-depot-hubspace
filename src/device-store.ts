import type { HubspaceClient } from './client.ts';
import { ConnectionError } from './errors.ts';
import { TIMING } from './settings.ts';

const REFRESH_CONCURRENCY = 4;

export interface AttributeValue {
    value: string;
    data: string;
}

/** @param reachable False when the device is offline or its last known state is too old to trust */
export type DeviceListener = (reachable: boolean) => void;

interface Entry {
    attributes: Map<string, AttributeValue>;
    available: boolean;
    updatedAt: number;
    refresh?: Promise<void>;
    listeners: Set<DeviceListener>;
    /** Attributes being written, and until when cloud values for them are ignored. */
    holds: Map<string, number>;
    /** Latest write per attribute. */
    writes: Map<string, symbol>;
    writeQueue: Promise<unknown>;
    settleTimer?: NodeJS.Timeout;
}

/** Keeps the last known state of each physical device, so HomeKit gets answers without waiting for the cloud. */
export class DeviceStore {
    readonly #client: Pick<HubspaceClient, 'getDeviceStatus' | 'writeAttribute'>;
    readonly #staleAfterMs: number;
    readonly #entries = new Map<string, Entry>();

    constructor(client: Pick<HubspaceClient, 'getDeviceStatus' | 'writeAttribute'>, staleAfterMs: number) {
        this.#client = client;
        this.#staleAfterMs = staleAfterMs;
    }

    subscribe(deviceId: string, listener: DeviceListener): () => void {
        const { listeners } = this.#entry(deviceId);

        listeners.add(listener);

        return () => {
            listeners.delete(listener);
        };
    }

    isReachable(deviceId: string): boolean {
        const { available, updatedAt } = this.#entry(deviceId);

        return available && Date.now() - updatedAt < this.#staleAfterMs;
    }

    isFresh(deviceId: string): boolean {
        return Date.now() - this.#entry(deviceId).updatedAt < TIMING.fresh;
    }

    get(deviceId: string, attributeId: string): AttributeValue | undefined {
        return this.#entry(deviceId).attributes.get(attributeId);
    }

    /** Fetches the state of one device. Simultaneous calls share a request. */
    refresh(deviceId: string): Promise<void> {
        const entry = this.#entry(deviceId);

        return entry.refresh ??= this.#fetch(deviceId, entry).finally(() => entry.refresh = undefined);
    }

    /**
     * Refreshes every device that has a listener.
     * @throws The first error if no device could be refreshed
     */
    async refreshAll(): Promise<void> {
        const pending = [...this.#entries].filter(([, entry]) => entry.listeners.size > 0).map(([deviceId]) => deviceId);
        const total = pending.length;
        const errors: unknown[] = [];

        await Promise.all(Array.from({ length: REFRESH_CONCURRENCY }, async () => {
            for (let deviceId = pending.shift(); deviceId !== undefined; deviceId = pending.shift()) {
                try {
                    await this.refresh(deviceId);
                } catch (error) {
                    errors.push(error);
                    this.#notify(deviceId);
                }
            }
        }));

        if (total > 0 && errors.length === total) throw errors[0];
    }

    /**
     * Writes an attribute. Writes to one device run in order, and one that has been replaced by a newer value is skipped.
     * @throws If Hubspace did not accept the value
     */
    async write(deviceId: string, attributeId: string, next: AttributeValue): Promise<void> {
        const entry = this.#entry(deviceId);
        const id = Symbol(attributeId);
        const isCurrent = () => entry.writes.get(attributeId) === id;

        entry.writes.set(attributeId, id);
        entry.holds.set(attributeId, Infinity);

        const result = entry.writeQueue.then(async () => {
            if (isCurrent()) await this.#client.writeAttribute(deviceId, attributeId, next.data, isCurrent);
        });

        entry.writeQueue = result.catch(() => undefined);

        try {
            await result;
            if (!isCurrent()) return;

            entry.attributes.set(attributeId, next);
            entry.holds.set(attributeId, Date.now() + TIMING.writeSettle);
            this.#notify(deviceId);
        } catch (error) {
            // Whoever replaced this write reports the outcome.
            if (!isCurrent()) return;

            entry.holds.delete(attributeId);
            throw error;
        } finally {
            this.#refreshAfterSettling(deviceId, entry);
        }
    }

    stop(): void {
        for (const { settleTimer } of this.#entries.values()) clearTimeout(settleTimer);
    }

    async #fetch(deviceId: string, entry: Entry): Promise<void> {
        const status = await this.#client.getDeviceStatus(deviceId);
        const now = Date.now();

        for (const { id, value, data } of status.attributes) {
            const attributeId = String(id);

            if ((entry.holds.get(attributeId) ?? 0) > now) continue;

            entry.holds.delete(attributeId);
            entry.attributes.set(attributeId, { value: String(value ?? ''), data: String(data ?? '') });
        }

        entry.available = status.deviceState?.available !== false;
        entry.updatedAt = now;
        this.#notify(deviceId);
    }

    #refreshAfterSettling(deviceId: string, entry: Entry): void {
        clearTimeout(entry.settleTimer);
        entry.settleTimer = setTimeout(() => {
            // The regular poll reports outages, so a failure here needs no handling.
            this.refresh(deviceId).catch(() => undefined);
        }, TIMING.writeSettle + 500);
        entry.settleTimer.unref();
    }

    #notify(deviceId: string): void {
        const reachable = this.isReachable(deviceId);

        for (const listener of this.#entry(deviceId).listeners) listener(reachable);
    }

    #entry(deviceId: string): Entry {
        let entry = this.#entries.get(deviceId);

        if (!entry) {
            entry = {
                attributes: new Map(),
                available: true,
                updatedAt: 0,
                listeners: new Set(),
                holds: new Map(),
                writes: new Map(),
                writeQueue: Promise.resolve()
            };
            this.#entries.set(deviceId, entry);
        }

        return entry;
    }
}

/** Waits for a refresh, but only briefly: HomeKit marks slow plugins as unresponsive. */
export async function withTimeLimit(work: Promise<void>, limitMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ConnectionError(`No answer within ${limitMs / 1000}s`)), limitMs);
    });

    try {
        await Promise.race([work, limit]);
    } finally {
        clearTimeout(timer);
    }
}

