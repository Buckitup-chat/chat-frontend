// Pauses between attempts of work that waits on the server: outbox writes and
// intents left for recovery.

export const RETRY_BASE_MS = 5_000;
export const RETRY_MAX_MS = 5 * 60_000;
// A missing connection is probed more often than a failing server is retried:
// the probe costs the server nothing, and it is how a reconnection nobody
// announced (no `online` event, as behind an always-on VPN) gets noticed.
export const RETRY_NETWORK_MAX_MS = 30_000;
