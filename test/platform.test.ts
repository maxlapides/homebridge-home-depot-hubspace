import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Characteristic, CharacteristicValue, Logging, PlatformAccessory } from 'homebridge';
import { HomebridgeAPI, type InternalAPIEvent } from '../node_modules/homebridge/dist/api.js';
import { HubspacePlatform } from '../src/platform.ts';
import { ENDPOINTS, TIMING } from '../src/settings.ts';
import { DOOR, FakeCloud } from './fake-cloud.ts';

Object.assign(TIMING, {
    authTimeout: 150,
    readTimeout: 150,
    writeTimeout: 150,
    requestRetryDelay: 5,
    loginCooldownAfterOutage: 20,
    firstRetry: 20,
    maxRetry: 40,
    minPollInterval: 30,
    writeSettle: 150,
    fresh: 0,
    homeKitRead: 400
});

let cloud: FakeCloud;
let storage: string;
let running: Homebridge[];

/** Runs the plugin against Homebridge's real API and HomeKit objects. */
class Homebridge {
    readonly log: string[] = [];
    readonly accessories = new Map<string, PlatformAccessory>();
    readonly api = new HomebridgeAPI();
    removed = 0;

    constructor(cached: PlatformAccessory[] = [], password = 'secret') {
        const write = (level: string) => (...parts: unknown[]) => void this.log.push([level, ...parts].join(' '));
        const log = { info: write('info'), warn: write('warn'), error: write('error'), debug: write('debug') } as unknown as Logging;

        this.api.user.storagePath = () => storage;
        this.api.on('registerPlatformAccessories' as InternalAPIEvent.REGISTER_PLATFORM_ACCESSORIES, added => {
            added.forEach(a => this.accessories.set(a.UUID, a));
        });
        this.api.on('unregisterPlatformAccessories' as InternalAPIEvent.UNREGISTER_PLATFORM_ACCESSORIES, removed => {
            this.removed += removed.length;
            removed.forEach(a => this.accessories.delete(a.UUID));
        });

        const platform = new HubspacePlatform(
            log, { platform: 'Hubspace', username: 'me@example.com', password, pollInterval: 0.03 }, this.api
        );

        for (const accessory of cached) {
            this.accessories.set(accessory.UUID, accessory);
            platform.configureAccessory(accessory);
        }

        this.api.signalFinished();
        running.push(this);
    }

    get power(): Characteristic {
        const [accessory] = this.accessories.values();

        assert.ok(accessory, 'no accessory is registered');

        return accessory.getService(this.api.hap.Service.Switch)!.getCharacteristic(this.api.hap.Characteristic.On);
    }

    /** Reads like the Home app does. */
    read(): Promise<unknown> {
        return this.power.handleGetRequest().catch(() => 'No Response');
    }

    write(value: CharacteristicValue): Promise<unknown> {
        return this.power.handleSetRequest(value).then(() => 'ok', () => 'No Response');
    }

    stop(): void {
        this.api.signalShutdown();
    }
}

/** An accessory as version 2 left it in Homebridge's cache. */
function cachedDoor(): PlatformAccessory {
    const { hap, platformAccessory } = new HomebridgeAPI();
    const accessory = new platformAccessory('Front door', hap.uuid.generate(DOOR.id));

    accessory.addService(hap.Service.Switch);
    accessory.context.device = {
        uuid: accessory.UUID, deviceId: 'd00r', name: 'Front door', type: 'switch', manufacturer: 'Feather River',
        model: ['TBD'], functions: [{ characteristic: 1, attributeId: '2' }]
    };

    return accessory;
}

async function until(condition: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 300; i++) {
        if (condition()) return;
        await delay(10);
    }
    assert.fail(`timed out waiting until ${what}`);
}

beforeEach(async () => {
    running = [];
    cloud = new FakeCloud();
    storage = await mkdtemp(join(tmpdir(), 'hubspace-'));

    const url = await cloud.start();

    Object.assign(ENDPOINTS, { auth: url, api: `${url}/v1`, semantics: `${url}/v1` });
});

afterEach(async () => {
    for (const homebridge of running) homebridge.stop();
    cloud.stop();
    await rm(storage, { recursive: true });
});

for (const fault of ['hang', 'drop', 'portal', 503, 404] as const) {
    test(`recovers when the cloud is unavailable at startup (${fault})`, async () => {
        cloud.breakEverything(fault);

        const homebridge = new Homebridge();

        await until(() => homebridge.log.filter(line => line.includes('Attempt')).length >= 2, 'it has retried');
        assert.equal(homebridge.log.filter(line => line.startsWith('warn')).length, 1, 'an outage is reported once');

        cloud.faults.clear();
        await until(() => homebridge.accessories.size === 1, 'the door is added');
        assert.equal(await homebridge.read(), false);
    });

    test(`recovers from an outage while running (${fault})`, async () => {
        cloud.accessTokenSeconds = 0;

        const homebridge = new Homebridge();

        await until(() => homebridge.accessories.size === 1, 'the door is added');
        cloud.breakEverything(fault);
        await until(() => homebridge.log.some(line => line.includes('Cannot reach')), 'the outage is noticed');

        cloud.attributes[2] = '1';
        cloud.faults.clear();
        await until(() => homebridge.power.value === true, 'the new state is pushed to HomeKit');
        await until(() => homebridge.log.some(line => line.includes('Connected to Hubspace again')), 'the recovery is logged');
        assert.equal(homebridge.removed, 0);
    });
}

