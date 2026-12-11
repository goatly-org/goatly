/**
 * Where the URL of the request Astro renders is kept on `globalThis`: `middleware.ts` (server only)
 * stores an AsyncLocalStorage there, `location.ts` (also bundled for browsers, so it cannot import
 * the middleware) reads it.
 */
export const SERVER_LOCATION = Symbol.for("@goatly/astro/location")
