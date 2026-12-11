const axios = require('axios');
const { db, dbGet, dbRun } = require('./db_helpers');
const { upsertIncidentFromPayload } = require('./incident_service');

const ENGINE_URL = (process.env.HEALTH_ENGINE_URL || process.env.ENGINE_URL || 'http://localhost:8000').replace(/\/+$/, '');
const POLL_INTERVAL_MS = 5000;
const BASELINE_REFRESH_MS = 30000;
const PAGE_LIMIT = 500;
const DEFAULT_ASTRONAUTS = ['ASTRO_01', 'ASTRO_02', 'ASTRO_03', 'ASTRO_04'];

const ALLOWED_EVENTS = new Set([
    'HEALTH_REVIEW_REQUIRED',
    'HEALTH_EVENT_ESCALATED',
    'HEALTH_EVENT_RESOLVED'
]);

let timer = null;
let polling = false;
let lastEngineErrorLogAt = 0;
const lastBaselineFetchAt = new Map();
const tickCursors = new Map();

function logEngineWarning(label, err) {
    if (Date.now() - lastEngineErrorLogAt > 60000) {
        lastEngineErrorLogAt = Date.now();
        console.warn(`[Engine Sync] ${label}:`, err.response?.data || err.message);
    }
}

async function saveProgress(instanceId, sequence, event) {
    if (event) {
        await dbRun(
            `INSERT OR IGNORE INTO engine_event_receipts
             (emission_id, engine_instance_id, sequence, event_id, event_type, processed_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [
                event.emission_id,
                instanceId,
                event.sequence,
                event.event_id,
                event.event_type,
                new Date().toISOString()
            ]
        );
    }

    await dbRun(
        `INSERT INTO engine_sync_state
         (id, engine_instance_id, next_since_seq, updated_at)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
            engine_instance_id = excluded.engine_instance_id,
            next_since_seq = excluded.next_since_seq,
            updated_at = excluded.updated_at`,
        [instanceId, sequence, new Date().toISOString()]
    );
}

async function bootstrapEventFeed() {
    let state = await dbGet(
        'SELECT engine_instance_id, next_since_seq FROM engine_sync_state WHERE id = 1'
    );

    if (state) {
        console.log(
            `[Engine Sync] Resuming instance ${state.engine_instance_id} at sequence ${state.next_since_seq}`
        );
        return state;
    }

    const response = await axios.get(`${ENGINE_URL}/api/v1/events/feed`, {
        params: { since_seq: 0, limit: 1 },
        timeout: 8000
    });

    const feed = response.data || {};
    if (!feed.engine_instance_id || !Number.isInteger(feed.last_sequence)) {
        throw new Error('Invalid Engine Feed response during bootstrap');
    }

    await dbRun(
        `INSERT OR IGNORE INTO engine_sync_state
         (id, engine_instance_id, next_since_seq, updated_at)
         VALUES (1, ?, ?, ?)`,
        [feed.engine_instance_id, feed.last_sequence, new Date().toISOString()]
    );

    state = await dbGet(
        'SELECT engine_instance_id, next_since_seq FROM engine_sync_state WHERE id = 1'
    );

    console.log(
        `[Engine Sync] Initial cursor set to ${state.next_since_seq} for instance ${state.engine_instance_id}`
    );

    return state;
}

function validateEvent(event, instanceId) {
    if (!event || typeof event !== 'object') {
        throw new Error('Feed contains an invalid event');
    }

    if (!ALLOWED_EVENTS.has(event.event_type)) {
        throw new Error(`Unsupported event type: ${event.event_type}`);
    }

    if (
        !event.event_id ||
        !event.emission_id ||
        !event.astronaut_id ||
        !event.engine_instance_id ||
        event.engine_instance_id !== instanceId ||
        !Number.isInteger(event.sequence) ||
        event.sequence < 1 ||
        !event.event ||
        !event.event.severity
    ) {
        throw new Error(`Invalid event envelope at sequence ${event.sequence}`);
    }
}

async function processEvent(event, instanceId) {
    validateEvent(event, instanceId);

    const receipt = await dbGet(
        'SELECT emission_id FROM engine_event_receipts WHERE engine_instance_id = ? AND emission_id = ?',
        [instanceId, event.emission_id]
    );

    if (!receipt) {
        const result = await upsertIncidentFromPayload(event);
        console.log(
            `[Engine Sync] Processed ${event.event_type}: ${event.event_id} -> ${result.incident.incident_id} (seq ${event.sequence})`
        );
    }

    await saveProgress(instanceId, event.sequence, event);
}

async function pollEventFeed() {
    let state = await dbGet(
        'SELECT engine_instance_id, next_since_seq FROM engine_sync_state WHERE id = 1'
    );

    if (!state) {
        state = await bootstrapEventFeed();
    }

    const response = await axios.get(`${ENGINE_URL}/api/v1/events/feed`, {
        params: {
            since_seq: state.next_since_seq,
            engine_instance_id: state.engine_instance_id,
            limit: PAGE_LIMIT
        },
        timeout: 8000
    });

    const feed = response.data || {};
    if (!feed.engine_instance_id || !Array.isArray(feed.events)) {
        throw new Error('Invalid Engine Feed response');
    }

    if (feed.instance_changed || feed.engine_instance_id !== state.engine_instance_id) {
        console.warn(`[Engine Sync] Engine instance changed to ${feed.engine_instance_id}; restarting cursor`);
        await saveProgress(feed.engine_instance_id, 0, null);
    }

    for (const event of feed.events) {
        await processEvent(event, feed.engine_instance_id);
    }

    if (feed.events.length === 0 || !feed.has_more) {
        const latest = await dbGet(
            'SELECT engine_instance_id, next_since_seq FROM engine_sync_state WHERE id = 1'
        );

        if (
            latest &&
            latest.engine_instance_id === feed.engine_instance_id &&
            Number.isInteger(feed.next_since_seq) &&
            feed.next_since_seq > latest.next_since_seq
        ) {
            await saveProgress(feed.engine_instance_id, feed.next_since_seq, null);
        }
    }
}

function insertVitalsBatch(astronautId, ticks) {
    if (!ticks.length) return Promise.resolve();

    const now = new Date().toISOString();
    return new Promise((resolve, reject) => {
        db.serialize(() => {
            db.run('BEGIN IMMEDIATE', (beginErr) => {
                if (beginErr) return reject(beginErr);

                const stmt = db.prepare(
                    `INSERT OR IGNORE INTO vitals_history
                     (astronaut_id, tick_seq, run, timestamp, heart_rate, spo2, skin_temp, hrv, respiratory_rate,
                      sleep_hours, activity_state, is_corrupted, corruption_reason, anomaly_score, is_anomaly,
                      trigger_alert, zscores_json, expected_json, intelligence_json, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
                );

                for (const tick of ticks) {
                    const vitals = tick.vitals || {};
                    const intel = tick.intelligence || {};
                    const dq = tick.data_quality || {};
                    const isAnomaly = (
                        intel.hybrid_anomaly ||
                        intel.stat_anomaly ||
                        intel.ml_anomaly ||
                        intel.trend_drift ||
                        tick.trigger_alert
                    ) ? 1 : 0;

                    stmt.run(
                        astronautId,
                        Number.isInteger(tick.tick_seq) ? tick.tick_seq : null,
                        Number.isInteger(tick.run) ? tick.run : 1,
                        tick.timestamp || now,
                        vitals.heart_rate_bpm ?? null,
                        vitals.spo2_pct ?? null,
                        vitals.skin_temp_c ?? null,
                        vitals.hrv_ms ?? null,
                        vitals.resp_rate_bpm ?? null,
                        vitals.sleep_hours ?? null,
                        tick.activity_state || null,
                        dq.is_corrupted ? 1 : 0,
                        dq.corruption_reason || null,
                        intel.anomaly_score ?? 0,
                        isAnomaly,
                        tick.trigger_alert ? 1 : 0,
                        JSON.stringify(tick.zscores || {}),
                        JSON.stringify(tick.expected_now || {}),
                        JSON.stringify(intel),
                        now
                    );
                }

                stmt.finalize((finErr) => {
                    if (finErr) {
                        return db.run('ROLLBACK', () => reject(finErr));
                    }
                    db.run('COMMIT', (commitErr) => {
                        if (commitErr) {
                            return db.run('ROLLBACK', () => reject(commitErr));
                        }
                        resolve();
                    });
                });
            });
        });
    });
}

