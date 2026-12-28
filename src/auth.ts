import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import type { Logging } from 'homebridge';
import { AuthError, ConnectionError, describeError, HttpError } from './errors.ts';
import { requestJson } from './http.ts';
import { TIMING } from './settings.ts';

const CLIENT_ID = 'hubspace_android';
/** Renew this long before expiry so a token cannot expire in flight. */
const EXPIRY_MARGIN_MS = 30_000;

interface Session {
    accessToken?: string;
    accessExpiresAt: number;
    refreshToken: string;
    refreshExpiresAt: number;
}

export interface AuthOptions {
    username: string;
    password: string;
    baseUrl: string;
    /** Where the refresh token is kept so that restarts do not need a password login. */
    tokenFile: string;
    log: Logging;
}

/** Supplies access tokens, preferring the refresh token over a password login. */
export class HubspaceAuth {
    readonly #options: AuthOptions;
    readonly #tokenUrl: string;
    /** Ties the saved session to the credentials without storing them. */
    readonly #owner: string;
    #session?: Session;
    #loaded = false;
    #renewal?: Promise<string>;
    #nextLoginAt = 0;
    #rejections = 0;
    #lastLoginError?: Error;

    constructor(options: AuthOptions) {
        this.#options = options;
        this.#tokenUrl = `${options.baseUrl}/protocol/openid-connect/token`;
        this.#owner = createHash('sha256').update(options.username.toLowerCase()).digest('hex');
    }

    async getAccessToken(): Promise<string> {
        const session = this.#session;

        if (session?.accessToken && session.accessExpiresAt - EXPIRY_MARGIN_MS > Date.now()) return session.accessToken;

        // Callers share one renewal. It always settles because every request in it has a time limit.
        this.#renewal ??= this.#renew().finally(() => this.#renewal = undefined);

        return this.#renewal;
    }

    /** Call when the API rejects a token that still looks valid. */
    invalidateAccessToken(rejected: string): void {
        if (this.#session?.accessToken === rejected) this.#session.accessToken = undefined;
    }

    /** Call when even a freshly renewed token is rejected, so that the next attempt logs in again. */
    invalidateSession(): void {
        this.#session = undefined;
    }

    async #renew(): Promise<string> {
        await this.#load();

        if (this.#session && this.#session.refreshExpiresAt > Date.now()) {
            try {
                return await this.#request({ grant_type: 'refresh_token', refresh_token: this.#session.refreshToken });
            } catch (error) {
                // Keep the refresh token through outages. Only an explicit rejection makes it useless.
                if (!isRejection(error)) throw error;

                this.#options.log.debug('The saved Hubspace session was rejected:', describeError(error));
                this.#session = undefined;
            }
        }

        return this.#login();
    }

    async #login(): Promise<string> {
        // Report why the last login failed rather than that this one is being held back.
        if (Date.now() < this.#nextLoginAt) throw this.#lastLoginError ?? new Error('Hubspace ended the session right after a login');

        this.#options.log.debug('Logging in to Hubspace with the username and password');

        try {
            const token = await this.#request({
                grant_type: 'password',
                username: this.#options.username,
                password: this.#options.password
            });

            this.#rejections = 0;
            this.#lastLoginError = undefined;
            this.#nextLoginAt = Date.now() + TIMING.loginCooldownAfterSuccess;

            return token;
        } catch (error) {
            if (!isRejection(error)) {
                this.#nextLoginAt = Date.now() + TIMING.loginCooldownAfterOutage;
                throw this.#lastLoginError = error instanceof Error ? error : new Error(String(error));
            }

            const cooldown = Math.min(TIMING.maxLoginCooldown, TIMING.loginCooldownAfterRejection * 2 ** this.#rejections);

            this.#rejections++;
            this.#nextLoginAt = Date.now() + cooldown;

            throw this.#lastLoginError = new AuthError(`Hubspace rejected the username or password (${describeError(error)})`);
        }
    }

    async #request(grant: Record<string, string>): Promise<string> {
        const response = await requestJson(this.#tokenUrl, {
            method: 'POST',
            body: new URLSearchParams({ client_id: CLIENT_ID, ...grant }),
            timeoutMs: TIMING.authTimeout
        }) as Partial<Record<string, unknown>> | undefined;

        const accessToken = response?.access_token;
        const refreshToken = response?.refresh_token;

        if (typeof accessToken !== 'string' || typeof refreshToken !== 'string') {
            throw new ConnectionError('The Hubspace login service sent an incomplete response');
        }

        const now = Date.now();
        const refreshSeconds = Number(response?.refresh_expires_in ?? 0);

        this.#session = {
            accessToken,
            accessExpiresAt: now + Number(response?.expires_in ?? 60) * 1000,
            refreshToken,
            // Keycloak reports 0 for sessions that do not expire.
            refreshExpiresAt: refreshSeconds > 0 ? now + refreshSeconds * 1000 : Number.MAX_SAFE_INTEGER
        };
        await this.#save(this.#session);

        return accessToken;
    }

    async #load(): Promise<void> {
        if (this.#loaded) return;
        this.#loaded = true;

        try {
            const saved = JSON.parse(await readFile(this.#options.tokenFile, 'utf8'));

            if (saved?.owner !== this.#owner || typeof saved.refreshToken !== 'string') return;

            this.#session = {
                accessExpiresAt: 0,
                refreshToken: saved.refreshToken,
                refreshExpiresAt: Number(saved.refreshExpiresAt)
            };
        } catch {
            // Missing or damaged file: log in with the password instead.
        }
    }

    async #save({ refreshToken, refreshExpiresAt }: Session): Promise<void> {
        const { tokenFile, log } = this.#options;
        const temporary = `${tokenFile}.tmp`;

        try {
            // Rename is atomic, so a power cut cannot leave a half-written file.
            await writeFile(temporary, JSON.stringify({ owner: this.#owner, refreshToken, refreshExpiresAt }), { mode: 0o600 });
            await rename(temporary, tokenFile);
        } catch (error) {
            log.debug('Could not save the Hubspace session:', describeError(error));
        }
    }
}

function isRejection(error: unknown): boolean {
    return error instanceof HttpError && [400, 401].includes(error.status);
}
