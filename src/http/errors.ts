/** Error body shape shared by all routes (docs/api-spec.md). */
export interface ErrorBody {
  readonly error: string;
  readonly message: string;
  readonly request_id: string;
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
 * Maps a status code to a fixed, safe error body.
 * Framework error messages are never passed through: they can quote request content.
 */
export function errorBody(statusCode: number, requestId: string): ErrorBody {
  const known = KNOWN[statusCode];
  if (known) return { ...known, request_id: requestId };
  if (statusCode >= 400 && statusCode < 500) {
    return { error: 'bad_request', message: 'Bad request', request_id: requestId };
  }
  return { error: 'internal_error', message: 'Internal server error', request_id: requestId };
}

/** Normalises any thrown value to an HTTP status code. */
export function statusOf(error: unknown): number {
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const code = error.statusCode;
    if (typeof code === 'number' && code >= 400 && code <= 599) return code;
  }
  return 500;
}
