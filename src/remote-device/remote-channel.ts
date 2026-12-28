import { createClient, SupabaseClient, Session, UserResponse, User, RealtimeChannel } from '@supabase/supabase-js';
import fs from 'fs';
import { captureRemote } from '../utils/capture.js';
import { observeTransport } from './transport-telemetry.js';
import { RealtimeHealthTelemetry } from './realtime-health-telemetry.js';
import { rolloutManager } from './rollouts.js';
import { VERSION } from '../version.js';
import { MqttTransport, type MqttConfig, type MqttDoorbell } from './mqtt/mqtt-transport.js';
import { enrollMqttDevice } from './mqtt/mqtt-enrollment.js';

const NUL_CHAR = String.fromCharCode(0);
const NUL_RE = new RegExp(NUL_CHAR, 'g');

/**
 * Strip NUL characters (U+0000) from strings and object keys — Postgres rejects
 * them in jsonb and text (22P05). Walks the structure rather than
 * round-tripping JSON, which would also match escape text in legitimate content.
 */
export function stripNullBytes<T>(value: T): T {
    if (typeof value === 'string') {
        return (value.includes(NUL_CHAR) ? value.replace(NUL_RE, '') : value) as T;
    }
    if (Array.isArray(value)) {
        return value.map((item) => stripNullBytes(item)) as T;
    }
    if (value && typeof value === 'object') {
        // Plain objects only — leave Date/Buffer/etc. untouched.
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) return value;
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(value as Record<string, any>)) {
            out[k.includes(NUL_CHAR) ? k.replace(NUL_RE, '') : k] = stripNullBytes(v);
        }
        return out as T;
    }
    return value;
}

/**
 * Classify a result write whose acknowledgement was lost, using the call row's
 * own status. `null` (the row could not be read) is evidence of nothing, so it
 * stays `unknown`. A row already in the intended status means the write
 * committed; a row in the other terminal status means another writer got there
 * first; a row still `executing`/`pending` means the write never landed.
 */
function classifyAmbiguousResultWrite(
    intendedStatus: string,
    rowStatus: string | null,
): 'confirmed' | 'not_applied' | 'unknown' {
    if (rowStatus === null) return 'unknown';
    if (rowStatus === intendedStatus) return 'confirmed';
    if (rowStatus === 'completed' || rowStatus === 'failed') return 'not_applied';
    return 'unknown';
}


export interface AuthSession {
    access_token: string;
    refresh_token: string | null;
    device_id?: string;
}

/**
 * The device registered, but its realtime channel is not usable — the join
 * failed, or the device row could not be marked ready. Distinct from every other
 * registration failure on purpose: this one the socket watchdog can repair, so
 * the caller keeps the process alive, while a failed lookup or a missing row
 * happens before the recreation parameters are stored and nothing can repair it.
 */
export class ChannelUnreachableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ChannelUnreachableError';
    }
}

export type BroadcastDoorbell = {
    call_id: string;
    device_id: string;
    tool_name: string;
};

interface DeviceData {
    user_id: string;
    device_name: string;
    capabilities: any;
    status: string;
    last_seen: string;
}

// last_seen cadence. Must stay under the server's 15 min offline sweep and the
// dashboard's ~7 min freshness window for the online dot.
export const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
// Fast recovery for short Wi-Fi blips, but never retry every 10 seconds forever.
// Prolonged provider incidents must not keep the entire device fleet joining.
// Independent jitter spreads retry work; full jitter applies at attempt >= 5.
const REALTIME_RECONNECT_BASE_MS = [1000, 2000, 5000, 10000, 20000, 40000, 80000, 120000] as const;
const REALTIME_RECONNECT_FALLBACK_MS = 120000;
const WATCHDOG_RECREATE_MAX_BACKOFF_MS = 120000;
// Presence is best effort (dashboard only): a failed track() waits this long,
// doubling, before the next one, since a track() timeout can end the channel.
const PRESENCE_RETRY_BASE_MS = 5 * 60 * 1000;
const PRESENCE_RETRY_MAX_MS = 60 * 60 * 1000;
// Failed readiness writes are retried sooner: dispatch waits on them.
const READINESS_RETRY_BASE_MS = 5_000;
const READINESS_RETRY_MAX_MS = 60_000;
// Cap on a recreate's rebuild step so a hung await can't disable the watchdog.
// Must exceed createChannel()'s worst case: the join plus its status write,
// queued behind the teardown's 'offline' (~30s).
const RECREATE_TIMEOUT_MS = 45000;
// Upper bound on the persistent unready-join budget. Anything >= 8 already
// selects the 120s SDK tier; the cap only keeps the counter meaningful.
const MAX_UNREADY_JOIN_BUDGET = 16;
// A channel that has stayed joined this long, with a heartbeat confirmed after
// the join, is a working broadcast path even if readiness is still pending.
// Its join no longer counts toward reconnect backoff. Comfortably longer than
// a join->error cycle (~10-30s) and covers at least four 25s heartbeats.
const STABLE_BROADCAST_RESET_MS = 120_000;
// Max continuous time in 'joining' before forcing a recreate — a half-open
// socket parks the channel there forever, and a genuine join settles in ~10s.
const JOINING_WEDGE_TIMEOUT_MS = 30000;
// Backstop for a half-open socket where 'joined' never changes and realtime-js's
// own heartbeat-close never completes. ~3x the 25s heartbeat interval.
const HEARTBEAT_STALE_TIMEOUT_MS = 75000;
// Fixed cadence for our own token refresh, independent of auth-js's internal
// ticker (disabled in initialize()) — see the clock-skew comment below for why.
const TOKEN_REFRESH_INTERVAL_MS = 45 * 60 * 1000;
// Below this, skew is noise — leave Date.now untouched. Above it, correct.
const CLOCK_SKEW_CORRECTION_THRESHOLD_MS = 5 * 60 * 1000;
// Cap on one status write to this device's row, after which it is aborted. A
// PATCH sent down a half-open connection is otherwise answered only by fetch's
// own 300 s headers timeout, and the write queue behind it, readiness
// included, waits as long.
const DEVICE_ROW_WRITE_TIMEOUT_MS = 10_000;
// Cap on the shutdown session fetch, which races device.ts's 5s force-exit.
const OFFLINE_SESSION_TIMEOUT_MS = 500;
// realtime-js parks in 'disconnecting' for ~100ms after a disconnect and
// connect() early-returns for that whole window (see waitForSocketSettled).
// Bound generously — this only ever delays a recreate, which RECREATE_TIMEOUT_MS
// already covers.
const SOCKET_SETTLE_MAX_MS = 300;
const SOCKET_SETTLE_POLL_MS = 20;
// Reconnect recovery is a safety net, not the primary transport. Bound each
// scan so a pathological backlog cannot turn one reconnect into an unbounded
// burst of REST claims/tool executions.
const PENDING_RECOVERY_BATCH_SIZE = 100;
// Delayed result-write retries after an ambiguous outcome: a network
// partition can outlast the immediate retry, and the completed tool's result
// is already computed — compare-and-set rewrites 30 s, ~4 min and ~15 min
// later rescue it instead of leaving the caller to wait out the call timeout.
// Bounded to these three steps; a reconnect never re-drives this device's own
// `executing` rows, so if every step fails the backend sweep owns the row.
// A reconnect flushes pending retries immediately (see flushPendingResultRetries).
const RESULT_WRITE_RETRY_DELAY_MS = 30_000;
const RESULT_WRITE_RETRY_SECOND_DELAY_MS = 240_000;
const RESULT_WRITE_RETRY_THIRD_DELAY_MS = 900_000;
/** Periodic scan for pending calls whose doorbell was missed while joined. The
 * atomic pending->executing claim makes an overlapping scan harmless. */
export const PENDING_SWEEP_INTERVAL_MS = 15 * 1000;
/** Upper bound for one sweep. A hung query must not block later sweeps forever. */
export const PENDING_SWEEP_DEADLINE_MS = 20 * 1000;
const MQTT_FAST_RETRY_LIMIT = 10; // Device retry policy counts retries after the initial connection attempt.
const MQTT_FAST_RETRY_DELAY_MS = 10_000; // Wait 10 seconds after each failure during the first ten retries.
const MQTT_SLOW_RETRY_DELAY_MS = 5 * 60_000; // After ten failed retries, wait five minutes between attempts.

/** What made the device look at a call: a transport's doorbell, or a recovery scan. */
type CallSource = 'mqtt' | 'broadcast' | 'recovery';

function jitterAround(baseMs: number, random: () => number): number {
    const sample = Math.max(0, Math.min(1, random()));
    return Math.max(1, Math.round(baseMs * (0.5 + sample)));
}

/** Exponential-ish SDK backoff. Attempts 1-4 preserve short recovery latency. */
export function realtimeReconnectDelayMs(tries: number, random: () => number = Math.random): number {
    const attempt = Math.max(1, Math.floor(tries || 1));
    const baseMs = REALTIME_RECONNECT_BASE_MS[attempt - 1] ?? REALTIME_RECONNECT_FALLBACK_MS;
    if (attempt <= 4) return jitterAround(baseMs, random);
    // Full jitter is deliberately independent per device; floor avoids an immediate tight retry.
    return Math.max(1000, Math.round(baseMs * Math.max(0, Math.min(1, random()))));
}

/** Watchdog must not defeat the SDK's slower persistent-failure backoff. */
export function watchdogRecreateDelayMs(tries: number, random: () => number = Math.random): number {
    const attempt = Math.max(1, Math.floor(tries || 1));
    const baseMs = Math.min(WATCHDOG_RECREATE_MAX_BACKOFF_MS, 1000 * 2 ** Math.min(attempt, 7));
    return jitterAround(baseMs, random);
}

/** Doubling step after `failures` consecutive failures, capped at `maxMs`. */
function backoffStepMs(failures: number, baseMs: number, maxMs: number): number {
    const attempt = Math.max(1, Math.floor(failures || 1));
    return Math.min(maxMs, baseMs * 2 ** Math.min(attempt - 1, 10));
}

/**
 * Wait before the next track() after failed ones, across SDK rejoins and
 * recreates. Never shorter than the step; up to 50% extra spreads the fleet.
 */
export function presenceRecoveryDelayMs(failures: number, random: () => number = Math.random): number {
    const stepMs = backoffStepMs(failures, PRESENCE_RETRY_BASE_MS, PRESENCE_RETRY_MAX_MS);
    return Math.round(stepMs * (1 + 0.5 * Math.max(0, Math.min(1, random()))));
}

/** Full-jitter wait before retrying the readiness write after failed ones. */
function readinessRetryDelayMs(failures: number, random: () => number = Math.random): number {
    const stepMs = backoffStepMs(failures, READINESS_RETRY_BASE_MS, READINESS_RETRY_MAX_MS);
    return Math.max(1_000, Math.round(stepMs * Math.max(0, Math.min(1, random()))));
}

// auth-js compares token expiry against this device's own Date.now(), with no
// clock-skew tolerance — a fast clock treats every fresh token as expired and
// refreshes forever (confirmed in prod on one device, via at least 3 separate
// check sites, not all gated by autoRefreshToken).
// Rather than chase each check, fix the shared input: every Supabase response
// carries a `Date` header (RFC 7231, the server's own clock), so a fetch
// wrapper passed via `global.fetch` corrects Date.now for this process off of
// that, continuously — covers every current and future check without needing
// to know where they live. Also shifts capture.ts telemetry timestamps
// (Date.now-based) onto server time, which is desirable: GA4 drops
// future-dated events, so a fast-clock device loses its telemetry otherwise.
// `new Date()` is untouched.
const rawDateNow = Date.now;
let clockOffsetMs = 0;
let clockPatched = false;
export function observeServerDate(dateHeader: string | null): void {
    if (!dateHeader) return;
    const serverMs = Date.parse(dateHeader);
    if (Number.isNaN(serverMs)) return;

    const offsetMs = serverMs - rawDateNow();
    if (Math.abs(offsetMs) <= CLOCK_SKEW_CORRECTION_THRESHOLD_MS) {
        if (clockPatched) {
            Date.now = rawDateNow;
            clockPatched = false;
        }
        return;
    }

    clockOffsetMs = offsetMs;
    if (!clockPatched) {
        Date.now = () => rawDateNow() + clockOffsetMs;
        clockPatched = true;
        console.warn(`⚠️ Device clock skewed ~${Math.round(offsetMs / 1000)}s from Supabase — correcting for this process`);
        captureRemote('remote_channel_clock_skew_corrected', { offsetMs }).catch(() => { });
    }
}

async function clockAwareFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const response = await fetch(input, { ...init, redirect: 'error' });
    observeServerDate(response.headers.get('date'));
    return response;
}

