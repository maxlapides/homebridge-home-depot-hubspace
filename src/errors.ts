/** The server answered with a non-2xx status. */
export class HttpError extends Error {
    readonly status: number;

    constructor(status: number, detail?: string) {
        super(detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`);
        this.name = 'HttpError';
        this.status = status;
    }
}

/** No usable answer: DNS failure, refused or dropped connection, timeout, or a malformed response. */
export class ConnectionError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'ConnectionError';
    }
}

/** Hubspace rejected the username or password. */
export class AuthError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AuthError';
    }
}

/** Whether repeating the same request shortly afterwards could succeed. */
export function isTransient(error: unknown): boolean {
    if (error instanceof ConnectionError) return true;

    return error instanceof HttpError && (error.status === 408 || error.status === 429 || error.status >= 500);
}

export function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
