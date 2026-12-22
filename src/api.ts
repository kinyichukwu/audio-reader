/**
 * src/api.ts — shared API origin helper.
 *
 * Defaults to same-origin ('') so:
 *   • In dev (`vite`), `/api/*` proxies transparently to the local Node TTS server.
 *   • In single-port production (`server/index.js` serving `dist/`), `/api/*`
 *     and the frontend share the exact same host & port — so phones on the
 *     same Wi-Fi or over Tailscale/tunnels work with zero hardcoded `localhost`.
 *   • On static hosts without a backend (e.g. Vercel), `/api/health` returns
 *     either 404 or SPA HTML (`text/html`), which `isJsonResponse` rejects so
 *     the app falls back cleanly to in-browser Kokoro + IndexedDB.
 *
 * Override with `VITE_KOKORO_SERVER` if you intentionally split frontend and
 * backend across origins.
 */

export const API_BASE: string = (
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_KOKORO_SERVER || ''
).replace(/\/+$/, '');

/** Build a full or relative API URL from an `/api/...` path. */
export function apiUrl(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${API_BASE}${normalized}`;
}

/**
 * Guard against SPA fallback rewrites (like Vercel's `/(.*) -> /index.html`)
 * that return HTTP 200 with `text/html` for unknown `/api/*` routes.
 */
export function isJsonResponse(res: Response): boolean {
  if (!res.ok) return false;
  const ct = res.headers.get('content-type') || '';
  return ct.toLowerCase().includes('application/json');
}