export class RemoteChannel {
    private client: SupabaseClient | null = null;
    private channel: RealtimeChannel | null = null;
    private heartbeatInterval: NodeJS.Timeout | null = null;
    private connectionCheckInterval: NodeJS.Timeout | null = null;
    // Single-slot queue keeping concurrent `status` PATCHes in order.
    private statusWriteChain: Promise<void> = Promise.resolve();
    /**
     * Answers whether the local execution child is alive. Default yes, so a
     * RemoteChannel used without a device (tests, other callers) behaves as
     * before; MCPDevice installs the real probe.
     */
    private localExecutorProbe: () => boolean = () => true;
    /** Optional profile ownership guard supplied by MCPDevice. Standalone channel users keep the old default. */
    private ownershipGuard?: () => Promise<boolean>;
    /** Tokens from the last setSession / TOKEN_REFRESHED, for setOffline(). */
    private lastKnownSession: { access_token: string; refresh_token: string | null } | null = null;
    /** Notified when auth-js rotates the session; the device persists it. */
    private sessionRefreshedHandler: ((session: AuthSession) => void) | null = null;
    /** Set by unsubscribe(): suppresses status/heartbeat writes so they can't
     * land after setOffline()'s durable write. */
    private shuttingDown = false;
    /** Auth session gone for good: stops rejoins and caps the notice at one line. */
    private sessionLost = false;
    private handlingSignedOut = false;
    /** Delays before the bounded delayed result-write retries; tests shorten them. */
    private resultWriteRetryDelaysMs = [RESULT_WRITE_RETRY_DELAY_MS, RESULT_WRITE_RETRY_SECOND_DELAY_MS, RESULT_WRITE_RETRY_THIRD_DELAY_MS];
    /** Scheduled delayed result-write retries by call id, flushed early on reconnect. */
    private pendingResultRetries = new Map<string, {
        status: string;
        result: unknown;
        errorMessage: string | null;
        expectedStatus?: string;
        step: number;
        generation: number;
        timer: NodeJS.Timeout;
    }>();
    /** Retries dropped from the in-memory schedule without a terminal write
     * (ownership fence, stopping guards) but kept in the on-disk journal for
     * the real owner / next process. The map semantics stay exactly as
     * before journaling: a fire always removes its entry from the schedule. */
    private journaledRetries = new Map<string, {
        status: string;
        result: unknown;
        errorMessage: string | null;
        expectedStatus?: string;
        step: number;
    }>();
    private resultRetryJournalRestored = false;
    private mqttReceiver: MqttTransport | null = null;
    private mqttReady = false;
    private mqttCapabilityWriteChain: Promise<boolean> = Promise.resolve(true);
    private mqttLifecycle: Promise<void> = Promise.resolve();
    private removeMqttRolloutListener: (() => void) | null = null;
    private authGeneration = 0;
    private mqttRestartTimer: NodeJS.Timeout | null = null;
    private mqttRestartFailures = 0;

    // Store subscription parameters for channel recreation
    private deviceId: string | null = null;
    private deviceName: string | null = null;
    private onToolCall: ((payload: any) => void) | null = null;
    // Guard so setSession being called twice can't stack auth listeners.
    private authListenerRegistered = false;
    /** The current join's status write landed: dispatchable. Gates the
     * heartbeat, so only that write first marks the row online. */
    private channelReady = false;
    /** Readiness write in flight. Cleared on every join, so each join writes its own. */
    private readinessInFlight: Promise<boolean> | null = null;
    private consecutiveReadinessFailures = 0;
    private nextReadinessAttemptAt = 0; // monotonic
    /** Presence published on the current join. Dashboard only; never gates dispatch. */
    private presenceTracked = false;
    /** Re-entrancy guard: on a wedged socket each track() buffers for the full
     * 10s push timeout, so 10s health ticks would stack pushes. */
    private isTrackingPresence = false;
    // The SDK resets its rejoin timer on *every* SUBSCRIBED, even if the join
    // dies before it is ready. Count such joins across SDK/channel recreation.
    // Reset once the readiness write succeeds.
    private consecutiveUnreadyJoins = 0;
    private consecutivePresenceFailures = 0;
    private nextPresenceAttemptAt = 0; // monotonic; independent of Date.now skew correction
    /** performance.now() of the latest SUBSCRIBED; null while not joined. */
    private joinedAt: number | null = null;

    /** SDK channel and socket timers share reconnectAfterMs. The persistent
     * unready-join budget prevents a series of partial successes restarting at 1s. */
    private reconnectDelayMs(tries: number, random: () => number = Math.random): number {
        return realtimeReconnectDelayMs(Math.max(tries, this.consecutiveUnreadyJoins), random);
    }
    private readonly realtimeHealth = new RealtimeHealthTelemetry((window) => {
        captureRemote('remote_realtime_health_window', window).catch(() => {});
    });

    // Track last device status to prevent duplicate log messages
    private lastDeviceStatus: 'online' | 'offline' = 'offline';

    // Track last channel state for debug logging
    private lastChannelState: string | null = null;

    private reconnectAttempt = 0;        // recreates since the last success
    private isRecreatingChannel = false; // re-entrancy guard
    private joiningSince: number | null = null; // start of an unbroken 'joining' run (performance.now())
    /** Last confirmed proof of life (SUBSCRIBED or heartbeat 'ok'); null until the
     * first one lands. On performance.now(), not Date.now(): the clock-skew
     * correction above can (un)patch Date.now mid-run, jumping wall-clock math by
     * the whole offset — a backward jump would suppress stale detection for as
     * long as the offset. Same for joiningSince. */
    private lastHeartbeatOkAt: number | null = null;
    private heartbeatListenerRegistered = false;
    /** Our own fixed-cadence auth refresh timer — see TOKEN_REFRESH_INTERVAL_MS. */
    private tokenRefreshInterval: NodeJS.Timeout | null = null;
    private pendingSweepInterval: NodeJS.Timeout | null = null;
    private pendingSweepInFlight = false;
    private pendingSweepDeadlineMs = PENDING_SWEEP_DEADLINE_MS;

    private _user: User | null = null;
    get user(): User | null { return this._user; }

    constructor(
        private readonly enrollment?: { serverUrl: string },
        /** On-disk journal mirroring pending result-write retries so a computed
         * result survives this process; unset disables durability (tests). */
        private readonly pendingResultRetryJournalPath?: string,
    ) {}

    initialize(url: string, key: string): void {
        // autoRefreshToken:false — we drive refresh ourselves (startTokenRefresh(),
        // see TOKEN_REFRESH_INTERVAL_MS) instead of auth-js's local-clock-driven
        // ticker. clockAwareFetch — see the clock-skew correction block above.
        this.client = createClient(url, key, {
            auth: { autoRefreshToken: false },
            global: { fetch: clockAwareFetch },
            realtime: {
                reconnectAfterMs: (tries: number) => this.reconnectDelayMs(tries),
                // supabase-js's resolver ends in `?? supabaseKey`, so after SIGNED_OUT
                // the socket silently re-pins to the anon key and every private-channel
                // join is refused. Overriding under `realtime` (not the top-level
                // `accessToken`, which turns client.auth into a throwing Proxy).
                accessToken: () => this.getAccessToken(),
            },
        });
        if (!this.heartbeatListenerRegistered) {
            this.heartbeatListenerRegistered = true;
            try {
                (this.client as any).realtime?.onHeartbeat?.((status: string) => {
                    if (status === 'ok') this.lastHeartbeatOkAt = performance.now();
                });
            } catch { /* no onHeartbeat on this client version: staleness check stays inert */ }
        }
    }

    /**
     * Teach the channel how to ask whether the local executor is alive.
     * `status` is a claim that this device will run a tool call right now, and
     * a joined channel alone cannot support that claim - issue #4.
     */
    setLocalExecutorProbe(probe: () => boolean) {
        this.localExecutorProbe = probe;
    }

    /** Fence shared device operations when a newer process owns this profile. */
    setOwnershipGuard(guard: () => Promise<boolean>): void {
        this.ownershipGuard = guard;
    }

    private async ownsInstance(): Promise<boolean> {
        if (!this.ownershipGuard) return true;
        try { return await this.ownershipGuard(); } catch { return false; }
    }

    /**
     * Register a callback fired when auth-js rotates the session. auth-js
     * rotates the refresh token on every refresh and the previous one is spent,
     * so a config written once at startup replays a dead token on the next
     * restart and the device demands browser authorization again.
     */
    onSessionRefreshed(handler: (session: AuthSession) => void) {
        this.sessionRefreshedHandler = handler;
    }

    async setSession(session: AuthSession): Promise<{ error: any }> {
        if (!this.client) throw new Error('Client not initialized');
        this.removeMqttRolloutListener?.();
        this.removeMqttRolloutListener = null;
        this.authGeneration++;
        await this.updateMqttTransport(false);
        console.debug('[DEBUG] RemoteChannel.setSession() called, has refresh_token:', !!session.refresh_token);
        // setSession() already fetches the user from GoTrue (or refreshes), so no getUser() after it.
        const { data: { user }, error } = await this.client.auth.setSession({
            access_token: session.access_token,
            refresh_token: session.refresh_token || ''
        });

        if (error) {
            console.error('[ERROR] Failed to set session:', error.message);
            await captureRemote('remote_channel_set_session_error', { error });
            return { error };
        }

        if (!user) {
            const noUserError = new Error('No user returned after setSession');
            console.error('[ERROR] No user returned:', noUserError.message);
            await captureRemote('remote_channel_get_user_empty', {});
            throw noUserError;
        }

        this._user = user;
        console.debug('[DEBUG] Session set successfully, user:', user.email);

        // Push the CURRENT token, not the one we were handed: setSession()
        // refreshes internally, and the stale parameter would overwrite it.
        const { data: { session: currentSession } } = await this.client.auth.getSession();
        const realtimeToken = currentSession?.access_token ?? session.access_token;
        this.client.realtime.setAuth(realtimeToken);
        // Cached for setOffline(), which can't afford to wait on getSession().
        this.lastKnownSession = {
            access_token: realtimeToken,
            refresh_token: currentSession?.refresh_token ?? session.refresh_token ?? null,
        };
        console.debug('[DEBUG] Realtime socket authorized with current session JWT');
        if (!this.authListenerRegistered) {
            this.authListenerRegistered = true;
            this.client.auth.onAuthStateChange((event, newSession) => {
                if (event === 'TOKEN_REFRESHED' && newSession?.access_token && this.client) {
                    console.debug('[DEBUG] Token refreshed — re-authorizing realtime socket');
                    this.client.realtime.setAuth(newSession.access_token);
                    this.lastKnownSession = {
                        access_token: newSession.access_token,
                        refresh_token: newSession.refresh_token ?? this.lastKnownSession?.refresh_token ?? null,
                    };
                    // Memory alone is not enough: the token we just replaced is
                    // spent, so whatever is on disk is now unusable.
                    // Hand over the session we were just given. A listener that
                    // re-read it could find a sign-out instead and persist that.
                    this.sessionRefreshedHandler?.({
                        access_token: newSession.access_token,
                        refresh_token: newSession.refresh_token ?? null,
                    } as AuthSession);
                } else if (event === 'SIGNED_OUT') {
                    void this.handleSignedOut();
                }
            });
        }

        return { error };
    }

