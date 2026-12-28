/** Conversions between HomeKit values and the hex strings used by Hubspace attributes. */

export function encodeBoolean(value: boolean): string {
    return value ? '01' : '00';
}

export function encodeByte(value: number): string {
    return Math.round(value).toString(16).padStart(2, '0');
}

/** 16-bit little-endian, the byte order Afero uses for multi-byte numbers. */
export function encodeUint16(value: number): string {
    return encodeByte(value & 0xff) + encodeByte(value >> 8);
}

export function decodeUint16(data: string): number | undefined {
    if (!/^[0-9a-f]{4}/i.test(data)) return undefined;

    return Number.parseInt(data.slice(2, 4) + data.slice(0, 2), 16);
}

export function kelvinToMired(kelvin: number): number {
    return Math.round(1_000_000 / kelvin);
}

/** @returns RRGGBB at full brightness, because brightness is a separate attribute */
export function hueSaturationToRgb(hue: number, saturation: number): string {
    const channel = (offset: number) => {
        const k = (offset + hue / 60) % 6;

        return encodeByte(255 * (1 - saturation / 100 * Math.max(0, Math.min(k, 4 - k, 1))));
    };

    return channel(5) + channel(3) + channel(1);
}

export function rgbToHueSaturation(rgb: string): { hue: number; saturation: number } | undefined {
    if (!/^[0-9a-f]{6}$/i.test(rgb)) return undefined;

    const [r, g, b] = [0, 2, 4].map(i => Number.parseInt(rgb.slice(i, i + 2), 16));
    const max = Math.max(r, g, b);
    const range = max - Math.min(r, g, b);

    if (range === 0) return { hue: 0, saturation: 0 };

    const sector = max === r ? (g - b) / range : max === g ? 2 + (b - r) / range : 4 + (r - g) / range;

    return { hue: Math.round((sector * 60 + 360) % 360), saturation: Math.round(range / max * 100) };
}
