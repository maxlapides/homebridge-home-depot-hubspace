/** A device as listed by the `metadevices` route. Only `id` can be relied on. */
export interface MetaDevice {
    id: string;
    deviceId?: string;
    typeId?: string;
    friendlyName?: string;
    children?: (string | { id: string })[];
    description?: {
        device?: { manufacturerName?: string; model?: string; deviceClass?: string };
        functions?: MetaDeviceFunction[];
    };
}

export interface MetaDeviceFunction {
    functionClass: string;
    functionInstance?: string | null;
    values?: {
        name?: string;
        range?: { min?: number; max?: number };
        deviceValues?: { key: string }[];
    }[];
}

/** Live status of a physical device. */
export interface DeviceStatus {
    deviceState?: { available?: boolean };
    attributes: { id: number | string; value?: string; data?: string }[];
}

/** The numbers are stored in Homebridge's accessory cache, so existing ones must not change. */
export const Capability = {
    Power: 1,
    FanSpeed: 2,
    Brightness: 3,
    ColorRgb: 4,
    ColorTemperature: 5,
    Battery: 6
} as const;
export type Capability = typeof Capability[keyof typeof Capability];

export type DeviceType = 'light' | 'fan' | 'power-outlet' | 'switch' | 'window-covering';

export interface DeviceFunction {
    characteristic: Capability;
    functionInstance?: string;
    /** ID of the attribute to read and write. */
    attributeId: string;
    /** Color temperatures the light accepts, in Kelvin. */
    kelvin?: { min: number; max: number; steps?: number[] };
}

/** One HomeKit accessory. A physical device with several outlets or zones becomes several of these. */
export interface Device {
    uuid: string;
    deviceId: string;
    name: string;
    type: DeviceType;
    manufacturer?: string;
    model: string[];
    functions: DeviceFunction[];
}

interface DeviceClass {
    type: DeviceType;
    /** Function classes in the order used to split a device into accessories. The order affects accessory IDs. */
    functions: Record<string, Capability>;
    /** Shown when Hubspace has no manufacturer or model for the device. */
    fallback?: { manufacturer: string; model: string };
}

const TRANSFORMER = 'landscape-transformer';
const GLASS_DOOR = 'glass-door';
/** What Hubspace lists as the manufacturer or model when nobody filled it in. */
const PLACEHOLDER = 'TBD';

const DEVICE_CLASSES: Partial<Record<string, DeviceClass>> = {
    'fan': { type: 'fan', functions: { 'power': Capability.Power, 'fan-speed': Capability.FanSpeed } },
    'light': {
        type: 'light',
        functions: {
            'power': Capability.Power,
            'brightness': Capability.Brightness,
            'color-rgb': Capability.ColorRgb,
            'color-temperature': Capability.ColorTemperature
        }
    },
    'power-outlet': { type: 'power-outlet', functions: { 'power': Capability.Power, 'toggle': Capability.Power } },
    'switch': { type: 'switch', functions: { 'power': Capability.Power } },
    // Feather River doors with switchable privacy glass.
    [GLASS_DOOR]: {
        type: 'switch',
        functions: { 'power': Capability.Power, 'battery-level': Capability.Battery },
        fallback: { manufacturer: 'Feather River Doors', model: 'Smart Glass Door' }
    },
    [TRANSFORMER]: { type: 'switch', functions: { 'toggle': Capability.Power } }
};

export interface DiscoveryResult {
    devices: Device[];
    /** Names of devices the plugin has no support for. */
    unsupported: string[];
    /** False when an entry could not be read, in which case absent devices may still exist. */
    complete: boolean;
}

/**
 * Turns the cloud's device list into HomeKit accessories.
 * @param glassDoorType What doors with privacy glass appear as
 */
