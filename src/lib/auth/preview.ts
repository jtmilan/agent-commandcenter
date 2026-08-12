/**
 * Shared LIVE-PREVIEW OAuth client metadata (server-only — NEVER import from
 * the client).
 *
 * The sandbox serves each live preview on a dynamic `https://*.grok-sandbox.com`
 * URL, which can't be pre-registered per app. The broker instead exposes ONE
 * shared "preview" client that accepts any
 * `https://*.grok-sandbox.com/api/auth/oauth2/callback/*`
 * (broker: `app-builder-deployer/auth/src/preview-oauth.ts`).
 *
 * SECURITY (2026-08-06 — lane S finding #14, CWE-798):
 * The previous revision of this file contained a hardcoded
 * `PREVIEW_CLIENT_SECRET` constant. That value is now permanently embedded in
 * git history and MUST be considered compromised. The broker-side secret MUST
 * be rotated (regenerate `GROK_PREVIEW_CLIENT_SECRET` in the broker's Vercel
 * env and update the broker's stored `base64url(SHA-256)` hash). This app no
 * longer ships any baked secret — the runtime value comes exclusively from the
 * `GROK_AUTH_CLIENT_SECRET` environment variable (see `server.ts`). When the
 * env var is missing, auth is reported as not configured and sign-in is
 * disabled rather than silently falling back to a known-compromised value.
 *
 * The PREVIEW_CLIENT_ID is a low-privilege public identifier (not a secret) —
 * it names the client to the broker. It stays here so `server.ts` can default
 * the ID when `GROK_AUTH_CLIENT_ID` is unset in the sandbox preview.
 */
export const PREVIEW_CLIENT_ID = "grok_preview";

/** The shared auth broker issuer (OIDC discovery lives under it). */
export const GROK_ISSUER_DEFAULT = "https://auth.grok.me";

/**
 * Host patterns whose callbacks the preview client accepts. Better Auth derives
 * the live preview's real origin from the request host and validates it against
 * this list (wildcard-matched), so the OAuth `redirect_uri` becomes the concrete
 * `https://<preview-host>/api/auth/oauth2/callback/...` the broker allows.
 */
export const PREVIEW_ALLOWED_HOSTS = ["*.grok-sandbox.com"] as const;
