import { setTimeout as delay } from 'node:timers/promises';
import type { HubspaceAuth } from './auth.ts';
import type { DeviceStatus, MetaDevice } from './devices.ts';
import { ConnectionError, HttpError, isTransient } from './errors.ts';
import { requestJson, type HttpRequest } from './http.ts';
import { TIMING, type Endpoints } from './settings.ts';

/** Typed access to the parts of the Hubspace (Afero) cloud API that the plugin uses. */
export class HubspaceClient {
    readonly #auth: HubspaceAuth;
    readonly #endpoints: Endpoints;
    #accountId?: string;

    constructor(auth: HubspaceAuth, endpoints: Endpoints) {
        this.#auth = auth;
        this.#endpoints = endpoints;
    }

    async getMetaDevices(): Promise<MetaDevice[]> {
        const response = await this.#read(`${this.#endpoints.semantics}/accounts/${await this.#getAccountId()}/metadevices`);

        if (!Array.isArray(response)) throw new ConnectionError('Hubspace sent an unexpected device list');

        return response;
    }

    async getDeviceStatus(deviceId: string): Promise<DeviceStatus> {
        const accountId = await this.#getAccountId();
        const url = `${this.#endpoints.api}/accounts/${accountId}/devices/${deviceId}?expansions=attributes,state`;
        const response = await this.#read(url) as DeviceStatus | undefined;

        if (!Array.isArray(response?.attributes)) throw new ConnectionError('Hubspace sent an unexpected device status');

        return response;
    }

    /**
     * Writes one attribute. Attribute writes set an absolute value, so repeating one is safe.
     * @param data Hex-encoded value
     * @param isCurrent Returns false once a newer write has replaced this one, which stops the retry
     */
    async writeAttribute(deviceId: string, attributeId: string, data: string, isCurrent: () => boolean): Promise<void> {
        await this.#request(`${this.#endpoints.api}/accounts/${await this.#getAccountId()}/devices/${deviceId}/actions`, {
            method: 'POST',
            body: { type: 'attribute_write', attrId: attributeId, data },
            timeoutMs: TIMING.writeTimeout
        }, isCurrent);
    }

    async #getAccountId(): Promise<string> {
        if (this.#accountId) return this.#accountId;

        const response = await this.#read(`${this.#endpoints.api}/users/me`) as
            { accountAccess?: { account?: { accountId?: string } }[] } | undefined;
        const accountId = response?.accountAccess?.[0]?.account?.accountId;

        if (!accountId) throw new ConnectionError('Hubspace did not return an account for this login');

        return this.#accountId = accountId;
    }

    #read(url: string): Promise<unknown> {
        return this.#request(url, { timeoutMs: TIMING.readTimeout });
    }

    async #request(url: string, request: HttpRequest, shouldRetry = () => true): Promise<unknown> {
        try {
            return await this.#authorizedRequest(url, request);
        } catch (error) {
            if (!isTransient(error) || !shouldRetry()) throw error;
        }

        await delay(TIMING.requestRetryDelay);

        return this.#authorizedRequest(url, request);
    }

    async #authorizedRequest(url: string, request: HttpRequest): Promise<unknown> {
        const send = (token: string) => requestJson(url, { ...request, headers: { authorization: `Bearer ${token}` } });
        const token = await this.#auth.getAccessToken();

        try {
            return await send(token);
        } catch (error) {
            if (!isUnauthorized(error)) throw error;
            this.#auth.invalidateAccessToken(token);
        }

        try {
            return await send(await this.#auth.getAccessToken());
        } catch (error) {
            if (isUnauthorized(error)) this.#auth.invalidateSession();
            throw error;
        }
    }
}

function isUnauthorized(error: unknown): boolean {
    return error instanceof HttpError && error.status === 401;
}
