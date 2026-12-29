import type { PlatformConfig } from 'homebridge';
import type { DeviceType } from './devices.ts';
import { TIMING } from './settings.ts';

const DEFAULT_POLL_SECONDS = 60;
const MAX_POLL_SECONDS = 600;

export interface HubspaceConfig {
    username: string;
    password: string;
    pollIntervalMs: number;
    glassDoorType: DeviceType;
}

/** Validates the user's config. Returns undefined when credentials are missing. */
export function parseConfig(config: PlatformConfig): HubspaceConfig | undefined {
    const { username, password } = config;

    if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) return undefined;

    const requested = Number(config.pollInterval ?? DEFAULT_POLL_SECONDS);
    const seconds = Number.isFinite(requested) ? Math.min(MAX_POLL_SECONDS, requested) : DEFAULT_POLL_SECONDS;

    return {
        username: username.trim(),
        password,
        pollIntervalMs: Math.max(TIMING.minPollInterval, seconds * 1000),
        glassDoorType: config.privacyGlass === 'shade' ? 'window-covering' : 'switch'
    };
}
