/** Error body shape shared by all routes (docs/api-spec.md). */
export interface ErrorBody {
  readonly error: string;
  readonly message: string;
  readonly request_id: string;
}

/**
 * An error raised deliberately by our own code. Its public message is shown to the caller,
 * so it must never contain request values, secrets or internals.
 */
export class HttpError extends Error {
  readonly statusCode: number;
  readonly publicMessage: string | undefined;

  constructor(statusCode: number, publicMessage?: string) {
    super(publicMessage ?? `HTTP ${String(statusCode)}`);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.publicMessage = publicMessage;
  }
}

const KNOWN: Readonly<Record<number, { error: string; message: string }>> = {
  400: { error: 'invalid_parameter', message: 'Invalid request' },
  401: { error: 'unauthorized', message: 'Unauthorized' },
  403: { error: 'forbidden', message: 'Forbidden' },
  404: { error: 'not_found', message: 'Not found' },
  405: { error: 'method_not_allowed', message: 'Method not allowed' },
  413: { error: 'payload_too_large', message: 'Payload too large' },
  415: { error: 'unsupported_media_type', message: 'Unsupported media type' },
};

/**
 * Maps a status code to a safe error body. Only a message from our own HttpError is used;
 * framework error messages are never passed through, as they can quote request content.
 */
export function errorBody(
  statusCode: number,
  requestId: string,
  publicMessage?: string,
): ErrorBody {
  const known = KNOWN[statusCode] ?? fallbackFor(statusCode);
  return { error: known.error, message: publicMessage ?? known.message, request_id: requestId };
}

function fallbackFor(statusCode: number): { error: string; message: string } {
  return statusCode >= 400 && statusCode < 500
    ? { error: 'bad_request', message: 'Bad request' }
    : { error: 'internal_error', message: 'Internal server error' };
}

/** Normalises any thrown value to an HTTP status code. */
export function statusOf(error: unknown): number {
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const code = error.statusCode;
    if (typeof code === 'number' && code >= 400 && code <= 599) return code;
  }
  return 500;
}