export function mapDevices(
    metaDevices: MetaDevice[],
    generateUuid: (seed: string) => string,
    glassDoorType: DeviceType = 'switch'
): DiscoveryResult {
    const result: DiscoveryResult = { devices: [], unsupported: [], complete: true };
    const byId = new Map(metaDevices.map(device => [device.id, device]));
    // Zones are also listed separately, but they are controlled through their transformer.
    const zoneIds = new Set(metaDevices.filter(isTransformer).flatMap(childIds));

    for (const metaDevice of metaDevices) {
        if (metaDevice.typeId !== 'metadevice.device' || zoneIds.has(metaDevice.id)) continue;
        if (childIds(metaDevice).length > 0 && !isTransformer(metaDevice)) continue;

        const deviceClass = metaDevice.description?.device?.deviceClass;

        if (!deviceClass || !metaDevice.deviceId || !Array.isArray(metaDevice.description?.functions)) {
            result.complete = false;
            continue;
        }

        const known = DEVICE_CLASSES[deviceClass];
        const definition = known && deviceClass === GLASS_DOOR ? { ...known, type: glassDoorType } : known;

        if (!definition) {
            result.unsupported.push(`${metaDevice.friendlyName ?? metaDevice.id} (${deviceClass})`);
            continue;
        }

        const zoneNames = childIds(metaDevice).map(id => byId.get(id)?.friendlyName);

        result.devices.push(...splitDevice(metaDevice, metaDevice.deviceId, definition, zoneNames, generateUuid));
    }

    return result;
}

/** Whether data restored from the accessory cache is complete enough to control the device. */
export function isDevice(value: unknown): value is Device {
    const device = value as Partial<Device> | undefined;

    return typeof device?.uuid === 'string' && typeof device.deviceId === 'string' && typeof device.type === 'string'
        && Array.isArray(device.functions) && device.functions.length > 0;
}

function splitDevice(
    metaDevice: MetaDevice,
    deviceId: string,
    definition: DeviceClass,
    zoneNames: (string | undefined)[],
    generateUuid: (seed: string) => string
): Device[] {
    const devices: Device[] = [];
    const baseName = metaDevice.friendlyName || 'Hubspace device';
    const { manufacturerName, model } = metaDevice.description?.device ?? {};
    const { fallback } = definition;
    const isMissing = (text: string | undefined) => !text || text === PLACEHOLDER;
    const manufacturer = fallback && isMissing(manufacturerName) ? fallback.manufacturer : manufacturerName;
    const modelList = fallback && isMissing(model) ? fallback.model : model ?? '';
    let uuid = metaDevice.id;

    for (const fn of findFunctions(metaDevice.description?.functions ?? [], definition)) {
        const existing = devices.find(device => !device.functions.some(f => f.characteristic === fn.characteristic));

        if (existing) {
            existing.functions.push(fn);
            continue;
        }

        const zone = Number(/^zone-(\d+)$/i.exec(fn.functionInstance ?? '')?.[1]);
        const suffix = devices.length > 0 ? ` (${fn.functionInstance ?? devices.length})` : '';

        // Each further accessory hashes the ID once more. Changing this would orphan existing accessories.
        uuid = generateUuid(uuid);
        devices.push({
            uuid,
            deviceId,
            name: zoneNames[zone - 1] || baseName + suffix,
            type: definition.type,
            manufacturer,
            model: modelList.split(',').map(m => m.trim()).filter(Boolean),
            functions: [fn]
        });
    }

    return devices;
}

function findFunctions(functions: MetaDeviceFunction[], definition: DeviceClass): DeviceFunction[] {
    return Object.entries(definition.functions).flatMap(([functionClass, characteristic]) =>
        functions.filter(fn => fn.functionClass === functionClass).flatMap(fn => {
            const attributeId = fn.values?.[0]?.deviceValues?.[0]?.key;

            if (attributeId === undefined) return [];

            return [{
                characteristic,
                ...(fn.functionInstance ? { functionInstance: fn.functionInstance } : {}),
                attributeId: String(attributeId),
                ...(characteristic === Capability.ColorTemperature ? { kelvin: kelvinRange(fn) } : {})
            }];
        })
    );
}

function kelvinRange(fn: MetaDeviceFunction): DeviceFunction['kelvin'] {
    const { min, max } = fn.values?.[0]?.range ?? {};

    if (min && max) return { min, max };

    const steps = (fn.values ?? []).map(value => Number.parseInt(value.name ?? '')).filter(kelvin => kelvin >= 1000);

    return steps.length > 0 ? { min: Math.min(...steps), max: Math.max(...steps), steps } : { min: 2200, max: 6500 };
}

function isTransformer(device: MetaDevice): boolean {
    return device.description?.device?.deviceClass === TRANSFORMER;
}

function childIds(device: MetaDevice): string[] {
    return (device.children ?? []).map(child => typeof child === 'string' ? child : child.id);
}
