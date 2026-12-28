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

interface Binding {
    characteristic: CharacteristicType;
    fn: DeviceFunction;
    /** Returns undefined when the attribute has no usable value. */
    decode: (attribute: AttributeValue) => CharacteristicValue | undefined;
    write: (value: CharacteristicValue) => Promise<void>;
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
    #color: { hue?: number; saturation?: number } = {};
    #colorWrite?: Promise<void>;

    constructor(context: AccessoryContext, accessory: PlatformAccessory, device: Device) {
        const { hap } = context.api;
        const serviceType = {
            'light': hap.Service.Lightbulb,
            'fan': hap.Service.Fanv2,
            'power-outlet': hap.Service.Outlet,
            'switch': hap.Service.Switch
        }[device.type];

        this.#context = context;
        this.#device = device;
        this.#service = accessory.getService(serviceType) ?? accessory.addService(serviceType);

        accessory.getService(hap.Service.AccessoryInformation)
            ?.setCharacteristic(hap.Characteristic.Manufacturer, informationText(device.manufacturer))
            .setCharacteristic(hap.Characteristic.Model, informationText(device.model?.[0]))
            .setCharacteristic(hap.Characteristic.SerialNumber, informationText(device.deviceId));

        this.#bindCapabilities();
        this.#unsubscribe = context.store.subscribe(device.deviceId, reachable => this.#publish(reachable));
    }

    /** Stops updates, so that another instance can take over the same accessory. */
    dispose(): void {
        this.#unsubscribe();
    }

    #bindCapabilities(): void {
        const { Characteristic } = this.#context.api.hap;

        for (const fn of this.#device.functions) {
            switch (fn.characteristic) {
                case Capability.Power:
                    this.#bindPower(fn);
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

    #bindPercentage(characteristic: CharacteristicType, fn: DeviceFunction): void {
        this.#bind({
            characteristic,
            fn,
            decode: ({ value }) => {
                const number = Number.parseInt(value);

                return number >= 0 ? Math.min(100, number) : undefined;
            },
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

    #bind(binding: Binding): void {
        this.#bindings.push(binding);
        this.#service.getCharacteristic(binding.characteristic)
            .onGet(() => this.#read(binding))
            .onSet(value => binding.write(value));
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
        for (const binding of this.#bindings) {
            const value = reachable ? this.#decode(binding) : undefined;

            this.#service.getCharacteristic(binding.characteristic).updateValue(value ?? this.#notResponding());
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

/** HomeKit rejects accessories whose information fields are shorter than 2 or longer than 64 characters. */
function informationText(value: string | undefined): string {
    return value && value.length > 1 ? value.slice(0, 64) : 'N/A';
}
