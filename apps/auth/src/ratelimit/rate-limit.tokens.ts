/** DI tokens of auth's M1.8 rate limiting (wired by AppModule.forRoot). */

/** The shared rate-limit store, absent in bare boots (limiter off). */
export const RATE_LIMIT_STORE = Symbol('bkdash.auth.rate-limit.store');

/** The validated limits (see `loadRateLimitConfig`). */
export const RATE_LIMIT_CONFIG = Symbol('bkdash.auth.rate-limit.config');