async function syncAstronautVitalsAndBaseline(astronautId) {
    let cursor = tickCursors.get(astronautId);
    if (cursor === undefined) {
        const row = await dbGet(
            'SELECT COALESCE(MAX(tick_seq), 0) AS max_seq FROM vitals_history WHERE astronaut_id = ?',
            [astronautId]
        );
        cursor = row?.max_seq || 0;
        tickCursors.set(astronautId, cursor);
    }

    const tickRes = await axios.get(`${ENGINE_URL}/api/v1/live/ticks`, {
        params: {
            astronaut_id: astronautId,
            since_seq: cursor,
            limit: PAGE_LIMIT
        },
        timeout: 8000
    });

    const data = tickRes.data || {};
    const ticks = Array.isArray(data.ticks) ? data.ticks : [];
    if (ticks.length > 0) {
        // Keep up to latest 250 ticks on initial backfill to keep first sync fast
        const slice = cursor === 0 && ticks.length > 250 ? ticks.slice(-250) : ticks;
        await insertVitalsBatch(astronautId, slice);
    }

    if (Number.isInteger(data.next_since_seq) && data.next_since_seq >= cursor) {
        tickCursors.set(astronautId, data.next_since_seq);
    }

    const lastFetch = lastBaselineFetchAt.get(astronautId) || 0;
    if (Date.now() - lastFetch >= BASELINE_REFRESH_MS) {
        const reportRes = await axios.get(`${ENGINE_URL}/api/v1/report`, {
            params: { astronaut_id: astronautId },
            timeout: 8000
        });
        const baseline = reportRes.data?.baseline;
        if (baseline && baseline.metrics) {
            const now = new Date().toISOString();
            await dbRun(
                `INSERT INTO astronaut_baselines
                 (astronaut_id, calibration_samples, calibration_hours, calibration_ends,
                  use_circadian, sleep_baseline_hours, trend_thresholds_json, metrics_json, baseline_json, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(astronaut_id) DO UPDATE SET
                    calibration_samples = excluded.calibration_samples,
                    calibration_hours = excluded.calibration_hours,
                    calibration_ends = excluded.calibration_ends,
                    use_circadian = excluded.use_circadian,
                    sleep_baseline_hours = excluded.sleep_baseline_hours,
                    trend_thresholds_json = excluded.trend_thresholds_json,
                    metrics_json = excluded.metrics_json,
                    baseline_json = excluded.baseline_json,
                    updated_at = excluded.updated_at`,
                [
                    astronautId,
                    baseline.calibration_samples ?? null,
                    baseline.calibration_hours ?? null,
                    baseline.calibration_ends ?? null,
                    baseline.use_circadian ? 1 : 0,
                    baseline.sleep_baseline_hours ?? null,
                    JSON.stringify(baseline.trend_thresholds || {}),
                    JSON.stringify(baseline.metrics || {}),
                    JSON.stringify(baseline),
                    now
                ]
            );
            lastBaselineFetchAt.set(astronautId, Date.now());
        }
    }
}

