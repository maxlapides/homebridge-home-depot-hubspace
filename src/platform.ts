import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';
import { HubspaceAccessory } from './accessory.ts';
import { HubspaceAuth } from './auth.ts';
import { HubspaceClient } from './client.ts';
import { parseConfig } from './config.ts';
import { DeviceStore } from './device-store.ts';
import { isDevice, mapDevices, type Device, type DeviceType } from './devices.ts';
import { AuthError, describeError } from './errors.ts';
import { ENDPOINTS, PLATFORM_NAME, PLUGIN_NAME, TIMING } from './settings.ts';

const TOKEN_FILE = 'hubspace-session.json';
/** A device has to be absent from this many device lists in a row before its accessory is removed. */
const REMOVE_AFTER_MISSES = 3;

interface Registration {
    accessory: PlatformAccessory;
    handler?: HubspaceAccessory;
    misses: number;
}

/**
 * Keeps HomeKit in sync with a Hubspace account.
 *
 * One loop does all recurring work and never ends on its own, so every kind of outage heals without a restart.
 */
export class HubspacePlatform implements DynamicPlatformPlugin {
    readonly #log: Logging;
    readonly #api: API;
    readonly #registrations = new Map<string, Registration>();
    readonly #shutdown = new AbortController();
    readonly #reportedUnsupported = new Set<string>();
    readonly #pollIntervalMs: number = 0;
    readonly #glassDoorType?: DeviceType;
    readonly #client?: HubspaceClient;
    readonly #store?: DeviceStore;
    #nextDiscoveryAt = 0;
    #discoveryFailing = false;

    constructor(log: Logging, platformConfig: PlatformConfig, api: API) {
        this.#log = log;
        this.#api = api;

        const config = parseConfig(platformConfig);

        if (!config) {
            log.error('Enter your Hubspace username and password in the plugin settings, then restart Homebridge.');
            return;
        }

        const auth = new HubspaceAuth({
            username: config.username,
            password: config.password,
            baseUrl: ENDPOINTS.auth,
            tokenFile: join(api.user.storagePath(), TOKEN_FILE),
            log
        });

        this.#pollIntervalMs = config.pollIntervalMs;
        this.#glassDoorType = config.glassDoorType;
        this.#client = new HubspaceClient(auth, ENDPOINTS);
        this.#store = new DeviceStore(this.#client, Math.max(3 * config.pollIntervalMs, 3 * 60_000));

        api.on('didFinishLaunching', () => void this.#run());
        api.on('shutdown', () => {
            this.#shutdown.abort();
            this.#store?.stop();
        });
    }

    /** Homebridge calls this at startup for every accessory it remembers, before the cloud has been contacted. */
    configureAccessory(accessory: PlatformAccessory): void {
        const registration: Registration = { accessory, misses: 0 };
        const { device } = accessory.context;

        this.#registrations.set(accessory.UUID, registration);

        // Control the accessory right away, so it recovers with the connection even if discovery keeps failing.
        if (isDevice(device)) this.#attach(registration, device);
    }

    async #run(): Promise<void> {
        let connected = false;
        let failures = 0;
        let failingSince = 0;
        let nextReminderAt = 0;

        while (!this.#shutdown.signal.aborted) {
            let wait = this.#pollIntervalMs;

            try {
                await this.#sync();

                if (failures > 0) {
                    const seconds = Math.round((Date.now() - failingSince) / 1000);

                    this.#log.info(`Connected to Hubspace again after ${formatDuration(seconds)}.`);
                    failures = 0;
                } else if (!connected) {
                    this.#log.info('Connected to Hubspace.');
                }

                connected = true;
            } catch (error) {
                const now = Date.now();

                if (failures === 0) failingSince = now;
                if (failures === 0 || now >= nextReminderAt) {
                    const level = error instanceof AuthError ? 'error' : 'warn';

                    this.#log[level](`Cannot reach Hubspace: ${describeError(error)}. Retrying automatically.`);
                    nextReminderAt = now + TIMING.outageReminder;
                } else {
                    this.#log.debug(`Attempt ${failures + 1} to reach Hubspace failed:`, describeError(error));
                }

                wait = Math.min(TIMING.maxRetry, TIMING.firstRetry * 2 ** Math.min(failures, 10));
                failures++;
            }

            await delay(wait, undefined, { signal: this.#shutdown.signal }).catch(() => undefined);
        }
    }

    /** @throws If nothing could be fetched from the cloud */
    async #sync(): Promise<void> {
        let discoveryError: Error | undefined;

        if (Date.now() >= this.#nextDiscoveryAt) {
            try {
                await this.#discover();
                this.#nextDiscoveryAt = Date.now() + TIMING.discoveryInterval;
                this.#discoveryFailing = false;
            } catch (error) {
                discoveryError = error instanceof Error ? error : new Error(String(error));
            }
        }

        const hasDevices = [...this.#registrations.values()].some(({ handler }) => handler);

        // Known devices keep working even when only the device list is broken.
        if (discoveryError && !hasDevices) throw discoveryError;

        await this.#store?.refreshAll();

        if (discoveryError && !this.#discoveryFailing) {
            this.#discoveryFailing = true;
            this.#log.warn('Could not update the device list. Known devices keep working:', describeError(discoveryError));
        }
    }

    async #discover(): Promise<void> {
        if (!this.#client) return;

        const { devices, unsupported, complete } = mapDevices(
            await this.#client.getMetaDevices(), this.#api.hap.uuid.generate, this.#glassDoorType
        );

        for (const device of devices) this.#register(device);

        for (const name of unsupported) {
            if (this.#reportedUnsupported.has(name)) continue;

            this.#reportedUnsupported.add(name);
            this.#log.info('Skipping a device this plugin does not support:', name);
        }

        if (complete) this.#removeMissing(new Set(devices.map(device => device.uuid)));
    }

    #register(device: Device): void {
        const known = this.#registrations.get(device.uuid);

        if (known) {
            const changed = JSON.stringify(known.accessory.context.device) !== JSON.stringify(device);

            known.misses = 0;
            if (!changed && known.handler) return;

            this.#attach(known, device);
            this.#api.updatePlatformAccessories([known.accessory]);
            return;
        }

        const registration: Registration = { accessory: new this.#api.platformAccessory(device.name, device.uuid), misses: 0 };

        this.#log.info('Adding accessory:', device.name);
        this.#attach(registration, device);
        this.#registrations.set(device.uuid, registration);
        this.#api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [registration.accessory]);
    }

    /** Removing an accessory also deletes its room and automations in the Home app, so one odd response is not enough. */
    #removeMissing(present: Set<string>): void {
        for (const [uuid, registration] of this.#registrations) {
            if (present.has(uuid) || ++registration.misses < REMOVE_AFTER_MISSES) continue;

            this.#log.info('Removing an accessory that is no longer in Hubspace:', registration.accessory.displayName);
            registration.handler?.dispose();
            this.#registrations.delete(uuid);
            this.#api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [registration.accessory]);
        }
    }

    #attach(registration: Registration, device: Device): void {
        if (!this.#store) return;

        registration.handler?.dispose();
        registration.accessory.context.device = device;
        registration.handler = new HubspaceAccessory(
            { api: this.#api, log: this.#log, store: this.#store }, registration.accessory, device
        );
    }
}

function formatDuration(seconds: number): string {
    return seconds < 120 ? `${seconds} seconds` : `${Math.round(seconds / 60)} minutes`;
}