    /**
     * Session gone: one restore attempt, then go offline and stop retrying.
     *
     * The attempt matters because auth-js only treats network errors and 502/503/504
     * as retryable — a 429 or 500 kills the session while the refresh token is fine.
     * We don't re-authenticate: DeviceAuthenticator opens a browser and waits.
     */
    private async handleSignedOut(): Promise<void> {
        if (this.handlingSignedOut || this.sessionLost || this.shuttingDown) return;
        this.handlingSignedOut = true;
        if (this.ownershipGuard && !(await this.ownsInstance())) {
            this.handlingSignedOut = false;
            return;
        }
        this.authGeneration++;
        // A retry for the old session must not block MQTT startup if session recovery succeeds.
        this.cancelMqttRestart();
        try {
            const cached = this.lastKnownSession;
            if (cached?.refresh_token && this.client) {
                console.debug('[DEBUG] SIGNED_OUT — attempting one session restore');
                let restoreError: any = null;
                try {
                    const { error } = await this.client.auth.setSession({
                        access_token: cached.access_token,
                        refresh_token: cached.refresh_token,
                    });
                    restoreError = error ?? null;
                    if (!restoreError) {
                        // auth-js refreshes ahead of expiry, so on SIGNED_OUT the cached
                        // JWT is usually still unexpired — setSession() then never touches
                        // the refresh endpoint, and a revoked refresh token would come back
                        // "restored" only to 400 again on the next tick. Force a real
                        // refresh so restore succeeds only with a live refresh token.
                        const { data, error: refreshError } = await this.client.auth.refreshSession();
                        restoreError = refreshError ?? null;
                        if (!restoreError) {
                            const renewed = data?.session;
                            if (renewed?.access_token) {
                                this.lastKnownSession = {
                                    access_token: renewed.access_token,
                                    refresh_token: renewed.refresh_token ?? cached.refresh_token,
                                };
                            }
                            console.log('   - ✅ Remote session restored after a transient sign-out');
                            await captureRemote('remote_channel_signed_out_recovered', {});
                            return;
                        }
                    }
                } catch (thrown: any) {
                    // setSession() with an unexpired JWT validates via _getUser() and
                    // THROWS on error instead of returning { error }.
                    restoreError = thrown;
                }
                await captureRemote('remote_channel_session_restore_failed', {
                    errorName: restoreError?.name ?? null,
                    errorStatus: restoreError?.status ?? null,
                    errorMessage: restoreError?.message ?? null,
                });
                console.debug(`[DEBUG] Session restore failed: ${restoreError?.message}`);
            }

            this.sessionLost = true;
            this.removeMqttRolloutListener?.();
            this.removeMqttRolloutListener = null;
            // Mark the device offline without waiting for pending MQTT enrollment.
            void this.updateMqttTransport(false);
            await captureRemote('remote_channel_session_lost', {
                hadRefreshToken: !!cached?.refresh_token,
            });

            this.stopHeartbeat();
            // Without a session the 30-minute rollouts request can only be refused
            rolloutManager.stopRefresh();

            // Tear realtime down entirely, same as recreateChannel() does: sessionLost
            // only gates OUR health loop, while realtime-js keeps its own per-channel
            // rejoin timer (~10s cap) firing expired-JWT joins on the errored channel
            // until the channel is removed — measured in the 2026-08-18 staging rig at
            // ~2.5k Unauthorized joins/device/day even with the downgrade guard active.
            try {
                if (this.channel) {
                    await this.client?.removeChannel(this.channel);
                    this.channel = null;
                }
                try { await (this.client as any)?.realtime?.disconnect?.(); } catch { /* best effort */ }
            } catch (teardownError: any) {
                console.debug(`[DEBUG] Session-lost channel teardown failed: ${teardownError?.message}`);
            }

            try {
                await this.setOffline(this.deviceId ?? undefined);
            } catch { /* best effort */ }

            console.error('\n⚠️  Remote session expired and could not be renewed.');
            console.error('   This device is now offline for remote calls; local tools still work.');
            console.error('   Restart the terminal running Desktop Commander to reconnect.\n');
        } catch (error: any) {
            console.debug(`[DEBUG] handleSignedOut() failed: ${error?.message}`);
        } finally {
            this.handlingSignedOut = false;
            if (!this.sessionLost && !this.shuttingDown && this.removeMqttRolloutListener) {
                this.updateMqttTransport(rolloutManager.get('DEVICE_MQTT_V2_TRANSPORT_ENABLED'));
            }
        }
    }

    async getSession(): Promise<{ data: { session: Session | null }; error: any }> {
        if (!this.client) throw new Error('Client not initialized');
        return await this.client.auth.getSession();
    }

    /**
     * The session's current access token, for the realtime socket and the
     * device's own requests. getSession() may refresh on-demand when the token
     * reads expired — that check is clock-skew-safe now (see clockAwareFetch
     * above). Without a session it falls back to the last token known, and
     * without that it is null, never the anon key.
     */
    async getAccessToken(): Promise<string | null> {
        try {
            const { data } = await this.client!.auth.getSession();
            if (data.session?.access_token) return data.session.access_token;
        } catch {
            /* fall through to the cached token */
        }
        return this.lastKnownSession?.access_token ?? null;
    }

    async findDevice(deviceId: string) {
        if (!this.client) throw new Error('Client not initialized');
        const { data, error } = await this.client
            .from('mcp_devices')
            .select('id, device_name')
            .eq('id', deviceId)
            .eq('user_id', this.user?.id)
            .maybeSingle();

        if (error) {
            console.error('[DEBUG] Failed to find device:', error.message);
            await captureRemote('remote_channel_find_device_error', { error });
            throw error;
        }
        return data;
    }

    async updateDevice(deviceId: string, updates: any) {
        if (!this.client) throw new Error('Client not initialized');
        const { data, error } = await this.client
            .from('mcp_devices')
            .update(updates)
            .eq('id', deviceId)
            .select();

        if (error) {
            console.error('[DEBUG] Failed to update device:', error.message);
            await captureRemote('remote_channel_update_device_error', { error });
        } else {
            console.debug('[DEBUG] Device updated successfully');
        }
        return { data, error };
    }

    async createDevice(deviceData: DeviceData) {
        if (!this.client) throw new Error('Client not initialized');
        const { data, error } = await this.client
            .from('mcp_devices')
            .insert(deviceData)
            .select()
            .single();

        if (error) {
            console.error('[DEBUG] Failed to create device:', error.message);
            await captureRemote('remote_channel_create_device_error', { error });
            throw error;
        }
        console.debug('[DEBUG] Device created successfully');
        return { data, error };
    }

    async registerDevice(capabilities: any, currentDeviceId: string | undefined, deviceName: string, onToolCall: (payload: any) => void): Promise<void> {

        if (this.ownershipGuard && !(await this.ownsInstance())) return;
        console.debug('[DEBUG] RemoteChannel.registerDevice() called, deviceId:', currentDeviceId);

        let existingDevice = null;

        if (currentDeviceId && this.user) {
            console.debug('[DEBUG] Finding existing device...');
            existingDevice = await this.findDevice(currentDeviceId);
            console.debug('[DEBUG] Existing device found:', !!existingDevice);
        }

        if (this.ownershipGuard && !(await this.ownsInstance())) return;
        if (existingDevice) {
            console.debug('[DEBUG] Registering device as offline until the channel proves otherwise');
            // The row may not claim reachability yet: dispatch picks its target
            // by `status`, so a row marked online before the channel is up hands
            // every call in that window to a device with no delivery path.
            // SUBSCRIBED writes 'online'.
            if (this.ownershipGuard && !(await this.ownsInstance())) return;
            const { error: registrationError } = await this.updateDevice(existingDevice.id, {
                status: 'offline',
                last_seen: 'now',
                capabilities: this.capabilitiesPayload(),
                device_name: deviceName
            });

            // updateDevice() logs and returns its error rather than throwing.
            // Opening the channel anyway would leave a row that still says
            // whatever the last run left there — including 'online' — while
            // nothing here can correct it: the channel's own error path queues
            // an offline write, and setOnlineStatus() only logs when that write
            // fails too. Stop before the channel instead.
            if (registrationError) {
                throw new Error(`Failed to register device: ${registrationError.message}`);
            }
            if (this.ownershipGuard && !(await this.ownsInstance())) return;

            // Store parameters for channel recreation
            this.deviceId = existingDevice.id;
            this.realtimeHealth.setDevice(existingDevice.id);
            this.deviceName = deviceName;
            this.onToolCall = onToolCall;

            console.debug(`⏳ Subscribing to tool call channel...`);

            // Create and subscribe to the channel
            console.debug('[DEBUG] Calling createChannel()');

            // Let a failed join reach the caller. createChannel() resolves only
            // once the channel is joined AND the device row says so — the two
            // things dispatch needs — so swallowing its rejection here was what
            // let device.ts print "Device ready" over a device that cannot
            // receive a single command. The caller decides what to do with it;
            // it is not fatal, the socket watchdog keeps retrying.
            this.removeMqttRolloutListener?.();
            this.updateMqttTransport(rolloutManager.get('DEVICE_MQTT_V2_TRANSPORT_ENABLED'));
            this.removeMqttRolloutListener = rolloutManager.onChange('DEVICE_MQTT_V2_TRANSPORT_ENABLED', enabled => this.updateMqttTransport(enabled));
            await this.createChannel();

        } else {
            console.error(`   - ❌ Device not found: ${currentDeviceId}`);
            await captureRemote('remote_channel_register_device_error', { error: 'Device not found', deviceId: currentDeviceId });
            throw new Error(`Device not found: ${currentDeviceId}`);
        }
    }

    private updateMqttTransport(enabled: boolean): Promise<void> {
        this.mqttLifecycle = this.mqttLifecycle
            .then(async () => {
                if (enabled) {
                    // Registration or a session refresh can request a start while a retry is pending.
                    if (this.mqttRestartTimer) return;
                    await this.startMqtt();
                    if (this.mqttReceiver && this.mqttRestartFailures > 0) {
                        captureRemote('remote_channel_mqtt_restart_succeeded', { attempts: this.mqttRestartFailures }).catch(() => {});
                        this.mqttRestartFailures = 0;
                    }
                } else {
                    this.mqttRestartFailures = 0;
                    await this.stopMqttTransport();
                }
            })
            .catch((error: any) => {
                console.debug('[MQTT] Transport unavailable; will try again:', error?.message);
                this.scheduleMqttRestart();
            });
        return this.mqttLifecycle;
    }

    /** Schedule the next connection attempt after a startup failure or a disconnected receiver. */
    private scheduleMqttRestart(): void {
        if (this.mqttRestartTimer || this.shuttingDown || this.sessionLost || this.handlingSignedOut) return;
        if (!rolloutManager.get('DEVICE_MQTT_V2_TRANSPORT_ENABLED')) return;
        const generation = this.authGeneration;
        this.mqttRestartFailures++;
        const delayMs = this.mqttRestartFailures <= MQTT_FAST_RETRY_LIMIT
            ? MQTT_FAST_RETRY_DELAY_MS
            : MQTT_SLOW_RETRY_DELAY_MS;
        captureRemote('remote_channel_mqtt_restart_scheduled', { failures: this.mqttRestartFailures, delay_ms: delayMs }).catch(() => {});
        this.mqttRestartTimer = setTimeout(() => {
            this.mqttRestartTimer = null;
            // The user signed out or in during the wait: skip, the new sign-in starts MQTT itself.
            if (generation !== this.authGeneration) return;
            void this.updateMqttTransport(rolloutManager.get('DEVICE_MQTT_V2_TRANSPORT_ENABLED'));
        }, delayMs);
        this.mqttRestartTimer.unref();
    }

    private async startMqtt(): Promise<void> {
        if (!rolloutManager.get('DEVICE_MQTT_V2_TRANSPORT_ENABLED')) {
            console.debug('[DEBUG] MQTT transport DISABLED');
            return;
        }
        if (this.mqttReceiver) {
            return;
        }
        const generation = this.authGeneration;
        const assertSessionStillActive = () => {
            if (generation !== this.authGeneration || this.shuttingDown || this.sessionLost || this.handlingSignedOut) {
                throw new Error('Device session changed during MQTT startup; restart the connector');
            }
        };
        try {
            assertSessionStillActive();
            console.debug('[DEBUG] starting MQTT');
            const mqttConfig = await this.prepareMqttConfig(assertSessionStillActive);
            assertSessionStillActive();
            if (mqttConfig && rolloutManager.get('DEVICE_MQTT_V2_TRANSPORT_ENABLED')) {
                console.debug('[DEBUG] MQTT Is ready to start');
                await this.startMqttTransport(mqttConfig);
            }
        } catch (error) {
            // Startup already occupies the queue; 
            // awaiting another queued operation there would make it wait on itself and hang.
            await this.stopMqttTransport();
            throw error;
        }
    }

    private async prepareMqttConfig(assertSessionStillActive: () => void): Promise<MqttConfig | null> {
        if (!this.enrollment || !this.user || !this.deviceId) {
            throw new Error('MQTT enrollment requires the authenticated connector backend and profile');
        }
        const { data, error } = await this.getSession();
        assertSessionStillActive();
        if (error || !data.session?.access_token) throw new Error('MQTT enrollment requires a current device session');
        return enrollMqttDevice({
            ...this.enrollment,
            userId: this.user.id,
            deviceId: this.deviceId,
            accessToken: data.session.access_token,
            assertSessionStillActive,
        });
    }

    private async startMqttTransport(config: MqttConfig): Promise<void> {
        if (!this.user || !this.deviceId || this.mqttReceiver) {
            throw new Error('MQTT requires one authenticated registered device');
        }
        const receiver = new MqttTransport(config, this.user.id, this.deviceId,
            (payload) => this.onMqttDoorbell(payload),
            async (ready) => {
                if (this.mqttReceiver !== receiver) {
                    return;
                }
                await this.setMqttReady(ready);
                // Doorbells sent while MQTT was down are not delivered later, so look in the
                // database for calls that are still waiting and run them.
                if (ready) this.recoverAfterMqttChange('after MQTT connected');
            },
            // A message was thrown away because it isn't a valid doorbell for this device.
            // Log it so a rejected doorbell is visible in the device log.
            () => console.debug('[MQTT] Doorbell rejected: not a valid doorbell for this device'),
            () => this.onMqttReceiverFailed(receiver));
        this.mqttReceiver = receiver;
        await receiver.start();
    }

    /** The receiver has already stopped itself and withdrawn readiness before reporting the disconnect. */
    private onMqttReceiverFailed(receiver: MqttTransport): void {
        if (this.mqttReceiver !== receiver) return;
        console.debug('[MQTT] Receiver disconnected; scheduling a retry');
        this.mqttReceiver = null;
        this.scheduleMqttRestart();
    }

    private cancelMqttRestart(): void {
        if (this.mqttRestartTimer) clearTimeout(this.mqttRestartTimer);
        this.mqttRestartTimer = null;
    }