test('logs the first connection once', async () => {
    const homebridge = new Homebridge([cachedDoor()]);

    await until(() => homebridge.log.some(line => line.includes('Connected to Hubspace.')), 'it is logged');
    await delay(150);
    assert.equal(homebridge.log.filter(line => line.includes('Connected to Hubspace')).length, 1);
});

test('controls accessories cached by version 2 even when discovery is broken', async () => {
    cloud.faults.set('devices', 500);

    const homebridge = new Homebridge([cachedDoor()]);

    assert.equal(await homebridge.write(true), 'ok');
    assert.equal(cloud.attributes[2], '1');
    assert.equal(await homebridge.read(), true);
    assert.equal(homebridge.removed, 0);
});

test('keeps the accessory identity from version 2', async () => {
    const homebridge = new Homebridge([cachedDoor()]);

    await until(() => cloud.count('devices') > 0 && cloud.count('status') > 1, 'discovery has run');
    assert.equal(homebridge.accessories.size, 1);
    assert.equal(homebridge.removed, 0);
});

test('removes an accessory only after it is missing from several device lists', async t => {
    const interval = TIMING.discoveryInterval;

    t.after(() => TIMING.discoveryInterval = interval);
    TIMING.discoveryInterval = 0;
    cloud.metaDevices = [];

    const homebridge = new Homebridge([cachedDoor()]);

    await until(() => homebridge.removed === 1, 'the door is removed');
    assert.ok(cloud.count('devices') >= 3);
});

test('does not count an unreadable device list entry as a removed device', async t => {
    const interval = TIMING.discoveryInterval;

    t.after(() => TIMING.discoveryInterval = interval);
    TIMING.discoveryInterval = 0;
    cloud.metaDevices = [{ id: DOOR.id, typeId: DOOR.typeId, friendlyName: DOOR.friendlyName }];

    const homebridge = new Homebridge([cachedDoor()]);

    await until(() => cloud.count('devices') >= 6, 'several device lists were read');
    assert.equal(homebridge.removed, 0);
});

test('tells HomeKit when a command fails, without repeating one that was refused', async () => {
    const homebridge = new Homebridge([cachedDoor()]);

    assert.equal(await homebridge.read(), false);
    cloud.faults.set('write', 424);
    assert.equal(await homebridge.write(true), 'No Response');
    assert.equal(cloud.count('write'), 1);
});

test('repeats a command when the connection drops', async () => {
    const homebridge = new Homebridge([cachedDoor()]);

    cloud.faultsOnce.set('write', 'drop');
    assert.equal(await homebridge.write(true), 'ok');
    assert.equal(cloud.count('write'), 2);
    assert.equal(cloud.attributes[2], '1');
});

test('does not flip back while the cloud still reports the state from before a command', async () => {
    const homebridge = new Homebridge([cachedDoor()]);

    assert.equal(await homebridge.write(true), 'ok');
    cloud.attributes[2] = '0';

    const polls = cloud.count('status');

    await until(() => cloud.count('status') >= polls + 2, 'the state was polled again');
    assert.equal(homebridge.power.value, true);
    await until(() => homebridge.power.value === false, 'the cloud state wins in the end');
});

test('shows a device as not responding while it is offline', async () => {
    const homebridge = new Homebridge([cachedDoor()]);

    assert.equal(await homebridge.read(), false);
    cloud.available = false;
    await until(() => Number(homebridge.power.statusCode) !== 0, 'HomeKit is told');
    assert.equal(await homebridge.read(), 'No Response');

    cloud.available = true;
    await until(() => Number(homebridge.power.statusCode) === 0, 'HomeKit is told again');
    assert.equal(await homebridge.read(), false);
});

test('restarts with the saved session instead of logging in again', async () => {
    const first = new Homebridge([cachedDoor()]);

    assert.equal(await first.read(), false);
    first.stop();

    const file = join(storage, 'hubspace-session.json');

    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.doesNotMatch(await readFile(file, 'utf8'), /secret|me@example\.com/);

    assert.equal(await new Homebridge([cachedDoor()]).read(), false);
    assert.equal(cloud.count('token', 'grant_type=password'), 1);
    assert.equal(cloud.count('token', 'grant_type=refresh_token'), 1);
});

test('keeps the session through a login service outage', async () => {
    cloud.accessTokenSeconds = 0;

    const homebridge = new Homebridge([cachedDoor()]);

    assert.equal(await homebridge.read(), false);
    cloud.faults.set('token', 503);
    await until(() => homebridge.log.some(line => line.includes('Attempt 2')), 'it has retried');
    cloud.faults.clear();
    await until(() => homebridge.log.some(line => line.includes('Connected to Hubspace again')), 'it has recovered');
    assert.equal(cloud.count('token', 'grant_type=password'), 1);
});

test('renews a token that the API rejects early', async () => {
    const homebridge = new Homebridge([cachedDoor()]);

    assert.equal(await homebridge.read(), false);
    cloud.rejectCurrentTokens();
    assert.equal(await homebridge.write(true), 'ok');
    assert.equal(cloud.count('token', 'grant_type=password'), 1);
});

test('does not hammer the login service when the password is wrong', async () => {
    const homebridge = new Homebridge([cachedDoor()], 'wrong');

    await until(() => homebridge.log.filter(line => line.includes('Attempt')).length >= 4, 'it has retried');
    assert.equal(cloud.count('token'), 1);
    assert.ok(homebridge.log.some(line => line.startsWith('error') && line.includes('rejected the username or password')));
});

test('leaves cached accessories alone when the credentials are missing', () => {
    const homebridge = new Homebridge([cachedDoor()], '');

    assert.ok(homebridge.log.some(line => line.startsWith('error')));
    assert.equal(homebridge.removed, 0);
});
