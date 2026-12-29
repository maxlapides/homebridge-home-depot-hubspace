import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Capability, mapDevices, type MetaDevice } from '../src/devices.ts';
import { DOOR } from './fake-cloud.ts';
import { decodeUint16, encodeByte, encodeUint16, hueSaturationToRgb, rgbToHueSaturation } from '../src/encoding.ts';

const uuid = (seed: string) => `uuid(${seed})`;

function metaDevice(deviceClass: string, functions: [string, string?][], extra: Partial<MetaDevice> = {}): MetaDevice {
    return {
        id: 'id',
        deviceId: 'device',
        typeId: 'metadevice.device',
        friendlyName: 'Patio',
        children: [],
        description: {
            device: { deviceClass, manufacturerName: 'Maker', model: 'A, B' },
            functions: functions.map(([functionClass, functionInstance], index) => (
                { functionClass, functionInstance, values: [{ deviceValues: [{ key: String(index + 1) }] }] }
            ))
        },
        ...extra
    };
}

test('splits a two-outlet plug into accessories with the same IDs and names as version 2', () => {
    const { devices } = mapDevices([metaDevice('power-outlet', [['toggle', 'outlet-1'], ['toggle', 'outlet-2']])], uuid);

    assert.deepEqual(devices.map(({ uuid, name, functions }) => [uuid, name, functions[0].attributeId]), [
        ['uuid(id)', 'Patio', '1'],
        ['uuid(uuid(id))', 'Patio (outlet-2)', '2']
    ]);
});

test('combines the capabilities of a light in one accessory', () => {
    const { devices } = mapDevices([metaDevice('light', [['brightness'], ['power'], ['color-temperature'], ['unknown']])], uuid);

    assert.equal(devices.length, 1);
    assert.deepEqual(devices[0].model, ['A', 'B']);
    assert.deepEqual(devices[0].functions.map(fn => [fn.characteristic, fn.attributeId]), [
        [Capability.Power, '2'], [Capability.Brightness, '1'], [Capability.ColorTemperature, '3']
    ]);
});

test('keeps a door one accessory with its old ID and fills in placeholder details', () => {
    const { devices } = mapDevices([DOOR], uuid, 'window-covering');

    assert.equal(devices.length, 1);
    assert.equal(devices[0].uuid, `uuid(${DOOR.id})`);
    assert.equal(devices[0].type, 'window-covering');
    assert.equal(devices[0].manufacturer, 'Feather River');
    assert.deepEqual(devices[0].model, ['Smart Glass Door']);
    assert.deepEqual(devices[0].functions.map(fn => [fn.characteristic, fn.attributeId]), [
        [Capability.Power, '2'], [Capability.Battery, '65079']
    ]);
});

test('names transformer zones after their entries and does not add the zones twice', () => {
    const zone = (id: string, friendlyName: string) => metaDevice('switch', [['power']], { id, friendlyName });
    const { devices } = mapDevices([
        metaDevice('landscape-transformer', [['toggle', 'zone-1'], ['toggle', 'zone-2']], { children: ['z1', 'z2'] }),
        zone('z1', 'Path'),
        zone('z2', 'Trees')
    ], uuid);

    assert.deepEqual(devices.map(device => device.name), ['Path', 'Trees']);
});

test('ignores rooms, reports unsupported devices and flags unreadable entries', () => {
    const result = mapDevices([
        { id: 'room', typeId: 'metadevice.room' },
        metaDevice('door-lock', [['lock-control']]),
        { id: 'broken', typeId: 'metadevice.device' }
    ], uuid);

    assert.deepEqual(result, { devices: [], unsupported: ['Patio (door-lock)'], complete: false });
});

test('encodes attribute values', () => {
    assert.equal(encodeByte(100), '64');
    assert.equal(encodeUint16(2200), '9808');
    assert.equal(decodeUint16('9808'), 2200);
    assert.equal(decodeUint16(''), undefined);
});

test('converts colors in both directions', () => {
    assert.equal(hueSaturationToRgb(0, 100), 'ff0000');
    assert.equal(hueSaturationToRgb(120, 100), '00ff00');
    assert.equal(hueSaturationToRgb(240, 50), '8080ff');
    assert.deepEqual(rgbToHueSaturation('8080FF'), { hue: 240, saturation: 50 });
    assert.deepEqual(rgbToHueSaturation('ffffff'), { hue: 0, saturation: 0 });
    assert.equal(rgbToHueSaturation(''), undefined);
});
