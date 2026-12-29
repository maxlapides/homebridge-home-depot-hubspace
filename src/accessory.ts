import type { API, Characteristic, CharacteristicValue, Logging, PlatformAccessory, Service, WithUUID } from 'homebridge';
import type { AttributeValue, DeviceStore } from './device-store.ts';
import { withTimeLimit } from './device-store.ts';
import { Capability, type Device, type DeviceFunction } from './devices.ts';
import {
    decodeUint16, encodeBoolean, encodeByte, encodeUint16, hueSaturationToRgb, kelvinToMired, rgbToHueSaturation
} from './encoding.ts';
import { describeError } from './errors.ts';
import { TIMING } from './settings.ts';

type CharacteristicType = WithUUID<new () => Characteristic>;

/** Below this percentage the Hubspace app warns about the battery too. */
const LOW_BATTERY = 20;

interface Binding {
    service: Service;
    characteristic: CharacteristicType;
    fn: DeviceFunction;
    /** Returns undefined when the attribute has no usable value. */
    decode: (attribute: AttributeValue) => CharacteristicValue | undefined;
    /** Missing when HomeKit can only read the characteristic. */
    write?: (value: CharacteristicValue) => Promise<void>;
}

export interface AccessoryContext {
    api: API;
    log: Logging;
    store: DeviceStore;
}

/** Connects one HomeKit accessory to the attributes of its Hubspace device. */
export class HubspaceAccessory {
    readonly #context: AccessoryContext;
    readonly #device: Device;
    readonly #service: Service;
    readonly #bindings: Binding[] = [];
    readonly #unsubscribe: () => void;
    /** Waits for the first level, because a battery that cannot be read could make the whole accessory unresponsive. */
    #addBattery?: () => void;
    #color: { hue?: number; saturation?: number } = {};
    #colorWrite?: Promise<void>;

    constructor(context: AccessoryContext, accessory: PlatformAccessory, device: Device) {
        const { hap } = context.api;
        const serviceTypes = {
            'light': hap.Service.Lightbulb,
            'fan': hap.Service.Fanv2,
            'power-outlet': hap.Service.Outlet,
            'switch': hap.Service.Switch,
            'window-covering': hap.Service.WindowCovering
        };
        const serviceType = serviceTypes[device.type];

        this.#context = context;
        this.#device = device;
        this.#service = accessory.getService(serviceType) ?? accessory.addService(serviceType);

        // The settings can change what a device appears as. HomeKit would show both services otherwise.
        for (const other of Object.values(serviceTypes)) {
            const leftover = other === serviceType ? undefined : accessory.getService(other);

            if (leftover) accessory.removeService(leftover);
        }

        accessory.getService(hap.Service.AccessoryInformation)
            ?.setCharacteristic(hap.Characteristic.Manufacturer, informationText(device.manufacturer))
            .setCharacteristic(hap.Characteristic.Model, informationText(device.model?.[0]))
            .setCharacteristic(hap.Characteristic.SerialNumber, informationText(device.deviceId));

        this.#bindCapabilities(accessory);
        this.#unsubscribe = context.store.subscribe(device.deviceId, reachable => this.#publish(reachable));
    }

    /** Stops updates, so that another instance can take over the same accessory. */
    dispose(): void {
        this.#unsubscribe();
    }

    #bindCapabilities(accessory: PlatformAccessory): void {
        const { Characteristic } = this.#context.api.hap;

