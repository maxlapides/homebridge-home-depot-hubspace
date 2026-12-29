import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { MetaDevice } from '../src/devices.ts';

export type Route = 'token' | 'account' | 'devices' | 'status' | 'write';
/** `hang` accepts the request and never answers. `drop` closes the connection. `portal` answers with a web page. */
export type Fault = 'hang' | 'drop' | 'portal' | number;

export const DOOR: MetaDevice = {
    id: 'door-metadevice',
    deviceId: 'd00r',
    typeId: 'metadevice.device',
    friendlyName: 'Front door',
    children: [],
    description: {
        device: { manufacturerName: 'Feather River', model: 'TBD', deviceClass: 'glass-door' },
        functions: [
            { functionClass: 'battery-level', functionInstance: null, values: [{ deviceValues: [{ key: '65079' }] }] },
            { functionClass: 'power', functionInstance: null, values: [{ name: 'on', deviceValues: [{ key: '2' }] }] }
        ]
    }
};

/** A local stand-in for the Hubspace cloud whose routes can be broken one by one. */
export class FakeCloud {
    readonly faults = new Map<Route, Fault>();
    /** Faults that affect only the next request. */
    readonly faultsOnce = new Map<Route, Fault>();
    readonly requests: { route: Route; body: string }[] = [];
    metaDevices: unknown = [DOOR];
    attributes: Record<string, string> = { 2: '0', 65079: '80' };
    available = true;
    password = 'secret';
    accessTokenSeconds = 3600;
    /** Tokens issued before this number are rejected. */
    minimumToken = 0;
    #issued = 0;
    readonly #server = createServer((request, response) => void this.#handle(request, response));

    async start(): Promise<string> {
        await new Promise<void>(resolve => this.#server.listen(0, '127.0.0.1', resolve));

        return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    }

    stop(): void {
        this.#server.closeAllConnections();
        this.#server.close();
    }

    breakEverything(fault: Fault): void {
        for (const route of ['token', 'account', 'devices', 'status', 'write'] as const) this.faults.set(route, fault);
    }

    count(route: Route, bodyPart = ''): number {
        return this.requests.filter(request => request.route === route && request.body.includes(bodyPart)).length;
    }

    /** Makes every token issued so far invalid. */
    rejectCurrentTokens(): void {
        this.minimumToken = this.#issued + 1;
    }

    async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        let body = '';

        for await (const chunk of request) body += String(chunk);

        const path = request.url ?? '';
        const route: Route = path.endsWith('/token') ? 'token'
            : path.endsWith('/users/me') ? 'account'
                : path.endsWith('/metadevices') ? 'devices'
                    : path.endsWith('/actions') ? 'write' : 'status';
        const fault = this.faultsOnce.get(route) ?? this.faults.get(route);

        this.faultsOnce.delete(route);
        this.requests.push({ route, body });

        if (fault === 'hang') return;
        if (fault === 'drop') return void request.socket.destroy();
        if (fault === 'portal') return void response.end('<html>Sign in to Wi-Fi</html>');
        if (fault !== undefined) return this.#json(response, fault, { error_description: 'simulated failure' });

        if (route === 'token') return this.#token(response, new URLSearchParams(body));

        const token = Number(/^Bearer access-(\d+)$/.exec(request.headers.authorization ?? '')?.[1]);

        if (!(token >= this.minimumToken)) return this.#json(response, 401, {});
        if (route === 'account') return this.#json(response, 200, { accountAccess: [{ account: { accountId: 'account' } }] });
        if (route === 'devices') return this.#json(response, 200, this.metaDevices);

        if (route === 'write') {
            const { attrId, data } = JSON.parse(body) as { attrId: string; data: string };

            this.attributes[attrId] = String(Number.parseInt(data, 16));

            return this.#json(response, 200, {});
        }

        this.#json(response, 200, {
            deviceState: { available: this.available },
            attributes: Object.entries(this.attributes).map(([id, value]) => ({ id: Number(id), value, data: '' }))
        });
    }

    #token(response: ServerResponse, form: URLSearchParams): void {
        const accepted = form.get('grant_type') === 'password'
            ? form.get('password') === this.password
            : form.get('refresh_token')?.startsWith('refresh-');

        if (!accepted) return this.#json(response, 401, { error: 'invalid_grant', error_description: 'Invalid user credentials' });

        this.#issued++;
        this.#json(response, 200, {
            access_token: `access-${this.#issued}`,
            refresh_token: `refresh-${this.#issued}`,
            expires_in: this.accessTokenSeconds,
            refresh_expires_in: 1800
        });
    }

    #json(response: ServerResponse, status: number, body: unknown): void {
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    }
}