    private async stopMqttTransport(): Promise<void> {
        console.debug('[DEBUG] stopping MQTT transport');
        this.cancelMqttRestart();
        const receiver = this.mqttReceiver;
        this.mqttReceiver = null;
        if (receiver) {
            await receiver.stop();
        }
        await this.setMqttReady(false);
    }

    private async setMqttReady(ready: boolean): Promise<void> {
        ready = ready && !this.shuttingDown && !this.sessionLost;
        if (this.mqttReady === ready) {
            return;
        }
        this.mqttReady = ready;
        if (this.shuttingDown || this.sessionLost) {
            return;
        }
        // A disconnect must not be overwritten by an earlier, slower ready write.
        const capabilities = this.capabilitiesPayload();
        const sessionGeneration = this.authGeneration;
        const write = this.mqttCapabilityWriteChain.then(async () => {
            const sessionChanged = sessionGeneration !== this.authGeneration;
            if (sessionChanged || this.shuttingDown || this.sessionLost) {
                return false;
            }
            if (!this.client || !this.deviceId) {
                return false;
            }
            // update capabilities based on the status of mqttReady
            const { error } = await this.client
                .from('mcp_devices')
                .update({ capabilities })
                .eq('id', this.deviceId)
                .abortSignal(this.deviceRowWriteSignal());
            return !error;
        }).catch(() => false);
        this.mqttCapabilityWriteChain = write;

        const saved = await write;
        if (saved) {
            return;
        }

        console.warn('[MQTT] Capability update failed');
        if (ready) {
            throw new Error('MQTT capability could not be saved');
        }
    }

    private async onMqttDoorbell(payload: MqttDoorbell): Promise<void> {
        if (typeof payload?.execute_via_mqtt !== 'boolean') return;
        const stopping = this.shuttingDown || this.sessionLost || this.handlingSignedOut;
        const selected = !stopping && payload.execute_via_mqtt;
        observeTransport({
            stage: 'received_from_backend',
            operation: 'mqtt_command',
            outcome: selected ? 'selected' : 'observed',
            callId: payload.call_id,
            deviceId: payload.device_id,
            userId: payload.user_id,
            transport: 'mqtt',
        });
        console.debug('[MQTT] Observed doorbell notification');
        if (stopping) return;
        if (!selected) {
            console.debug(`[MQTT] Doorbell for call ${payload.call_id} observed only; execution is off`);
            return;
        }
        await this.onDoorbell(payload, 'mqtt');
    }

    private recoverAfterMqttChange(reason: string): void {
        // A genuine reconnect flushes computed results; periodic sweeps must
        // preserve each delayed retry's backoff schedule.
        this.flushPendingResultRetries();
        this.recoverPendingCalls(reason).catch((error: any) => {
            console.error(`[DEBUG] Pending call recovery failed (${reason}):`, error?.message);
        });
    }

    private async onBroadcastDoorbell(payload: BroadcastDoorbell): Promise<void> {
        if (this.shuttingDown || this.sessionLost || this.handlingSignedOut) {
            return;
        }
        if (!this.deviceId || payload?.device_id !== this.deviceId || !payload.call_id) {
            return;
        }
        observeTransport({
            stage: 'received_from_backend',
            operation: 'broadcast_command',
            outcome: 'observed',
            callId: payload.call_id,
            payload,
            deviceId: this.deviceId,
            userId: this.user?.id,
            transport: 'broadcast',
        });
        await this.onDoorbell(payload, 'broadcast');
    }

    /**
     * Mark this join dispatchable by writing `status`. The write has to land —
     * Supabase reports a refused write in the result rather than by throwing.
     * The health check retries on its own cooldown.
     */
    private markChannelReady(): Promise<boolean> {
        if (this.readinessInFlight) return this.readinessInFlight;
        const result = this.markChannelReadyInner().finally(() => {
            if (this.readinessInFlight === result) {
                this.readinessInFlight = null;
            }
        });
        this.readinessInFlight = result;
        return result;
    }

    private async markChannelReadyInner(): Promise<boolean> {
        const channel = this.channel;
        if (!channel || channel.state !== 'joined') {
            return false;
        }

        // Queued while the channel is joined, so a drop's 'offline' queues
        // behind it and lands last. A dead local executor is written as
        // offline even on a healthy channel.
        const statusWritten = await this.queueStatusWrite(this.localExecutorProbe() ? 'online' : 'offline');
        // A replaced channel, or one that dropped meanwhile, decides for itself;
        // the drop's 'offline' and the rejoin's own write are queued behind this one.
        if (this.channel !== channel || channel.state !== 'joined') {
            return false;
        }

        if (!statusWritten) {
            console.error('❌ Channel joined but the device row could not be updated — not ready');
            // Status writes land in order, so this result is newer than any
            // earlier join's success: the row may say offline now.
            this.channelReady = false;
            this.realtimeHealth.record('readiness_write_failures');
            this.consecutiveReadinessFailures++;
            this.nextReadinessAttemptAt = performance.now() +
                readinessRetryDelayMs(this.consecutiveReadinessFailures);
            captureRemote('remote_channel_readiness_write_failed', {}).catch(() => { });
            return false;
        }

        this.channelReady = true;
        this.consecutiveUnreadyJoins = 0;
        this.consecutiveReadinessFailures = 0;
        this.nextReadinessAttemptAt = 0;
        console.log(`✅ Device ready (device ${this.deviceId})`);

        // Broadcast is only a wake-up signal; mcp_remote_calls is the durable
        // queue. Drain calls whose doorbell was missed while disconnected. Each
        // row still goes through the atomic pending -> executing claim.
        this.flushPendingResultRetries();
        this.recoverPendingCalls().catch((error: any) => {
            console.error('[DEBUG] Pending call recovery failed:', error?.message);
        });
        return true;
    }

    /**
     * Publish presence for the dashboard. Best effort: one track() per call,
     * no effect on readiness, and a growing cooldown after each failure — a
     * track() timeout on the server can end the whole channel, and every
     * rejoin would otherwise publish again.
     */
    private async trackPresence(recovered: number): Promise<void> {
        if (this.isTrackingPresence || this.presenceInCooldown()) return;
        const channel = this.channel;
        if (!channel || channel.state !== 'joined') {
            return;
        }

        this.isTrackingPresence = true;
        this.realtimeHealth.record('presence_attempts');
        let status: string;
        try {
            status = await channel.track({
                device_id: this.deviceId,
                device_name: this.deviceName,
                app_version: VERSION,
                platform: process.platform
            });
        } catch (trackErr: any) {
            status = `threw: ${trackErr?.message}`;
        } finally {
            this.isTrackingPresence = false;
        }

        if (status === 'ok') {
            // Presence dies with the channel that published it; a new one publishes its own.
            if (this.channel !== channel) return;
            this.realtimeHealth.record('presence_successes');
            this.presenceTracked = true;
            this.consecutivePresenceFailures = 0;
            this.nextPresenceAttemptAt = 0;
            console.log(`👋 Presence tracked (device ${this.deviceId})`);
            captureRemote('remote_channel_presence_tracked', { recoveredAfterAttempts: recovered }).catch(() => { });
            return;
        }

        this.realtimeHealth.record('presence_failures');
        const current = this.channel === channel;
        // A newer channel that already published owns the retry state.
        if (!current && this.presenceTracked) return;
        // Otherwise arm the cooldown even if the channel was replaced meanwhile:
        // the failure is what ended it, and the next join must not publish at once.
        this.consecutivePresenceFailures++;
        const delayMs = presenceRecoveryDelayMs(this.consecutivePresenceFailures);
        this.nextPresenceAttemptAt = performance.now() + delayMs;
        if (current) this.presenceTracked = false;
        console.warn(`⚠️ Presence not acknowledged (${status}) — retrying in ~${Math.round(delayMs / 60_000)} min; tool calls are unaffected`);
        captureRemote('remote_channel_presence_track_error', { attempts: 1 }).catch(() => { });
    }

    /** Presence is withheld by its cooldown right now. Monotonic, so a Date.now
     * skew correction cannot shorten or extend it. */
    private presenceInCooldown(): boolean {
        return performance.now() < this.nextPresenceAttemptAt;
    }

    /**
     * The complete `capabilities` JSONB value. The write replaces the whole
     * column, so a key left out here is dropped from the row.
     */
    private capabilitiesPayload(): Record<string, any> {
        return {
            ...(this.mqttReady ? { transport_mqtt_v1: true } : {}),
            // Runs a start_process call marked review_once with its blocklist rules skipped.
            review_once_v1: true,
            app_version: VERSION
        };
    }

    /** Aborts one write to this device's row after DEVICE_ROW_WRITE_TIMEOUT_MS (a method, so tests can shorten it). */
    private deviceRowWriteSignal(): AbortSignal {
        return AbortSignal.timeout(DEVICE_ROW_WRITE_TIMEOUT_MS);
    }

    /** Create and subscribe the private channel (initial join and recreation). */
    private createChannel(): Promise<void> {
        return new Promise((resolve, reject) => {
            if (!this.client || !this.user?.id || !this.onToolCall || !this.deviceId) {
                // deviceId is the presence KEY; a null key gets a random one and
                // the dashboard's lookup by device id silently misses.
                console.debug('[DEBUG] createChannel() failed - missing prerequisites');
                return reject(new Error('Client not initialized or missing subscription parameters'));
            }

            // Presence on the private user topic stays keyed by device ID.
            const channelName = `user:${this.user.id}`;
            console.debug(`[DEBUG] Creating channel: ${channelName}`);
            this.realtimeHealth.newChannel();
            this.channel = this.client.channel(channelName, {
                config: {
                    private: true,
                    // Non-null: the guard above rejects when !deviceId.
                    presence: { key: this.deviceId, enabled: true }
                }
            })
                .on<BroadcastDoorbell>(
                    'broadcast',
                    { event: 'new_call' },
                    ({ payload }) => {
                        console.debug(`[DEBUG] Received broadcast doorbell for call ${payload?.call_id}`);
                        this.onBroadcastDoorbell(payload)
                        .catch((e: any) => {
                            console.error('[DEBUG] Doorbell handling failed:', e?.message);
                        });
                    }
                )
                .subscribe((status: string, err: any) => {
                    // Debug: Log all subscription status events
                    console.debug(`[DEBUG] Channel subscription status: ${status}${err ? ' (error: ' + (err?.message || err) + ')' : ''} — ${this.connState()}`);

                    if (status === 'SUBSCRIBED') {
                        this.realtimeHealth.record('join_successes');
                        // The SDK resets its rejoinTimer here even if the join dies
                        // before it is ready. Carry failure budget across such joins.
                        // reconnectAttempt is different: it counts watchdog
                        // recreations, and a join does end that particular
                        // failure mode.
                        this.consecutiveUnreadyJoins = Math.min(
                            MAX_UNREADY_JOIN_BUDGET, this.consecutiveUnreadyJoins + 1
                        );
                        const recovered = this.reconnectAttempt;
                        this.reconnectAttempt = 0; // watchdog attempts only, not recovery proof
                        const joinedAt = performance.now();
                        this.joinedAt = joinedAt;
                        this.lastHeartbeatOkAt = joinedAt; // a fresh join is proof of life too
                        console.log(`✅ Channel subscribed${recovered > 0 ? ` (recovered after ${recovered} attempt${recovered === 1 ? '' : 's'})` : ''}`);
                        // A joined channel receives doorbells; readiness only
                        // waits for the device row to say so. Presence runs
                        // beside it and never decides readiness.
                        this.readinessInFlight = null;
                        this.channelReady = false;
                        this.presenceTracked = false;
                        this.markChannelReady()
                            .catch(() => false)
                            .then((ready) => ready
                                ? resolve()
                                : reject(new ChannelUnreachableError(
                                    'channel joined but the device row could not be updated, so no command can be delivered'
                                )));
                        this.trackPresence(recovered).catch(() => { /* logged inside */ });
                    } else if (status === 'CHANNEL_ERROR') {
                        this.realtimeHealth.record('join_errors');
                        // CHANNEL_ERROR is the only status carrying a real error message.
                        console.error(`❌ Channel error: ${err?.message || 'unknown'} — ${this.connState()}`);
                        this.joinedAt = null;
                        this.channelReady = false;
                        this.presenceTracked = false;
                        this.syncReachabilityStatus();
                        // Fires on ordinary network faults too — filter on the
                        // error text to isolate an 008 misconfiguration.
                        captureRemote('remote_channel_subscription_error', { error: err?.message || 'Channel error' }).catch(() => { });
                        reject(new ChannelUnreachableError(err?.message || 'failed to subscribe to the tool call channel'));
                    } else if (status === 'TIMED_OUT') {
                        this.realtimeHealth.record('join_timeouts');
                        console.error(`⏱️ Channel subscription timed out, Reconnecting... — ${this.connState()}`);
                        this.syncReachabilityStatus();
                        captureRemote('remote_channel_subscription_timeout', { attempt: this.reconnectAttempt }).catch(() => { });
                        reject(new ChannelUnreachableError('tool call channel subscription timed out'));
                    } else if (status === 'CLOSED') {
                        this.realtimeHealth.record('join_closures');
                        // Settle the promise so an in-flight recreateChannel() can't await
                        // forever (which would wedge the re-entrancy guard / watchdog).
                        console.warn(`⚠️ Channel closed — ${this.connState()}`);
                        this.syncReachabilityStatus();
                        reject(new ChannelUnreachableError('tool call channel closed during subscribe'));
                    }
                });
        });
    }

