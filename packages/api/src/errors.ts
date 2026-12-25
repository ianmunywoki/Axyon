/** Errors the API returns. Each has a stable code and a plain-language message safe to show. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const badRequest = (code: string, message: string, details?: Record<string, unknown>) => new ApiError(400, code, message, details);
export const unauthorised = (code = 'UNAUTHENTICATED', message = 'Please sign in') => new ApiError(401, code, message);
export const forbidden = (message = 'Your role does not allow this') => new ApiError(403, 'FORBIDDEN', message);
/** Also used when a company exists but the person is not a member, so existence is not revealed. */
export const notFound = (what = 'That record') => new ApiError(404, 'NOT_FOUND', `${what} was not found`);
export const conflict = (code: string, message: string) => new ApiError(409, code, message);
export const unprocessable = (code: string, message: string) => new ApiError(422, code, message);
/** The one answer when a password can't be checked now, for whatever reason and whatever email was typed. `cause` is for our log only. */
export const busy = (cause?: Error) => {
  const err = new ApiError(503, 'BUSY', 'Axyon is busy checking other sign-ins. Wait a few seconds and try again.');
  if (cause) err.cause = cause;
  return err;
};
export const tooMany = (message: string) => new ApiError(429, 'TOO_MANY_ATTEMPTS', message);