async function discoverAstronauts() {
    try {
        const res = await axios.get(`${ENGINE_URL}/api/v1/astronauts`, { timeout: 5000 });
        if (Array.isArray(res.data)) {
            const ids = res.data.map((item) => item.astronaut_id).filter(Boolean);
            if (ids.length) return ids;
        } else if (res.data && Array.isArray(res.data.astronauts)) {
            const ids = res.data.astronauts.map((item) => item.astronaut_id || item).filter(Boolean);
            if (ids.length) return ids;
        }
    } catch {
        // Fallback to default astronauts if list endpoint fails
    }
    return DEFAULT_ASTRONAUTS;
}

async function pollOnce() {
    if (polling) return;
    polling = true;

    try {
        await pollEventFeed();

        const astronautIds = await discoverAstronauts();
        for (const astronautId of astronautIds) {
            await syncAstronautVitalsAndBaseline(astronautId);
        }
    } catch (err) {
        logEngineWarning('Engine unreachable or poll deferred (SQLite fallback active)', err);
    } finally {
        polling = false;
    }
}

function startEngineSyncWorker() {
    if (timer) return;

    console.log('[Engine Sync] Worker starting (events + vitals + baselines)...');
    pollOnce();

    timer = setInterval(pollOnce, POLL_INTERVAL_MS);
    if (typeof timer.unref === 'function') timer.unref();
}

module.exports = {
    startEngineSyncWorker,
    pollOnce
};