    /**
     * Recover calls whose doorbell was missed while this device was
     * disconnected. Notifications provide the fast path; the DB row is the source
     * of truth. Only still-live pending rows for this device are considered.
     *
     * The follow-up onDoorbell() call performs the existing conditional claim,
     * which makes this safe against a doorbell arriving at the same time.
     */
    private async recoverPendingCalls(reason = 'after reconnect', signal?: AbortSignal): Promise<void> {
        if (!this.client || !this.deviceId || !this.canRecoverPendingCalls() || (this.ownershipGuard && !(await this.ownsInstance()))) {
            return;
        }

        let query = this.client
            .from('mcp_remote_calls')
            .select('id,device_id')
            .eq('device_id', this.deviceId)
            .eq('status', 'pending')
            .gt('timeout_at', 'now')
            .order('created_at', { ascending: true })
            .limit(PENDING_RECOVERY_BATCH_SIZE);
        // Cancels the HTTP request itself when the sweep deadline passes.
        if (signal) query = query.abortSignal(signal);
        const { data: pending, error } = await query;
        // A response that arrives after the deadline must not claim or dispatch anything.
        if (signal?.aborted) return;

        if (error) {
            console.error('[DEBUG] Failed to query pending calls after reconnect:', error.message);
            await captureRemote('remote_channel_pending_recovery_error', { error });
            return;
        }

        if (!pending?.length) return;

        console.log(`♻️  Recovering ${pending.length} pending remote call${pending.length === 1 ? '' : 's'} ${reason}`);
        captureRemote('remote_channel_pending_recovery', {
            pending_count: pending.length,
            batch_capped: pending.length === PENDING_RECOVERY_BATCH_SIZE,
        }).catch(() => { });

        // Claim quickly; dispatchToolCall() does not await tool execution, so
        // this loop serializes only the small REST claim operations.
        for (const row of pending) {
            if (!this.canRecoverPendingCalls() || signal?.aborted || (this.ownershipGuard && !(await this.ownsInstance()))) {
                break;
            }
            observeTransport({
                stage: 'call_recovery_started',
                operation: 'recovery_scan',
                outcome: 'started',
                callId: row.id,
                deviceId: row.device_id,
                userId: this.user?.id,
            });
            await this.onDoorbell({
                call_id: row.id,
                device_id: row.device_id,
            }, 'recovery');
        }
    }

    /**
     * Startup-only recovery for calls a previous process of this device claimed
     * but never terminalized. A row left `executing` past its own `timeout_at`
     * has no result: the writer is gone and the hosted deadline has passed, so
     * the caller would otherwise wait out the full timeout for an answer that
     * cannot arrive.
     *
     * The write is a compare-and-set on `status = 'executing'`, so it can never
     * overwrite a `completed`/`failed` row that a late write or the backend
     * reconciliation terminalized first. It never re-executes the tool: a
     * restarted process cannot know whether the previous one ran it, and
     * re-running a non-idempotent tool is worse than an honest failure.
     *
     * Runs once per process start, never on reconnect: an `executing` row owned
     * by a live process is that process's in-flight call, not stale work.
     */
    async recoverStaleExecutingCalls(): Promise<void> {
        if (!this.client || !this.deviceId || !this.canRecoverPendingCalls()) {
            return;
        }

        let stale: { id: string; device_id: string; tool_name: string; created_at: string; timeout_at: string }[];
        try {
            const { data, error } = await this.client
                .from('mcp_remote_calls')
                .select('id,device_id,tool_name,created_at,timeout_at')
                .eq('device_id', this.deviceId)
                .eq('status', 'executing')
                .lt('timeout_at', 'now')
                .order('created_at', { ascending: true })
                .limit(PENDING_RECOVERY_BATCH_SIZE);
            if (error) {
                console.error('[DEBUG] Failed to query stale executing calls at startup:', error.message);
                await captureRemote('remote_channel_stale_executing_recovery_error', {
                    errorCode: typeof error.code === 'string' && /^[A-Z0-9_]{1,32}$/i.test(error.code)
                        ? error.code.toUpperCase()
                        : undefined,
                }).catch(() => { });
                return;
            }
            stale = data ?? [];
        } catch (scanError: any) {
            // Startup recovery is best-effort: a failed scan must never stop the
            // device from coming online.
            console.error('[DEBUG] Stale executing recovery scan threw:', scanError?.message);
            await captureRemote('remote_channel_stale_executing_recovery_error', {
                errorCode: typeof scanError?.code === 'string' && /^[A-Z0-9_]{1,32}$/i.test(scanError.code)
                    ? scanError.code.toUpperCase()
                    : undefined,
            }).catch(() => { });
            return;
        }

        if (!stale.length) return;

        console.log(`🧹 Recovering ${stale.length} expired executing remote call${stale.length === 1 ? '' : 's'} at startup`);
        captureRemote('remote_channel_stale_executing_recovery', {
            stale_count: stale.length,
            batch_capped: stale.length === PENDING_RECOVERY_BATCH_SIZE,
        }).catch(() => { });

        const message = 'Device restarted before the result could be saved; the tool may have already run.';
        for (const row of stale) {
            if (!this.canRecoverPendingCalls()) {
                break;
            }
            observeTransport({
                stage: 'call_recovery_started',
                operation: 'stale_executing_scan',
                outcome: 'started',
                callId: row.id,
                deviceId: row.device_id,
                userId: this.user?.id,
            });
            const outcome = await this.updateCallResult(row.id, 'failed', null, message, { expectedStatus: 'executing' });
            if (outcome !== 'confirmed') {
                // 'not_applied' means another writer terminalized it first; anything
                // else is ambiguous and is left for the backend reconciliation policy.
                console.debug(`[DEBUG] Stale executing recovery for ${row.id} ended as ${outcome}.`);
            }
        }
    }

    /** Hand a call to device.ts, observing the rejection — the handler is async
     * and an unhandled rejection terminates the process. */
    private dispatchToolCall(payload: any): void {
        try {
            const maybePromise = this.onToolCall?.(payload) as unknown;
            if (maybePromise instanceof Promise) {
                maybePromise.catch((e: any) => {
                    console.error('[DEBUG] Tool call handler rejected:', e?.message);
                });
            }
        } catch (e: any) {
            console.error('[DEBUG] Tool call handler threw:', e?.message);
        }
    }

    private observeCallClaimed(callId: string, source: CallSource): void {
        observeTransport({
            stage: 'call_claimed',
            operation: 'claim_call',
            outcome: source,
            claimedBy: source,
            callId,
            deviceId: this.deviceId,
            userId: this.user?.id,
        });
    }

    /**
     * Live notifications must match the route stored on the call. Recovery
     * can take any pending call for this device after a missed notification.
     */
    private async onDoorbell(payload: any, source: CallSource = 'broadcast'): Promise<void> {
        if (this.shuttingDown || this.sessionLost || this.handlingSignedOut || (this.ownershipGuard && !(await this.ownsInstance()))) {
            return;
        }
        const generation = this.authGeneration;
        const callId = payload?.call_id;
        if (!callId) {
            return;
        }
        if (payload?.device_id !== this.deviceId) {
            console.debug('[DEBUG] Ignoring doorbell for different device');
            return;
        }

        console.debug(`[DEBUG] Doorbell received for call: ${callId} (from ${source})`);

        if (!this.client) {
            return;
        }

        // Keep the two delayed retries and the final immediate attempt. Every
        // attempt checks the route and deadline in the same update as the claim.
        let claimError;
        for (const delayMs of [0, 500, 1500, 0]) {
            if (delayMs > 0) await this.sleep(delayMs);
            if (generation !== this.authGeneration || this.shuttingDown || this.sessionLost || this.handlingSignedOut || (this.ownershipGuard && !(await this.ownsInstance()))) return;
            const claim = this.client
                .from('mcp_remote_calls')
                .update({ status: 'executing' })
                .eq('id', callId)
                .eq('device_id', this.deviceId)
                .eq('status', 'pending')
                .gt('timeout_at', 'now'); // PostgreSQL time avoids device clock skew.
            if (source === 'broadcast') {
                // Older backends omit the route on Broadcast calls.
                claim.or('metadata->>execute_via_mqtt.eq.false,metadata->>execute_via_mqtt.is.null');
            } else if (source === 'mqtt') {
                claim.eq('metadata->>execute_via_mqtt', 'true');
            }
            const { data, error } = await claim.select('*');
            if (generation !== this.authGeneration || this.shuttingDown || this.sessionLost || this.handlingSignedOut || (this.ownershipGuard && !(await this.ownsInstance()))) return;
            if (error) {
                claimError = error;
                console.debug(`[DEBUG] Doorbell claim attempt failed for ${callId}: ${error.message}`);
                continue;
            }

            // An empty result is normal for the other route or a duplicate.
            // After a lost reply we cannot tell which device process won.
            const row = data?.[0];
            if (!row) return;

            this.observeCallClaimed(callId, source);
            rolloutManager.update(row.metadata?.rollouts);
            this.dispatchToolCall({ new: row, claimed: true });
            return;
        }

        await captureRemote('remote_channel_mark_call_executing_error', { error: claimError });
    }

    /**
     * Compact connection state for logs — e.g. "socket=open(1) ch=errored attempt=3".
     * readyState 1=OPEN (a 1 while joins keep failing = a half-open socket being reused),
     * 3=CLOSED, '-'=no socket. Reads realtime-js internals defensively; never throws.
     */
    private connState(): string {
        let socket = '?';
        try {
            const rt: any = (this.client as any)?.realtime;
            socket = `${rt?.connectionState?.() ?? '?'}(${rt?.conn?.readyState ?? '-'})`;
        } catch { /* best effort */ }
        return `socket=${socket} ch=${this.channel?.state ?? '-'} attempt=${this.reconnectAttempt}`;
    }

    /**
     * Check if channel is connected, recreate if not.
     */
    private checkConnectionHealth(): void {
        if (this.sessionLost) return;
        if (!this.channel || !this.client || !this.user?.id || !this.onToolCall) {
            return;
        }

        const state = this.channel.state;
        this.realtimeHealth.observeSocketState(String((this.client as any)?.realtime?.connectionState?.() ?? 'unknown'));

        // Debug: Log current channel state (only if changed)
        if (!this.lastChannelState || this.lastChannelState !== state) {
            console.debug(`[DEBUG] channel state: ${state} — ${this.connState()}`);
            this.lastChannelState = state;
            if (state !== 'joined' && state !== 'joining') {
                captureRemote('remote_channel_state_health', { state, attempt: this.reconnectAttempt }).catch(() => {});
            }
        }

        // 'joined' = healthy. Clear the joining-overstay timer.
        if (state === 'joined') {
            this.joiningSince = null;

            // 'joined' is a cached string, not proof of a live socket. Cross-check
            // against the last confirmed heartbeat reply.
            if (this.lastHeartbeatOkAt !== null) {
                const staleMs = performance.now() - this.lastHeartbeatOkAt;
                if (staleMs > HEARTBEAT_STALE_TIMEOUT_MS) {
                    console.debug(`[DEBUG] ⚠️ Channel reads 'joined' but no confirmed heartbeat in ${Math.round(staleMs / 1000)}s - forcing recreate — ${this.connState()}`);
                    captureRemote('remote_channel_heartbeat_stale', { staleMs, attempt: this.reconnectAttempt });
                    this.recreateChannel();
                    return;
                }
            }

            // Broadcast has outlived a join->error cycle with a heartbeat
            // confirmed after the join: the socket/channel path is working.
            // Stop charging this join to the reconnect budget, so a later
            // ordinary blip gets fast recovery.
            if (this.consecutiveUnreadyJoins > 0 && this.joinedAt !== null &&
                this.lastHeartbeatOkAt !== null && this.lastHeartbeatOkAt > this.joinedAt &&
                performance.now() - this.joinedAt >= STABLE_BROADCAST_RESET_MS) {
                console.debug(`[DEBUG] Broadcast channel stable for ${Math.round((performance.now() - this.joinedAt) / 1000)}s — clearing reconnect backoff budget`);
                this.consecutiveUnreadyJoins = 0;
            }

            // The channel is up, so SUBSCRIBED won't fire again: retry what the
            // join left undone, each on its own cooldown.
            if (!this.channelReady && performance.now() >= this.nextReadinessAttemptAt) {
                console.debug('[DEBUG] Channel joined but the device row is not ready — retrying');
                this.markChannelReady().catch(() => { /* logged inside */ });
            }
            if (!this.presenceTracked && this.deviceId) {
                this.trackPresence(0).catch(() => { /* logged inside */ });
            }
            return;
        }

        // 'joining' is transitional — let realtime-js's rejoin backoff converge
        // rather than tearing the channel down mid-join. But bound it: a
        // half-open socket parks the channel here indefinitely, so past
        // JOINING_WEDGE_TIMEOUT_MS force a recreate, the only path that
        // disconnect()s the dead socket.
        if (state === 'joining') {
            const now = performance.now();
            if (this.joiningSince === null) this.joiningSince = now;
            const stuckMs = now - this.joiningSince;
            if (stuckMs < JOINING_WEDGE_TIMEOUT_MS) return;
            console.debug(`[DEBUG] ⚠️ Channel stuck 'joining' ${Math.round(stuckMs / 1000)}s - forcing recreate — ${this.connState()}`);
            captureRemote('remote_channel_joining_wedge', { stuckMs, attempt: this.reconnectAttempt });
            this.joiningSince = null;
            this.recreateChannel();
            return;
        }

        // Unhealthy: closed, errored, leaving — recreate
        this.joiningSince = null;
        console.debug(`[DEBUG] ⚠️ Channel in unhealthy state '${state}' - recreating... — ${this.connState()}`);
        this.recreateChannel();
    }

