/** Platform name used in the Homebridge config.json. */
export const PLATFORM_NAME = 'Hubspace';

/** Must match the package name in package.json. */
export const PLUGIN_NAME = 'homebridge-home-depot-hubspace';

/** Base URLs of the cloud services. Tests point these at a local server. */
export interface Endpoints {
    auth: string;
    api: string;
    /** Serves the `metadevices` routes, which the plain API host does not. */
    semantics: string;
}

export const ENDPOINTS: Endpoints = {
    auth: 'https://accounts.hubspaceconnect.com/auth/realms/thd',
    api: 'https://api2.afero.net/v1',
    semantics: 'https://semantics2.afero.net/v1'
};

/** All time limits and intervals, in milliseconds. Tests shorten them. */
export const TIMING = {
    authTimeout: 15_000,
    readTimeout: 10_000,
    /** HomeKit gives up on a write after about 9 seconds, so two attempts have to fit in roughly that. */
    writeTimeout: 4_000,
    requestRetryDelay: 300,

    // Each password login makes Hubspace send a "new login" email, and repeated failures can lock an account.
    loginCooldownAfterSuccess: 5 * 60_000,
    loginCooldownAfterOutage: 15_000,
    loginCooldownAfterRejection: 5 * 60_000,
    maxLoginCooldown: 60 * 60_000,

    minPollInterval: 15_000,
    /** How often to look for added, changed and removed devices. */
    discoveryInterval: 60 * 60_000,
    /** Wait after the first failed sync. Doubles with each further failure, up to the maximum. */
    firstRetry: 5_000,
    maxRetry: 60_000,
    /** How often to repeat the warning while an outage lasts. */
    outageReminder: 60 * 60_000,

    /** Ignore cloud values for this long after a write, because the cloud briefly reports the old one. */
    writeSettle: 5_000,
    /** HomeKit reads within this time of the last update do not trigger another request. */
    fresh: 5_000,
    /** How long a HomeKit read may wait for the cloud when there is no recent state. */
    homeKitRead: 2_500,
    /** HomeKit sends hue and saturation separately. This is how long to wait for both. */
    colorGather: 50
};