        for (const fn of this.#device.functions) {
            switch (fn.characteristic) {
                case Capability.Power:
                    if (this.#device.type === 'window-covering') this.#bindPosition(fn);
                    else this.#bindPower(fn);
                    break;
                case Capability.FanSpeed:
                    this.#service.getCharacteristic(Characteristic.RotationSpeed).setProps({ minValue: 0, maxValue: 100, minStep: 25 });
                    this.#bindPercentage(Characteristic.RotationSpeed, fn);
                    break;
                case Capability.Brightness:
                    this.#bindPercentage(Characteristic.Brightness, fn);
                    break;
                case Capability.ColorRgb:
                    this.#bindColor('hue', Characteristic.Hue, fn);
                    this.#bindColor('saturation', Characteristic.Saturation, fn);
                    break;
                case Capability.ColorTemperature:
                    this.#bindColorTemperature(fn);
                    break;
                case Capability.Battery:
                    this.#addBattery = () => {
                        const attribute = this.#context.store.get(this.#device.deviceId, fn.attributeId);

                        if (!attribute || decodePercentage(attribute) === undefined) return;

                        this.#addBattery = undefined;
                        this.#bindBattery(accessory, fn);
                    };
                    break;
            }
        }
    }

    #bindPower(fn: DeviceFunction): void {
        const { Characteristic } = this.#context.api.hap;
        const isFan = this.#device.type === 'fan';

        this.#bind({
            characteristic: isFan ? Characteristic.Active : Characteristic.On,
            fn,
            decode: ({ value }) => value === '' ? undefined : isFan ? Number(value === '1') : value === '1',
            write: value => this.#write(fn, { value: value ? '1' : '0', data: encodeBoolean(Boolean(value)) })
        });
    }

    /** Shows privacy glass as a shade: clear glass, which is powered, is open and frosted glass is closed. */
    #bindPosition(fn: DeviceFunction): void {
        const { CurrentPosition, PositionState, TargetPosition } = this.#context.api.hap.Characteristic;
        const decode = ({ value }: AttributeValue) => value === '' ? undefined : value === '1' ? 100 : 0;

        // The glass has no positions in between.
        this.#service.getCharacteristic(TargetPosition).setProps({ minStep: 100 });
        this.#service.updateCharacteristic(PositionState, PositionState.STOPPED);

        this.#bind({ characteristic: CurrentPosition, fn, decode });
        this.#bind({
            characteristic: TargetPosition,
            fn,
            decode,
            write: position => {
                const clear = Number(position) >= 50;

                return this.#write(fn, { value: clear ? '1' : '0', data: encodeBoolean(clear) });
            }
        });
    }

    #bindBattery(accessory: PlatformAccessory, fn: DeviceFunction): void {
        const { Characteristic, Service } = this.#context.api.hap;
        const service = accessory.getService(Service.Battery) ?? accessory.addService(Service.Battery);

        this.#service.setPrimaryService();
        this.#bind({ service, characteristic: Characteristic.BatteryLevel, fn, decode: decodePercentage });
        this.#bind({
            service,
            characteristic: Characteristic.StatusLowBattery,
            fn,
            decode: attribute => {
                const level = decodePercentage(attribute);

                return level === undefined ? undefined : Number(level < LOW_BATTERY);
            }
        });
    }

    #bindPercentage(characteristic: CharacteristicType, fn: DeviceFunction): void {
        this.#bind({
            characteristic,
            fn,
            decode: decodePercentage,
            write: value => this.#write(fn, { value: String(Number(value)), data: encodeByte(Number(value)) })
        });
    }

    #bindColor(part: 'hue' | 'saturation', characteristic: CharacteristicType, fn: DeviceFunction): void {
        this.#bind({
            characteristic,
            fn,
            decode: ({ value }) => rgbToHueSaturation(value)?.[part],
            write: value => {
                this.#color[part] = Number(value);

                return this.#colorWrite ??= this.#writeGatheredColor(fn);
            }
        });
    }

    async #writeGatheredColor(fn: DeviceFunction): Promise<void> {
        await new Promise(resolve => setTimeout(resolve, TIMING.colorGather));

        const current = rgbToHueSaturation(this.#context.store.get(this.#device.deviceId, fn.attributeId)?.value ?? '');
        const { hue, saturation } = { hue: 0, saturation: 100, ...current, ...this.#color };
        const rgb = hueSaturationToRgb(hue, saturation);

        this.#color = {};
        this.#colorWrite = undefined;
        await this.#write(fn, { value: rgb, data: rgb });
    }

    #bindColorTemperature(fn: DeviceFunction): void {
        const { ColorTemperature } = this.#context.api.hap.Characteristic;
        const { min, max, steps } = fn.kelvin ?? { min: 2200, max: 6500 };
        // HomeKit counts in mireds, where the warmest light has the highest number, and allows 140 to 500.
        const minValue = Math.max(140, kelvinToMired(max));
        const maxValue = Math.min(500, kelvinToMired(min));
        const clamp = (mired: number) => Math.min(maxValue, Math.max(minValue, mired));

        const characteristic = this.#service.getCharacteristic(ColorTemperature);

        // The default of 140 can be outside the range of the light, which HomeKit would warn about.
        characteristic.value = clamp(Number(characteristic.value));
        characteristic.setProps({ minValue, maxValue });

        this.#bind({
            characteristic: ColorTemperature,
            fn,
            decode: ({ data, value }) => {
                const kelvin = decodeUint16(data) || Number.parseInt(value);

                return kelvin > 0 ? clamp(kelvinToMired(kelvin)) : undefined;
            },
            write: mired => {
                const wanted = Math.min(max, Math.max(min, Math.round(1_000_000 / Number(mired))));
                const kelvin = steps
                    ? steps.reduce((best, step) => Math.abs(step - wanted) < Math.abs(best - wanted) ? step : best)
                    : wanted;

                return this.#write(fn, { value: String(kelvin), data: encodeUint16(kelvin) });
            }
        });
    }

    /** Binds to the main service of the accessory unless another one is given. */
    #bind(options: Omit<Binding, 'service'> & { service?: Service }): void {
        const binding: Binding = { service: this.#service, ...options };
        const { write } = binding;
        const characteristic = binding.service.getCharacteristic(binding.characteristic).onGet(() => this.#read(binding));

        this.#bindings.push(binding);
        if (write) characteristic.onSet(value => write(value));
    }

    async #read(binding: Binding): Promise<CharacteristicValue> {
        const { store } = this.#context;
        const { deviceId } = this.#device;

        if (!store.isFresh(deviceId)) {
            const refresh = store.refresh(deviceId);

            if (store.isReachable(deviceId)) {
                // Answer with the known state now. A change is pushed to HomeKit when the refresh finishes.
                refresh.catch(() => undefined);
            } else {
                await withTimeLimit(refresh, TIMING.homeKitRead).catch(error => {
                    this.#context.log.debug(`[${this.#device.name}] Could not read the state:`, describeError(error));
                });
            }
        }

        const value = store.isReachable(deviceId) ? this.#decode(binding) : undefined;

        if (value === undefined) throw this.#notResponding();

        return value;
    }

    async #write(fn: DeviceFunction, next: AttributeValue): Promise<void> {
        try {
            await this.#context.store.write(this.#device.deviceId, fn.attributeId, next);
        } catch (error) {
            this.#context.log.warn(`[${this.#device.name}] Hubspace did not carry out the command:`, describeError(error));
            throw this.#notResponding();
        }
    }

    #publish(reachable: boolean): void {
        this.#addBattery?.();

        for (const binding of this.#bindings) {
            const value = reachable ? this.#decode(binding) : undefined;

            binding.service.getCharacteristic(binding.characteristic).updateValue(value ?? this.#notResponding());
        }
    }

    #decode({ fn, decode }: Binding): CharacteristicValue | undefined {
        const attribute = this.#context.store.get(this.#device.deviceId, fn.attributeId);

        return attribute && decode(attribute);
    }

    /** Makes the Home app show "No Response" instead of a state that may be wrong. */
    #notResponding(): Error {
        const { HapStatusError, HAPStatus } = this.#context.api.hap;

        return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
}

function decodePercentage({ value }: AttributeValue): number | undefined {
    const number = Number.parseInt(value);

    return number >= 0 ? Math.min(100, number) : undefined;
}

/** HomeKit rejects accessories whose information fields are shorter than 2 or longer than 64 characters. */
function informationText(value: string | undefined): string {
    return value && value.length > 1 ? value.slice(0, 64) : 'N/A';
}