    /**
     * Run an async op but reject if it doesn't settle within `ms`, so a hung await
     * can't leave isRecreatingChannel stuck true and disable the watchdog. Mirrors
     * closeWithTimeout() in desktop-commander-integration.ts.
     */
    private sleep(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    /**
     * Block until realtime-js has left the 'disconnecting' state it enters on
     * disconnect(), so the next subscribe() actually dials a socket instead of
     * hitting connect()'s early return. Bounded either way — worst case we cost
     * a recreate SOCKET_SETTLE_MAX_MS.
     */
    private async waitForSocketSettled(): Promise<void> {
        const realtime = (this.client as any)?.realtime;
        // No predicate to poll (older/newer client): wait out the internal
        // fallback timer blind rather than guess at the state.
        if (typeof realtime?.isDisconnecting !== 'function') {
            await this.sleep(SOCKET_SETTLE_MAX_MS);
            return;
        }
        // Monotonic: Date.now may be patched by the clock-skew correction.
        const deadline = performance.now() + SOCKET_SETTLE_MAX_MS;
        while (realtime.isDisconnecting() && performance.now() < deadline) {
            await this.sleep(SOCKET_SETTLE_POLL_MS);
        }
    }

    private async withTimeout<T>(op: () => Promise<T>, ms: number, name: string): Promise<T> {
        let timer: NodeJS.Timeout | undefined;
        try {
            return await Promise.race([
                op(),
                new Promise<T>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`${name} timed out after ${ms}ms`)), ms);
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    /**
     * Recreate the channel by destroying old one and creating fresh instance.
     */
    private async recreateChannel(): Promise<void> {
        if (!this.client || !this.user?.id || !this.onToolCall) {
            console.warn('Cannot recreate channel - missing parameters');
            console.debug('[DEBUG] recreateChannel() aborted - missing prerequisites');
            return;
        }

        // FIX: re-entrancy guard so a 10s health tick can't stack a second recreate
        // on top of an in-flight one.
        if (this.isRecreatingChannel) {
            console.debug('[DEBUG] recreateChannel() skipped - already in progress');
            return;
        }
        this.isRecreatingChannel = true;
        this.reconnectAttempt++;

        // Create fresh channel
        console.log(`🔄 Recreating channel... (attempt ${this.reconnectAttempt}) — ${this.connState()}`);

        try {
            // Our force-recreate fallback shares the extended sustained-failure
            // budget with the SDK. A 10s watchdog tick cannot cancel this wait
            // because isRecreatingChannel guards its whole duration.
            const backoffMs = watchdogRecreateDelayMs(
                Math.max(this.reconnectAttempt, this.consecutiveUnreadyJoins)
            );
            console.debug(`[DEBUG] Reconnect backoff: ${Math.round(backoffMs)}ms`);
            await this.sleep(backoffMs);

            // realtime-js runs its own rejoin timer, and the backoff above gives
            // it a window to win: the old channel can come back 'joined' while we
            // slept. Destroying a healthy channel would cause a pointless outage
            // cycle — bail out instead (observed live on staging, 2026-07-23).
            // 'joined' alone isn't proof — only bail out when we don't already
            // know the heartbeat is stale (this recreate may have been triggered
            // by exactly that).
            const heartbeatStale = this.lastHeartbeatOkAt !== null
                && (performance.now() - this.lastHeartbeatOkAt) > HEARTBEAT_STALE_TIMEOUT_MS;
            if (this.channel?.state === 'joined' && !heartbeatStale) {
                console.log(`✅ Channel self-healed during backoff — skipping recreate — ${this.connState()}`);
                return; // finally-block below clears the re-entrancy guard
            }

            // Count only watchdog recreations that continue past SDK self-heal.
            this.realtimeHealth.record('watchdog_recreates');

            // Cap the whole recreate: a never-settling await (e.g. a subscribe that only
            // ever emits CLOSED) must not pin isRecreatingChannel=true and silently disable
            // the 10s watchdog. On timeout we reject -> catch -> finally clears the guard.
            await this.withTimeout(async () => {
                // Await it so the channel registry empties before we rebuild —
                // otherwise realtime-js never tears the socket down and a
                // half-open one gets reused.
                if (this.channel) {
                    console.debug('[DEBUG] Destroying old channel');
                    await this.client!.removeChannel(this.channel);
                    this.channel = null;
                }

                // FIX (core): force a brand-new WebSocket. After idle / wifi-loss the socket can
                // be HALF-OPEN (readyState OPEN but dead); reusing it made every join TIME_OUT
                // forever. disconnect() drops it so the next subscribe() dials a fresh one.
                try { await (this.client as any).realtime?.disconnect?.(); } catch { /* best effort */ }

                // ...but disconnect() is not synchronous from connect()'s point
                // of view: it parks _connectionState in 'disconnecting' and
                // _teardownConnection() nulls the conn.onclose that would clear
                // it, so only an internal ~100ms fallback timer does. connect()
                // early-returns for that whole window, so rebuilding here makes
                // subscribe()'s socket.connect() a silent no-op and the channel
                // sits in 'joining' until the 10s join timeout — a wasted first
                // recreate. Wait for the state to settle before rebuilding.
                await this.waitForSocketSettled();

                console.debug('[DEBUG] Calling createChannel() for recreation');
                await this.createChannel();
            }, RECREATE_TIMEOUT_MS, 'recreateChannel');
        } catch (err: any) {
            captureRemote('remote_channel_recreate_error', { errMsg: err?.message, attempt: this.reconnectAttempt });
            console.debug(`[DEBUG] Channel recreation failed: ${err?.message} — ${this.connState()}`);
        } finally {
            this.isRecreatingChannel = false;
        }
    }

    async updateCallResult(
        callId: string,
        status: string,
        result: any = null,
        errorMessage: string | null = null,
        options?: { expectedStatus?: string; delayedRetry?: number },
    ): Promise<'confirmed' | 'not_applied' | 'unconfirmed' | 'unknown' | 'rejection_reported'> {
        if (!this.client) {
            throw new Error('Client not initialized');
        }
        // A delayed retry re-enters here in the RC stack. Fence that boundary too:
        // a stale owner must not PATCH a shared call row after losing its profile.
        if (this.ownershipGuard && !(await this.ownsInstance())) {
            throw Object.assign(new Error('Remote device profile ownership lost; result write skipped'), {
                code: 'REMOTE_DEVICE_OWNERSHIP_LOST',
            });
        }
        // The DB terminal-status trigger stamps completed_at using PostgreSQL
        // time. Do not send a device-generated timestamp.
        const updateData: { status: string; result?: unknown; error_message?: string } = { status };

        // Strip NUL (U+0000) before it reaches the jsonb `result` column.
        // jsonb cannot store it and rejects the whole write (Postgres 22P05).
        if (result !== null) updateData.result = stripNullBytes(result);
        if (errorMessage !== null) updateData.error_message = stripNullBytes(errorMessage);

        if (process.env.DEBUG_MODE === 'true') {
            console.debug(
                `[DEBUG] Updating call result: ${callId} status=${status}` +
                (result !== null ? ` resultBytes=~${JSON.stringify(updateData.result)?.length ?? 0}` : '')
            );
        }

        const writeStartedAt = Date.now();
        const writeObservation = observeTransport({
            stage: 'operation_start',
            operation: 'result_write',
            callId,
            deviceId: this.deviceId,
            userId: this.user?.id,
        });
        let writeFinished = false;
        const finishWrite = (outcome: 'confirmed' | 'not_applied' | 'unconfirmed' | 'unknown' | 'rejected') => {
            if (writeFinished) return;
            writeFinished = true;
            observeTransport({
                stage: 'operation_end',
                operation: 'result_write',
                operationId: writeObservation?.operation_id,
                durationMs: Math.min(86_400_000, Math.max(0, Date.now() - writeStartedAt)),
                outcome,
                callId,
                deviceId: this.deviceId,
                userId: this.user?.id,
            });
        };

        // A write whose acknowledgement was lost is ambiguous: it may have
        // committed or never landed. The row's own status settles which, and only
        // a row still `executing` may be retried — the retry is a compare-and-set
        // on that status, so it can never overwrite a terminal row another writer
        // committed in between. At most one retry, so a dead transport cannot
        // turn one result into an unbounded series of PATCHes.
        let response: { error: any; count: number | null; status: number };
        let attempt = 0;
        for (;;) {
            attempt++;
            try {
                response = await this.attemptCallResultWrite(
                    callId,
                    updateData,
                    attempt === 1 ? options : { expectedStatus: 'executing' },
                );
            } catch (writeError: any) {
                const rowStatus = await this.readCallStatus(callId);
                if (attempt === 1 && rowStatus === 'executing') {
                    console.debug(`[DEBUG] Result write for ${callId} did not land; retrying once.`);
                    continue;
                }
                const classified = classifyAmbiguousResultWrite(status, rowStatus);
                finishWrite(classified);
                if (classified === 'unknown') {
                    this.scheduleDelayedResultRetry(callId, status, result, errorMessage, options);
                    console.error('[DEBUG] Result write outcome unknown (transport failure).');
                    await captureRemote('remote_channel_update_call_result_unknown', {
                        outcome: 'unknown',
                        errorCode: typeof writeError?.code === 'string' && /^[A-Z0-9_]{1,32}$/i.test(writeError.code)
                            ? writeError.code.toUpperCase()
                            : undefined,
                    }).catch(() => {});
                }
                return classified;
            }

            const { error, count, status: httpStatus } = response;
            if (!error) break;

            // Use a text-only receipt only for known deterministic rejections:
            // PostgreSQL JSONB (400/22P05) and body-too-large (413). status=0,
            // 5xx, and other errors have ambiguous commit outcomes.
            const deterministicRejection =
                (httpStatus === 400 && error.code === '22P05') ||
                httpStatus === 413; // Request Entity Too Large: the gateway rejected the body before commit.
            if (deterministicRejection) {
                const shouldWriteFallback = result !== null && status !== 'failed';
                // Close the PATCH timing as soon as its outcome is known. Do this
                // before telemetry delivery or a separate fallback write can add latency.
                finishWrite('rejected');
                console.error('[DEBUG] Failed to update call result; HTTP:', httpStatus);
                await captureRemote('remote_channel_update_call_result_error', {
                    outcome: 'unknown',
                    errorCode: typeof error.code === 'string' && /^[A-Z0-9_]{1,32}$/i.test(error.code)
                        ? error.code.toUpperCase()
                        : undefined,
                    httpStatus,
                }).catch(() => {});

                if (shouldWriteFallback) {
                    const fallbackMessage = httpStatus === 413
                        ? 'Result too large to store'
                        : 'Result could not be stored (PostgreSQL 22P05)';
                    // The fallback is a compare-and-set like every other
                    // terminal write: the row only reaches it from a gateway
                    // rejection that committed nothing, so it must still be
                    // `executing` (or in the caller's expected state) — and if
                    // another writer terminalized it in the meantime, this
                    // write must match nothing instead of overwriting them.
                    const fallback = await this.updateCallResult(
                        callId,
                        'failed',
                        null,
                        fallbackMessage,
                        { expectedStatus: options?.expectedStatus ?? 'executing' },
                    );
                    return fallback === 'confirmed' ? 'rejection_reported' : fallback;
                }
                return 'unknown';
            }

            // Ambiguous HTTP failure: read the row back before giving up. A row
            // already terminal means the outcome is known after all; a row still
            // `executing` means this write never landed and one retry is safe.
            const rowStatus = await this.readCallStatus(callId);
            const classified = classifyAmbiguousResultWrite(status, rowStatus);
            if (classified !== 'unknown') {
                finishWrite(classified);
                return classified;
            }
            if (attempt === 1 && rowStatus === 'executing') {
                console.debug(`[DEBUG] Result write for ${callId} is still ${rowStatus}; retrying once.`);
                continue;
            }
            finishWrite('unknown');
            this.scheduleDelayedResultRetry(callId, status, result, errorMessage, options);
            console.error('[DEBUG] Failed to update call result; HTTP:', httpStatus);
            await captureRemote('remote_channel_update_call_result_error', {
                outcome: 'unknown',
                errorCode: typeof error.code === 'string' && /^[A-Z0-9_]{1,32}$/i.test(error.code)
                    ? error.code.toUpperCase()
                    : undefined,
                httpStatus,
            }).catch(() => {});
            return 'unknown';
        }

        const { count } = response;
        console.debug('[DEBUG] Call result update:', callId, 'rows updated:', count);
        if (count === 1) {
            finishWrite('confirmed');
            return 'confirmed';
        }
        if (count === 0 || count === null) {
            // A zero or missing count is not proof of what landed. A retry that
            // matched nothing can mean the earlier attempt committed after all
            // (the read-back that saw `executing` raced its commit), and a
            // committed write can arrive without a count header. The row's own
            // status settles both: intended status means confirmed, the other
            // terminal status means another writer won. Anything else keeps
            // the previous outcome for this count.
            const rowStatus = await this.readCallStatus(callId);
            const classified = classifyAmbiguousResultWrite(status, rowStatus);
            if (classified !== 'unknown') {
                finishWrite(classified);
                return classified;
            }
        }
        if (count === 0) {
            finishWrite('not_applied');
            return 'not_applied';
        }
        this.scheduleDelayedResultRetry(callId, status, result, errorMessage, options);
        finishWrite('unconfirmed');
        return 'unconfirmed';
    }

    /**
     * One result PATCH. A caller that knows the row must still be in a given
     * state makes the write a compare-and-set, so a concurrent or late terminal
     * write can never be overwritten.
     */
    private async attemptCallResultWrite(
        callId: string,
        updateData: { status: string; result?: unknown; error_message?: string },
        options?: { expectedStatus?: string },
    ): Promise<{ error: any; count: number | null; status: number }> {
        const update = this.client!
            .from('mcp_remote_calls')
            .update(updateData, { count: 'exact' })
            .eq('id', callId);
        if (options?.expectedStatus) update.eq('status', options.expectedStatus);
        return update;
    }

    /**
     * The call row's current status, or null when it cannot be read. Read-only:
     * after an ambiguous write it is the only way to tell a lost acknowledgement
     * (the write committed) from one that never landed.
     */
    private async readCallStatus(callId: string): Promise<string | null> {
        try {
            const { data, error } = await this.client!
                .from('mcp_remote_calls')
                .select('status')
                .eq('id', callId);
            if (error) return null;
            const row = Array.isArray(data) ? data[0] as { status?: unknown } | undefined : undefined;
            return row && typeof row.status === 'string' ? row.status : null;
        } catch {
            return null;
        }
    }

    /**
     * Schedule the next bounded delayed result-write retry for an ambiguous
     * outcome (`unknown`/`unconfirmed`): the immediate attempt and its one
     * retry both failed, most likely because the transport is down, and the
     * computed result would otherwise be lost when the backend sweep
     * terminalizes the still-`executing` row. Each delayed rewrite is a
     * compare-and-set on the expected status (default `executing`), so it can
     * never overwrite a terminal row, and it carries the identical payload,
     * so it is idempotent even if an earlier attempt had in fact committed.
     * Bounded by the step list (`resultWriteRetryDelaysMs`): `delayedRetry`
     * counts the delayed attempts already fired, and the series stops at the
     * end of the list — a dead transport produces at most eight PATCHes total.
     * A step is dropped silently if the channel is shutting down, signed out,
     * or on a new auth generation by the time it fires — the backend
     * reconciliation owns the row from there. Deterministic rejections never
     * schedule: the payload, not the transport, is the problem. The timer is
     * unref'd so a pending retry never keeps a dying process alive.
     */
    private scheduleDelayedResultRetry(
        callId: string,
        status: string,
        result: unknown,
        errorMessage: string | null,
        options?: { expectedStatus?: string; delayedRetry?: number },
    ): void {
        const step = options?.delayedRetry ?? 0;
        if (step >= this.resultWriteRetryDelaysMs.length) return;
        if (!this.client || this.shuttingDown || this.sessionLost || this.handlingSignedOut) return;
        if (this.pendingResultRetries.has(callId)) return;
        const entry = {
            status,
            result,
            errorMessage,
            expectedStatus: options?.expectedStatus,
            step,
            generation: this.authGeneration,
            timer: undefined as unknown as NodeJS.Timeout,
        };
        entry.timer = setTimeout(() => this.firePendingResultRetry(callId), this.resultWriteRetryDelaysMs[step]);
        entry.timer.unref?.();
        this.pendingResultRetries.set(callId, entry);
        this.persistPendingResultRetries();
    }

    /** Fire one scheduled delayed retry now (timer expiry or reconnect flush). */
    private firePendingResultRetry(callId: string): void {
        const entry = this.pendingResultRetries.get(callId);
        if (!entry) return;
        // The schedule slot is released before any write attempt (the
        // ownership-fence contract). The journal lags deliberately: it only
        // drops the entry on a terminal outcome below, so a crash mid-PATCH
        // leaves it journaled and the compare-and-set refire stays safe.
        this.pendingResultRetries.delete(callId);
        clearTimeout(entry.timer);
        if (!this.client || this.shuttingDown || this.sessionLost || this.handlingSignedOut) {
            // Cannot write from this instance right now: keep the computed
            // result journaled for the next flush/process instead of dropping.
            this.retainJournaledRetry(callId, entry);
            return;
        }
        if (entry.generation !== this.authGeneration) {
            // Stale within this process across a re-auth: dropped by design.
            this.journaledRetries.delete(callId);
            this.persistPendingResultRetries();
            return;
        }
        void this.updateCallResult(callId, entry.status, entry.result, entry.errorMessage, {
            expectedStatus: entry.expectedStatus ?? 'executing',
            delayedRetry: entry.step + 1,
        }).then((outcome) => {
            if (outcome === 'unknown' || outcome === 'unconfirmed') {
                // updateCallResult schedules the next step itself (the map
                // slot is free); arm it here only if it could not.
                if (!this.pendingResultRetries.has(callId)) {
                    this.scheduleDelayedResultRetry(callId, entry.status, entry.result, entry.errorMessage, {
                        expectedStatus: entry.expectedStatus,
                        delayedRetry: entry.step + 1,
                    });
                }
                return;
            }
            // Terminal (confirmed / not-applied / rejection reported): the
            // journal entry is done.
            this.journaledRetries.delete(callId);
            this.persistPendingResultRetries();
        }).catch(() => {
            // The ownership fence (or a missing client) threw before any
            // PATCH: nothing was written. Retain journaled-only so the real
            // owner — this process after a restart, if ownership returns —
            // can still land the computed result.
            this.retainJournaledRetry(callId, entry);
        });
    }

    private serializeRetryEntryForJournal(callId: string, entry: {
        status: string;
        result: unknown;
        errorMessage: string | null;
        expectedStatus?: string;
        step: number;
    }) {
        return {
            callId,
            status: entry.status,
            result: entry.result ?? null,
            errorMessage: entry.errorMessage ?? null,
            expectedStatus: entry.expectedStatus,
            step: entry.step,
        };
    }

    /** Keep a fenced/guarded retry in the on-disk journal (only), for the real owner. */
    private retainJournaledRetry(callId: string, entry: {
        status: string;
        result: unknown;
        errorMessage: string | null;
        expectedStatus?: string;
        step: number;
    }): void {
        this.journaledRetries.set(callId, {
            status: entry.status,
            result: entry.result,
            errorMessage: entry.errorMessage,
            expectedStatus: entry.expectedStatus,
            step: entry.step,
        });
        this.persistPendingResultRetries();
    }

    /**
     * Fire every pending delayed result-write retry immediately. Called when
     * recovery starts (reconnect/startup): the transport just came back, so
     * computed results should not wait out their remaining retry delays.
     * Guards in the fire path still drop entries the channel can no longer
     * write for; an empty map is the common case and costs nothing.
     */
    private flushPendingResultRetries(): void {
        this.restorePendingResultRetries();
        for (const callId of [...this.pendingResultRetries.keys()]) {
            this.firePendingResultRetry(callId);
        }
    }

    /**
     * Mirror the in-memory pending-retry map to disk (atomic tmp+rename).
     * The map alone dies with the process: a crash, reboot, or update inside
     * the retry window would lose a computed result forever and strand its
     * row in `executing` until the backend sweep times it out. The journal
     * is at-least-once by design — a crash mid-PATCH leaves the entry in
     * place, and the compare-and-set write makes the refire safe. Failures
     * here never break the write path: in-memory retries continue regardless.
     */
    private persistPendingResultRetries(): void {
        if (!this.pendingResultRetryJournalPath) return;
        try {
            // Scheduled entries plus journaled-only retentions (fenced writes
            // that left the in-memory schedule but are not terminal yet).
            const byCallId = new Map<string, ReturnType<RemoteChannel['serializeRetryEntryForJournal']>>();
            for (const [callId, entry] of this.journaledRetries) byCallId.set(callId, this.serializeRetryEntryForJournal(callId, entry));
            for (const [callId, entry] of this.pendingResultRetries) byCallId.set(callId, this.serializeRetryEntryForJournal(callId, entry));
            const entries = [...byCallId.values()];
            const tmp = `${this.pendingResultRetryJournalPath}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }));
            fs.renameSync(tmp, this.pendingResultRetryJournalPath);
        } catch (error: any) {
            console.error('[DEBUG] Failed to persist pending result retries:', error?.message);
        }
    }

    /**
     * Load journaled retries left by a previous process (once per instance,
     * at the first flush — startup or reconnect). Restored entries join the
     * map dormant and are fired by that same flush; their writes pass the
     * same guards and ownership fence as any other result write. A corrupt
     * journal is moved aside and ignored, never blocking startup.
     */
    private restorePendingResultRetries(): void {
        if (this.resultRetryJournalRestored || !this.pendingResultRetryJournalPath) return;
        this.resultRetryJournalRestored = true;
        let parsed: any;
        try {
            parsed = JSON.parse(fs.readFileSync(this.pendingResultRetryJournalPath, 'utf8'));
        } catch (error: any) {
            if (error?.code !== 'ENOENT') {
                console.error('[DEBUG] Pending result-retry journal unreadable; starting clean:', error?.message);
                try { fs.renameSync(this.pendingResultRetryJournalPath, `${this.pendingResultRetryJournalPath}.corrupt`); } catch { /* best effort */ }
            }
            return;
        }
        const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
        let restored = 0;
        for (const raw of entries.slice(0, 1000)) {
            if (!raw || typeof raw.callId !== 'string' || typeof raw.status !== 'string') continue;
            const step = Number.isInteger(raw.step) && raw.step >= 0 ? raw.step : 0;
            if (step >= this.resultWriteRetryDelaysMs.length) continue;
            if (this.pendingResultRetries.has(raw.callId)) continue;
            this.pendingResultRetries.set(raw.callId, {
                status: raw.status,
                result: raw.result ?? null,
                errorMessage: typeof raw.errorMessage === 'string' ? raw.errorMessage : null,
                expectedStatus: typeof raw.expectedStatus === 'string' ? raw.expectedStatus : undefined,
                step,
                generation: this.authGeneration,
                timer: undefined as unknown as NodeJS.Timeout,
            });
            restored++;
        }
        if (restored > 0) {
            console.log(`[DEBUG] Restored ${restored} journaled result-write retr${restored === 1 ? 'y' : 'ies'} from previous process`);
        }
    }

    /**
     * Reachable means all of it is true at once: the private channel is
     * joined, the join's status write landed, and the local executor answers.
     * The server needs the first two before it will dispatch, and a healthy
     * channel on a device whose executor is dead is the false-online state
     * issue #4 was opened for. Presence is not part of it. Gates the heartbeat
     * and `status`.
     */
    private isReachable(): boolean {
        return this.channel?.state === 'joined'
            && this.channelReady
            && this.localExecutorProbe();
    }

    /** A reconnect starts recovery. The database claim works independently of either transport. */
    private canRecoverPendingCalls(): boolean {
        return !this.shuttingDown && !this.sessionLost && !this.handlingSignedOut && this.localExecutorProbe();
    }

    /**
     * Set `status` from actual reachability. `status` is transport-agnostic (the
     * server filters on it), so it must not follow one channel's health — the
     * private channel's error path re-fires on every rejoin and would oscillate
     * the row against the heartbeat. Same predicate as the heartbeat gate.
     *
     * Every transition belongs here rather than calling setOnlineStatus(), which
     * is the write and not the decision. Public so the device can route its
     * recovery transition through the predicate too.
     */
    /** Resolves with whether the row actually took the write. */
    syncReachabilityStatus(): Promise<boolean> {
        return this.queueStatusWrite(this.isReachable() ? 'online' : 'offline');
    }

    /**
     * Serialize the status writes, the heartbeat's included. They fire from
     * un-awaited callbacks, and inside recreateChannel() a teardown's 'offline'
     * and the fresh join's 'online' land ~100-300ms apart — unordered, 'offline'
     * can win and leave a healthy device undispatchable until the next heartbeat.
     *
     * Not the single writer: registerDevice and setOffline's subprocess write
     * status directly, so this is not total ordering.
     */
    private queueStatusWrite(status: 'online' | 'offline'): Promise<boolean> {
        // After teardown begins, setOffline() owns the final status write.
        if (this.shuttingDown) {
            console.debug(`[DEBUG] Status write '${status}' suppressed — teardown in progress`);
            return Promise.resolve(false);
        }
        // The chain only sequences the writes; whether one landed goes back
        // to whoever asked, so readiness can depend on it.
        const write = this.statusWriteChain
            .then(() => (this.deviceId ? this.setOnlineStatus(this.deviceId, status) : false))
            .catch((e: any) => {
                console.error('[DEBUG] Status write failed:', e?.message);
                return false;
            });
        this.statusWriteChain = write.then(() => undefined);
        return write;
    }

    async updateHeartbeat() {
        if (!this.client || (this.ownershipGuard && !(await this.ownsInstance()))) return;
        // This write asserts status:'online' too, so it MUST respect the
        // shutdown gate — otherwise a heartbeat firing (or in flight) as SIGINT
        // lands can be applied after setOffline()'s subprocess write and leave
        // an exited process marked online with a fresh last_seen, which the
        // sweep then cannot age out for its full window.
        if (this.shuttingDown) {
            console.debug('[DEBUG] Skipping heartbeat write — shutting down');
            return;
        }
        // Skip the write entirely when no transport is up. Bumping last_seen
        // on a deaf device would keep its row perpetually young, so the
        // server's staleness sweep could never age it out and correct a
        // stale 'online' — and that row is what dispatch reads. Staying
        // silent lets the sweep do its job.
        if (!this.isReachable()) {
            console.debug('[DEBUG] Skipping heartbeat write — no transport joined; letting the row age out');
            return;
        }
        // Queued, so a drop's 'offline' queued after it always lands last.
        // setOnlineStatus also refreshes last_seen and reports a failed write.
        await this.queueStatusWrite('online');
    }

    startHeartbeat(deviceId: string) {
        console.debug('[DEBUG] Starting heartbeat for device:', deviceId);
        this.realtimeHealth.setDevice(deviceId);
        this.realtimeHealth.start();
        this.connectionCheckInterval = setInterval(() => {
            this.checkConnectionHealth();
        }, 10000);

        // Bookkeeping last_seen write. A fixed interval, so a slow write never
        // pushes the next one past the dashboard's freshness window.
        this.heartbeatInterval = setInterval(() => {
            this.updateHeartbeat().catch(() => { /* logged inside */ });
        }, HEARTBEAT_INTERVAL_MS);
        this.startTokenRefresh();
        this.startPendingSweep();
        console.debug(`[DEBUG] Heartbeat started - connectionCheck: 10s, last_seen: ${HEARTBEAT_INTERVAL_MS}ms, tokenRefresh: ${TOKEN_REFRESH_INTERVAL_MS}ms`);
    }

    private async refreshTokenNow(): Promise<void> {
        if (!this.client || this.shuttingDown) return;
        try {
            const { error } = await this.client.auth.refreshSession();
            if (error) {
                console.error('[DEBUG] Manual token refresh failed:', error.message);
                await captureRemote('remote_channel_token_refresh_error', { error });
            } else {
                console.debug('[DEBUG] Manual token refresh ok');
            }
        } catch (error: any) {
            console.error('[DEBUG] Manual token refresh threw:', error?.message);
            await captureRemote('remote_channel_token_refresh_error', { error });
        }
    }

    private startTokenRefresh(): void {
        if (this.tokenRefreshInterval) return; // already running
        this.tokenRefreshInterval = setInterval(() => {
            this.refreshTokenNow().catch(() => { /* logged inside */ });
        }, TOKEN_REFRESH_INTERVAL_MS);
    }

    private stopTokenRefresh(): void {
        if (this.tokenRefreshInterval) {
            clearInterval(this.tokenRefreshInterval);
            this.tokenRefreshInterval = null;
        }
    }

    stopHeartbeat() {
        if (this.heartbeatInterval) {
            clearInterval(this.heartbeatInterval);
            this.heartbeatInterval = null;
        }
        if (this.connectionCheckInterval) {
            clearInterval(this.connectionCheckInterval);
            this.connectionCheckInterval = null;
        }
        this.stopTokenRefresh();
        this.stopPendingSweep();
    }

    /**
     * Missed doorbells are otherwise recovered only when the channel next
     * becomes ready. Scan periodically while joined so a call stranded during a
     * short socket gap is claimed without waiting for another reconnect.
     */
    private startPendingSweep(): void {
        if (this.pendingSweepInterval) return;
        this.pendingSweepInterval = setInterval(() => {
            this.sweepPendingCalls().catch(() => { /* logged inside */ });
        }, PENDING_SWEEP_INTERVAL_MS);
        this.pendingSweepInterval.unref?.();
    }

    private stopPendingSweep(): void {
        if (this.pendingSweepInterval) {
            clearInterval(this.pendingSweepInterval);
            this.pendingSweepInterval = null;
        }
    }

    /**
     * One scan at a time; skipped unless the channel is joined and ready.
     *
     * The slot is held until the scan settles, not released early at the
     * deadline. At the deadline the scan's request is aborted, so a stalled
     * query cannot pile up one hung operation per tick, and a late response
     * cannot claim or dispatch after the deadline.
     */
    private async sweepPendingCalls(): Promise<void> {
        if (this.pendingSweepInFlight || !this.channelReady || !this.canRecoverPendingCalls()) return;
        this.pendingSweepInFlight = true;
        const controller = new AbortController();
        const deadline = setTimeout(() => {
            console.error(`[DEBUG] Pending sweep exceeded ${this.pendingSweepDeadlineMs} ms; aborting the scan`);
            controller.abort();
        }, this.pendingSweepDeadlineMs);
        try {
            await this.recoverPendingCalls('after periodic sweep', controller.signal);
        } finally {
            clearTimeout(deadline);
            this.pendingSweepInFlight = false;
        }
    }

    /** @returns whether the row actually took the write. */
    async setOnlineStatus(deviceId: string, status: 'online' | 'offline'): Promise<boolean> {
        if (!this.client || (this.ownershipGuard && !(await this.ownsInstance()))) return false;

        // Only log if status changed
        if (this.lastDeviceStatus !== status) {
            console.log(`🔌 Device marked as ${status}`);
            this.lastDeviceStatus = status;
        }

        const { error } = await this.client
            .from('mcp_devices')
            .update({ status: status, last_seen: 'now' })
            .eq('id', deviceId)
            .abortSignal(this.deviceRowWriteSignal());

        if (error) {
            console.error(`[DEBUG] Failed to set status ${status}:`, error.message);
            if (status == "online") {
                console.error('Failed to update device status:', error.message);
            }
            await captureRemote('remote_channel_status_update_error', { error, status });
            return false;
        } else {
            console.debug(`[DEBUG] Device status set to ${status}`);
        }

        return true;

        // console.log(status === 'online' ? `🔌 Device marked as ${status}` : `❌ Device marked as ${status}`);
    }

    async setOffline(deviceId: string | undefined) {
        if (!deviceId || !this.client) {
            console.debug('[DEBUG] setOffline() skipped - no deviceId or client');
            return;
        }
        if (this.ownershipGuard && !(await this.ownsInstance())) {
            console.debug('[DEBUG] setOffline() skipped - profile ownership lost');
            return;
        }

        console.debug('[DEBUG] setOffline() initiating blocking update for device:', deviceId);

        try {
            // Session for the subprocess — bounded, with a cached fallback.
            // getSession() is not a cheap read: it takes a lock (10s acquire
            // timeout) and refreshes when the token is within ~90s of expiry,
            // POSTing /token with its own ~30s retry budget. On a just-woken
            // machine that outlasts device.ts's 5s force-exit, and then spawnSync
            // never runs and the offline write is lost. The subprocess refreshes
            // an expired access_token itself, so a stale one is fine.
            const live = await Promise.race([
                this.client.auth.getSession().then((r) => r.data?.session ?? null),
                this.sleep(OFFLINE_SESSION_TIMEOUT_MS).then(() => null),
            ]).catch(() => null);
            const session = live ?? this.lastKnownSession;
            if (this.ownershipGuard && !(await this.ownsInstance())) return;

            if (!session?.access_token) {
                console.error('❌ No valid session for offline update');
                console.debug('[DEBUG] Session data missing or invalid');
                return;
            }
            if (!live) {
                console.debug('[DEBUG] getSession() slow/failed — using last known session tokens');
            }

            // Get Supabase config from client
            const supabaseUrl = (this.client as any).supabaseUrl;
            const supabaseKey = (this.client as any).supabaseKey;

            if (!supabaseUrl || !supabaseKey) {
                console.error('❌ Missing Supabase configuration');
                console.debug('[DEBUG] supabaseUrl or supabaseKey is missing');
                return;
            }

            // Use spawnSync to run the blocking update script
            const { spawnSync } = await import('child_process');
            const { fileURLToPath } = await import('url');
            const path = await import('path');

            // Get the script path relative to this file
            const __filename = fileURLToPath(import.meta.url);
            const __dirname = path.dirname(__filename);
            const scriptPath = path.join(__dirname, 'scripts', 'blocking-offline-update.js');

            console.debug('[DEBUG] Spawning blocking update script:', scriptPath);
            console.debug('[DEBUG] Using node executable:', process.execPath);

            // The node running this device, by its full path: a bare 'node' is
            // looked up in the working folder first on Windows
            const result = spawnSync(process.execPath, [
                scriptPath,
                deviceId,
                supabaseUrl,
                supabaseKey,
                session.access_token,
                // A lost session's refresh token already failed to refresh;
                // presenting it again can trip GoTrue's reuse detection.
                this.sessionLost ? '' : session.refresh_token || ''
            ], {
                timeout: 3000,
                stdio: 'pipe', // Capture output to prevent blocking
                encoding: 'utf-8'
            });

            console.debug('[DEBUG] spawnSync completed, exit code:', result.status, 'signal:', result.signal);

            // Log subprocess output (with encoding:'utf-8', these are already strings)
            if (result.stdout && result.stdout.trim()) {
                console.log(result.stdout.trim());
            }
            if (result.stderr && result.stderr.trim()) {
                console.error(result.stderr.trim());
            }

            // Handle exit codes
            if (result.error) {
                console.error('❌ Failed to spawn update process:', result.error.message);
                console.debug('[DEBUG] spawn error:', result.error);
            } else if (result.status === 0) {
                console.log('✓ Device marked as offline (blocking)');
            } else if (result.status === 2) {
                console.warn('⚠️ Device offline update timed out');
            } else if (result.signal) {
                console.error(`❌ Update process killed by signal: ${result.signal}`);
            } else {
                console.error(`❌ Update process failed with exit code: ${result.status}`);
            }

        } catch (error: any) {
            console.error('❌ Error in blocking offline update:', error.message);
            console.debug('[DEBUG] setOffline() error stack:', error.stack);
            await captureRemote('remote_channel_offline_update_error', { error });
        }
    }

    async unsubscribe() {
        this.realtimeHealth.stop();
        // setOffline()'s durable write is the final word on `status` from here,
        // so stop the heartbeat and the channel callbacks from racing it. The
        // races that matter: a heartbeat tick firing as the signal arrives, and
        // SIGINT during recreateChannel()'s backoff, where the later join's
        // SUBSCRIBED would queue 'online' after the durable write.
        this.shuttingDown = true;
        this.removeMqttRolloutListener?.();
        this.removeMqttRolloutListener = null;
        this.authGeneration++;
        // Let shutdown continue while the MQTT queue finishes its current operation.
        void this.updateMqttTransport(false);
        // Budget against device.ts's 5s force-exit, worst case:
        //   250 drain + 2x300 leave + 500 session + 3000 spawnSync = 4350ms.
        // In practice only the untrack bound binds — removeChannel/unsubscribe
        // set state='leaving' first, so their leave push resolves inline.
        const LEAVE_BOUND_MS = 300;
        // Drain queued status writes, the heartbeat's included; the gate above
        // stops any new one.
        await Promise.race([this.statusWriteChain, this.sleep(250)]);
        if (this.channel) {
            // Leave presence on the graceful path (socket close covers the abrupt
            // one). Bounded: a half-open socket still reports 'joined', so the
            // push just buffers and would settle via realtime-js's 10s timeout.
            try {
                await Promise.race([
                    this.channel.untrack(),
                    this.sleep(LEAVE_BOUND_MS),
                ]);
                console.debug('[DEBUG] Presence untrack attempted (bounded)');
            } catch { /* best effort */ }
            // Bounded as insurance; unsubscribe() resolves inline in practice.
            await Promise.race([this.channel.unsubscribe(), this.sleep(LEAVE_BOUND_MS)]);
            this.channel = null;
            console.log('✓ Unsubscribed from tool call channel');
        }
    }
}
