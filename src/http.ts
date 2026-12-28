import { ConnectionError, HttpError } from './errors.ts';

export interface HttpRequest {
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    /** Sent as a form when it is URLSearchParams, otherwise as JSON. */
    body?: URLSearchParams | object;
    /** Covers the whole exchange: DNS, connect, TLS, headers and body. */
    timeoutMs: number;
}

/**
 * Sends one request and parses the JSON response.
 *
 * The time limit is mandatory. A request that can wait forever is what used to leave the plugin
 * disconnected until Homebridge was restarted.
 */
export async function requestJson(url: string, request: HttpRequest): Promise<unknown> {
    const { method = 'GET', headers, body, timeoutMs } = request;
    const isForm = body instanceof URLSearchParams;
    let response: Response;
    let text: string;

    try {
        response = await fetch(url, {
            method,
            headers: {
                accept: 'application/json',
                'user-agent': 'homebridge-home-depot-hubspace',
                ...(body && !isForm ? { 'content-type': 'application/json' } : {}),
                ...headers
            },
            body: isForm ? body : body && JSON.stringify(body),
            // Never forward credentials to wherever a captive portal or proxy points us.
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs)
        });
        text = await response.text();
    } catch (error) {
        throw new ConnectionError(describeFetchFailure(error, url, timeoutMs), { cause: error });
    }

    if (!response.ok) throw new HttpError(response.status, extractDetail(text));
    if (!text) return undefined;

    try {
        return JSON.parse(text);
    } catch (error) {
        throw new ConnectionError(`${new URL(url).host} sent a response that is not JSON`, { cause: error });
    }
}

function describeFetchFailure(error: unknown, url: string, timeoutMs: number): string {
    const { host } = new URL(url);

    if (error instanceof Error && error.name === 'TimeoutError') return `${host} did not respond within ${timeoutMs / 1000}s`;

    const cause = error instanceof Error ? error.cause : undefined;
    const code = cause instanceof Error ? (cause as NodeJS.ErrnoException).code ?? cause.message : undefined;

    return `Could not reach ${host}${code ? ` (${code})` : ''}`;
}

/** Pulls the useful part out of an Afero or Keycloak error body. */
function extractDetail(text: string): string | undefined {
    try {
        const body = JSON.parse(text);
        const detail = body?.error_description ?? body?.error ?? body?.message;

        return typeof detail === 'string' ? detail.slice(0, 200) : undefined;
    } catch {
        return undefined;
    }
}
