const express = require('express');
const router = express.Router();
const db = require('../db');
const { dbGet, dbAll, dbRun } = require('../db_helpers');
const {
    requireApiKey,
    requireAuth,
    requireRole,
    requireAuthOrApiKey,
    requireRoleOrApiKey,
    requireAstronautAccessOrApiKey
} = require('../middleware/auth');
const {
    ensureSyncState,
    enqueueOutbox,
    getSyncStatus,
    processOutboxSync,
    setConnectionMode
} = require('../sync_service');
const {
    recordTimelineMilestone,
    getIncidentTimeline,
    upsertIncidentFromPayload
} = require('../incident_service');
const { ensureRecommendedActionsForIncident } = require('../protocols_dictionary');
const { generateOfflineReport, getLatestOfflineReport } = require('../report_generator');

const axios = require('axios');

const ML_SERVICE_URL = process.env.ML_SERVICE_URL || 'http://localhost:8000';
const crypto = require('crypto');


// ---------------------------------------------------------------------------
// Doctor routes are already protected by the session cookie + requireRole('doctor','admin').
// The old "local access only" IP check made every doctor endpoint answer 403 as soon as the
// dashboard was served from another host (Vercel -> Railway/VPS), because the request then
// comes from the public internet, not from 127.0.0.1. It is now OPT-IN:
//   DOCTOR_LOCAL_ONLY=true   -> only accept the TCP peer 127.0.0.1 / ::1 (single-machine demo behind nginx)
// ---------------------------------------------------------------------------
const DOCTOR_LOCAL_ONLY = String(process.env.DOCTOR_LOCAL_ONLY || '').toLowerCase() === 'true';
const LOCAL_ADDRESSES = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

function doctorLocalGuard(req, res, next) {
    if (!DOCTOR_LOCAL_ONLY) return next();
    const peer = req.socket?.remoteAddress || '';
    if (LOCAL_ADDRESSES.includes(peer)) return next();
    return res.status(403).json({ success: false, accepted: false, error: 'Local access only' });
}

// Deliver queued health alerts to n8n every 30 seconds.
let healthAlertDispatchRunning = false;

function dispatchPendingHealthAlerts() {
    const webhookUrl = process.env.HEALTH_ALERT_WEBHOOK_URL;
    if (!webhookUrl || healthAlertDispatchRunning) return;

    healthAlertDispatchRunning = true;
    db.all(
        'SELECT event_id, payload_json FROM health_alert_outbox WHERE delivered_at IS NULL ORDER BY id LIMIT 50',
        [],
        async (err, rows) => {
            if (err) {
                console.error('[Health Alert] Queue read error:', err.message);
                healthAlertDispatchRunning = false;
                return;
            }

            try {
                for (const row of rows) {
                    try {
                        const response = await axios.post(webhookUrl, JSON.parse(row.payload_json), {
                            headers: {
                                'Content-Type': 'application/json',
                                'x-api-key': process.env.API_KEY || ''
                            },
                            timeout: 10000
                        });

                        if (!response.data || response.data.accepted !== true || response.data.event_id !== row.event_id) {
                            throw new Error('Invalid n8n acknowledgement: accepted/event_id mismatch');
                        }

                        await new Promise((resolve, reject) => {
                            db.run(
                                'UPDATE health_alert_outbox SET delivered_at = ? WHERE event_id = ?',
                                [new Date().toISOString(), row.event_id],
                                err => err ? reject(err) : resolve()
                            );
                        });
                        console.log('[Health Alert] Delivered:', row.event_id);
                    } catch (sendError) {
                        console.error('[Health Alert] Delivery failed:', row.event_id, {
                            status: sendError.response?.status || null,
                            response: sendError.response?.data || null,
                            message: sendError.message
                        });
                    }
                }
            } finally {
                healthAlertDispatchRunning = false;
            }
        }
    );
}

const healthAlertDispatchTimer = setInterval(dispatchPendingHealthAlerts, 30000);
if (healthAlertDispatchTimer.unref) healthAlertDispatchTimer.unref();

// Trigger anomaly simulation
router.post('/simulation/trigger-anomaly', requireRole('admin'), async (req, res) => {
    try {
        const response = await axios.post(
            `${ML_SERVICE_URL}/simulation/trigger-anomaly`
        );

        res.json(response.data);

    } catch (error) {
        console.error('Anomaly trigger error:', error.message);

        res.status(503).json({
            success: false,
            error: 'ML Service is unavailable'
        });
    }
});



















// Send Emergency Message (Astronaut -> Doctor)
router.post('/emergency/send', requireRole('astronaut'), (req, res) => {
    const { content } = req.body;
    const timestamp = new Date().toISOString();
    const astronautId = req.session.user.astronaut_id;

    const sql = `INSERT INTO messages (sender_role, receiver_role, content, timestamp, status, astronaut_id) VALUES (?, ?, ?, ?, ?, ?)`;
    db.run(sql, ['Astronaut', 'Doctor', content, timestamp, 'sent', astronautId], function (err) {
        if (err) return res.status(500).json({ error: err.message });

        // Emit socket event if needed (handled in server.js usually, but we can just save here)
        res.json({ id: this.lastID, status: 'sent' });
    });
});

// Send Precaution (Doctor -> Astronaut)
router.post('/precaution/send', requireRole('doctor', 'admin'), (req, res) => {
    const { content } = req.body;
    const timestamp = new Date().toISOString();
    const astronautId = req.body.astronaut_id;
    if (!/^ASTRO_0[1-4]$/.test(astronautId || '')) {
        return res.status(400).json({ error: 'Valid astronaut_id is required' });
    }

    const sql = `INSERT INTO messages (sender_role, receiver_role, content, timestamp, status, astronaut_id) VALUES (?, ?, ?, ?, ?, ?)`;
    db.run(sql, ['Doctor', 'Astronaut', content, timestamp, 'sent', astronautId], function (err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ id: this.lastID, status: 'sent' });
    });
});

// Get Message History
router.delete('/messages/clear', requireRole('doctor', 'admin'), (req, res) => {
    db.run('DELETE FROM messages', [], function (err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ success: true, deleted: this.changes });
    });
});
router.get('/messages/history', requireAuth, (req, res) => {
    const isAstronaut = req.session.user.role === 'astronaut';
    const sql = isAstronaut
        ? `SELECT * FROM messages WHERE astronaut_id = ? ORDER BY timestamp DESC LIMIT 50`
        : `SELECT * FROM messages ORDER BY timestamp DESC LIMIT 50`;
    const params = isAstronaut ? [req.session.user.astronaut_id] : [];
    db.all(sql, params, (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows);
    });
});

// Resolve Emergency
router.post('/emergency/resolve', requireRole('doctor', 'admin'), (req, res) => {
    const { message_id } = req.body;
    const sql = `UPDATE messages SET status = 'resolved' WHERE id = ?`;
    db.run(sql, [message_id], function (err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ status: 'resolved' });
    });
});

// Get Vitals History
router.get('/vitals/history', requireAuth, (req, res) => {
    if (req.session.user.role === 'astronaut') return res.json([]);
    const limit = req.query.limit || 100;
    const sql = `SELECT * FROM vitals_log ORDER BY timestamp DESC LIMIT ?`;
    db.all(sql, [limit], (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        // Return in ascending order for charts
        res.json(rows.reverse());
    });
});



// --- Task Routes ---

// Get All Tasks
router.get('/tasks', requireAuth, (req, res) => {
    const sql = `SELECT * FROM tasks ORDER BY id ASC`;
    db.all(sql, [], (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows.map(t => ({ ...t, completed: !!t.completed })));
    });
});

// Add Task
router.post('/tasks', requireAuth, (req, res) => {
    const { text, type } = req.body;
    const timestamp = new Date().toISOString();
    const taskType = type || 'personal';
    const sql = `INSERT INTO tasks (text, completed, timestamp, type) VALUES (?, 0, ?, ?)`;
    db.run(sql, [text, timestamp, taskType], function (err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ id: this.lastID, text, completed: false, timestamp, type: taskType });
    });
});

// Toggle Task Completion
router.put('/tasks/:id', requireAuth, (req, res) => {
    const { completed } = req.body;
    const sql = `UPDATE tasks SET completed = ? WHERE id = ?`;
    db.run(sql, [completed ? 1 : 0, req.params.id], function (err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ id: req.params.id, completed });
    });
});

// Delete Task
router.delete('/tasks/:id', requireAuth, (req, res) => {
    const sql = `DELETE FROM tasks WHERE id = ?`;
    db.run(sql, [req.params.id], function (err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ message: 'Deleted', id: req.params.id });
    });
});

// --- Health Engine & Local SQLite Telemetry / Baseline Read APIs ---
const HEALTH_ENGINE_URL = (process.env.HEALTH_ENGINE_URL || process.env.ENGINE_URL || 'http://localhost:8000').replace(/\/+$/, '');

function safeJsonParse(value, fallback = null) {
    if (!value) return fallback;
    if (typeof value === 'object') return value;
    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
}

router.get('/v1/vitals/history/:astronaut_id', requireAstronautAccessOrApiKey, async (req, res) => {
    const astronautId = req.params.astronaut_id;
    const limit = Math.min(1000, Math.max(1, Number.parseInt(req.query.limit, 10) || 120));

    try {
        const syncState = await ensureSyncState();
        let rows = await dbAll(
            `SELECT id, astronaut_id, tick_seq, run, timestamp, heart_rate, spo2, skin_temp,
                    hrv, respiratory_rate, sleep_hours, activity_state, is_corrupted,
                    corruption_reason, anomaly_score, is_anomaly, trigger_alert,
                    zscores_json, expected_json, intelligence_json
             FROM vitals_history
             WHERE astronaut_id = ?
             ORDER BY timestamp DESC, id DESC
             LIMIT ?`,
            [astronautId, limit]
        );

        let source = 'sqlite';

        if (rows.length === 0 && syncState.connection_mode === 'ONLINE') {
            try {
                const engRes = await axios.get(`${HEALTH_ENGINE_URL}/api/v1/live/ticks`, {
                    params: { astronaut_id: astronautId, since_seq: 0, limit },
                    timeout: 6000
                });
                const ticks = Array.isArray(engRes.data?.ticks) ? engRes.data.ticks.slice(-limit) : [];
                if (ticks.length > 0) {
                    source = 'health_engine_fallback';
                    const formatted = ticks.map((t) => ({
                        astronaut_id: astronautId,
                        tick_seq: t.tick_seq ?? null,
                        run: t.run ?? 1,
                        timestamp: t.timestamp,
                        heart_rate: t.vitals?.heart_rate_bpm ?? null,
                        spo2: t.vitals?.spo2_pct ?? null,
                        skin_temp: t.vitals?.skin_temp_c ?? null,
                        hrv: t.vitals?.hrv_ms ?? null,
                        respiratory_rate: t.vitals?.resp_rate_bpm ?? null,
                        sleep_hours: t.vitals?.sleep_hours ?? null,
                        activity_state: t.activity_state || null,
                        is_corrupted: Boolean(t.data_quality?.is_corrupted),
                        corruption_reason: t.data_quality?.corruption_reason || null,
                        anomaly_score: t.intelligence?.anomaly_score ?? 0,
                        is_anomaly: Boolean(
                            t.intelligence?.hybrid_anomaly ||
                            t.intelligence?.stat_anomaly ||
                            t.intelligence?.ml_anomaly ||
                            t.intelligence?.trend_drift ||
                            t.trigger_alert
                        ),
                        trigger_alert: Boolean(t.trigger_alert),
                        zscores: t.zscores || {},
                        expected_now: t.expected_now || {},
                        intelligence: t.intelligence || {}
                    }));
                    return res.json({
                        success: true,
                        astronaut_id: astronautId,
                        source,
                        connection_mode: syncState.connection_mode,
                        count: formatted.length,
                        readings: formatted
                    });
                }
            } catch {
                // Gracefully keep empty SQLite result when engine is unreachable
            }
        }

        const readings = rows.reverse().map((r) => ({
            id: r.id,
            astronaut_id: r.astronaut_id,
            tick_seq: r.tick_seq,
            run: r.run,
            timestamp: r.timestamp,
            heart_rate: r.heart_rate,
            spo2: r.spo2,
            skin_temp: r.skin_temp,
            hrv: r.hrv,
            respiratory_rate: r.respiratory_rate,
            sleep_hours: r.sleep_hours,
            activity_state: r.activity_state,
            is_corrupted: Boolean(r.is_corrupted),
            corruption_reason: r.corruption_reason,
            anomaly_score: r.anomaly_score,
            is_anomaly: Boolean(r.is_anomaly),
            trigger_alert: Boolean(r.trigger_alert),
            zscores: safeJsonParse(r.zscores_json, {}),
            expected_now: safeJsonParse(r.expected_json, {}),
            intelligence: safeJsonParse(r.intelligence_json, {})
        }));

        return res.json({
            success: true,
            astronaut_id: astronautId,
            source,
            connection_mode: syncState.connection_mode,
            count: readings.length,
            readings
        });
    } catch (error) {
        console.error('Vitals history error:', error.message);
        return res.status(500).json({ success: false, error: 'Failed to load vitals history' });
    }
});

router.get('/v1/astronauts/:astronaut_id/baseline', requireAstronautAccessOrApiKey, async (req, res) => {
    const astronautId = req.params.astronaut_id;

    try {
        const syncState = await ensureSyncState();
        const stored = await dbGet(
            'SELECT * FROM astronaut_baselines WHERE astronaut_id = ?',
            [astronautId]
        );

        if (stored) {
            return res.json({
                success: true,
                astronaut_id: astronautId,
                source: 'sqlite',
                connection_mode: syncState.connection_mode,
                updated_at: stored.updated_at,
                baseline: safeJsonParse(stored.baseline_json, {
                    astronaut_id: astronautId,
                    calibration_samples: stored.calibration_samples,
                    calibration_hours: stored.calibration_hours,
                    calibration_ends: stored.calibration_ends,
                    use_circadian: Boolean(stored.use_circadian),
                    sleep_baseline_hours: stored.sleep_baseline_hours,
                    trend_thresholds: safeJsonParse(stored.trend_thresholds_json, {}),
                    metrics: safeJsonParse(stored.metrics_json, {})
                })
            });
        }

        if (syncState.connection_mode === 'ONLINE') {
            try {
                const engRes = await axios.get(`${HEALTH_ENGINE_URL}/api/v1/report`, {
                    params: { astronaut_id: astronautId },
                    timeout: 6000
                });
                const baseline = engRes.data?.baseline || null;
                if (baseline && baseline.metrics) {
                    const now = new Date().toISOString();
                    await dbRun(
                        `INSERT OR REPLACE INTO astronaut_baselines
                         (astronaut_id, calibration_samples, calibration_hours, calibration_ends,
                          use_circadian, sleep_baseline_hours, trend_thresholds_json, metrics_json, baseline_json, updated_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
                    return res.json({
                        success: true,
                        astronaut_id: astronautId,
                        source: 'health_engine',
                        connection_mode: syncState.connection_mode,
                        updated_at: now,
                        baseline
                    });
                }
            } catch {
                // Gracefully fall through to offline response
            }
        }

        return res.json({
            success: true,
            astronaut_id: astronautId,
            source: 'sqlite',
            connection_mode: syncState.connection_mode,
            baseline: null
        });
    } catch (error) {
        console.error('Baseline fetch error:', error.message);
        return res.status(500).json({ success: false, error: 'Failed to load baseline' });
    }
});

router.get('/v1/report', requireAuthOrApiKey, async (req, res) => {
    const astronautId = req.query.astronaut_id || 'ASTRO_01';
    try {
        const syncState = await ensureSyncState();
        if (syncState.connection_mode === 'ONLINE') {
            try {
                const response = await axios.get(`${HEALTH_ENGINE_URL}/api/v1/report`, {
                    params: { astronaut_id: astronautId },
                    timeout: 8000
                });
                return res.json(response.data);
            } catch {
                // Fall back to SQLite snapshot below
            }
        }

        const storedBaseline = await dbGet(
            'SELECT baseline_json, updated_at FROM astronaut_baselines WHERE astronaut_id = ?',
            [astronautId]
        );
        const latestVitals = await dbGet(
            'SELECT * FROM vitals_history WHERE astronaut_id = ? ORDER BY timestamp DESC, id DESC LIMIT 1',
            [astronautId]
        );
        const recentIncidents = await dbAll(
            'SELECT incident_id, event_id, status, severity, engine_status, created_at FROM incidents WHERE astronaut_id = ? ORDER BY created_at DESC LIMIT 10',
            [astronautId]
        );

        return res.json({
            schema_version: '1.0',
            astronaut_id: astronautId,
            source: 'sqlite_offline_fallback',
            connection_mode: syncState.connection_mode,
            generated_at: new Date().toISOString(),
            latest_reading_at: latestVitals?.timestamp || null,
            baseline: safeJsonParse(storedBaseline?.baseline_json, null),
            latest_vitals: latestVitals || null,
            events: recentIncidents
        });
    } catch (error) {
        console.error('Health report fetch error:', error.message);
        return res.status(500).json({
            success: false,
            error: 'Health report failed'
        });
    }
});

router.get('/v1/events', requireAuthOrApiKey, async (req, res) => {
    try {
        const syncState = await ensureSyncState();
        if (syncState.connection_mode === 'ONLINE') {
            try {
                const params = {};
                if (req.query.astronaut_id) params.astronaut_id = req.query.astronaut_id;
                if (req.query.review_only !== undefined) params.review_only = req.query.review_only;

                const response = await axios.get(`${HEALTH_ENGINE_URL}/api/v1/events`, {
                    params,
                    timeout: 8000
                });
                return res.json(response.data);
            } catch {
                // Fall back to SQLite incidents below
            }
        }

        const astronautId = req.query.astronaut_id;
        const rows = astronautId
            ? await dbAll('SELECT * FROM incidents WHERE astronaut_id = ? ORDER BY created_at DESC LIMIT 50', [astronautId])
            : await dbAll('SELECT * FROM incidents ORDER BY created_at DESC LIMIT 50');

        return res.json({
            astronaut_id: astronautId || null,
            source: 'sqlite_offline_fallback',
            connection_mode: syncState.connection_mode,
            count: rows.length,
            events: rows
        });
    } catch (error) {
        console.error('Health events fetch error:', error.message);
        return res.status(500).json({
            success: false,
            error: 'Health events failed'
        });
    }
});


// WF01 local demo trigger - API key stays on backend
router.post('/doctor/workflows/wf01/test', requireRole('doctor', 'admin'), doctorLocalGuard, async (req, res) => {

    const astronautId = String(req.body?.astronaut_id || '').trim();
    if (!astronautId) {
        return res.status(400).json({ success: false, error: 'astronaut_id is required' });
    }

    const now = new Date().toISOString();
    const eventId = `WF01-DEMO-${Date.now()}`;

    const payload = {
        schema_version: '1.0',
        event_type: 'HEALTH_REVIEW_REQUIRED',
        event_id: eventId,
        astronaut_id: astronautId,
        emission_id: `EMIT-${eventId}`,
        engine_instance_id: 'ASTROHEALTH-DEMO',
        run: 1,
        sequence: Date.now(),
        emitted_at: now,
        created_at: now,
        timestamp: now,
        needs_human_review: true,
        anomaly_score: 0.85,
        severity: 'MEDIUM',
        explanation: 'Synthetic WF01 integration test - not real medical data.',
        event: {
            event_id: eventId,
            astronaut_id: astronautId,
            needs_human_review: true,
            severity: 'MEDIUM',
            anomaly_score: 0.85,
            explanation: 'Synthetic WF01 integration test.',
            timestamp: now,
            created_at: now
        }
    };

    try {
        const response = await axios.post(
            `http://127.0.0.1:${process.env.PORT || 4000}/api/v1/incidents/upsert`,
            payload,
            {
                headers: {
                    'Content-Type': 'application/json',
                    'x-api-key': process.env.API_KEY || ''
                },
                timeout: 15000
            }
        );

        return res.status(response.status).json({
            success: true,
            queued: true,
            event_id: eventId,
            incident_id: response.data?.incident_id,
            message: 'WF01 event accepted and queued for n8n delivery.'
        });
    } catch (error) {
        return res.status(error.response?.status || 502).json({
            success: false,
            error: error.response?.data?.error || error.message
        });
    }
});


// Register or update an incident received from the Health Engine / integration
router.post('/v1/incidents/upsert', requireApiKey, async (req, res) => {
    try {
        const result = await upsertIncidentFromPayload(req.body || {});
        const inc = result.incident;
        return res.status(result.isNew ? 201 : 200).json({
            success: true,
            duplicate: result.duplicate,
            incident_id: inc.incident_id,
            event_id: inc.event_id,
            astronaut_id: inc.astronaut_id,
            status: inc.status,
            engine_status: inc.engine_status,
            severity: inc.severity,
            event_type: inc.event_type,
            created_at: inc.created_at,
            updated_at: inc.updated_at,
            assigned_role: inc.assigned_role,
            source: inc.source
        });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            error: error.message
        });
    }
});

// Get incidents, optionally filtered by astronaut
router.get('/v1/incidents', requireApiKey, (req, res) => {
    const astronautId = req.query.astronaut_id;

    const sql = astronautId
        ? 'SELECT incident_id, event_id, astronaut_id, status, engine_status, severity, created_at, updated_at, assigned_role, source FROM incidents WHERE astronaut_id = ? ORDER BY created_at DESC'
        : 'SELECT incident_id, event_id, astronaut_id, status, engine_status, severity, created_at, updated_at, assigned_role, source FROM incidents ORDER BY created_at DESC';

    db.all(sql, astronautId ? [astronautId] : [], (err, rows) => {
        if (err) {
            return res.status(500).json({ error: err.message });
        }

        if (astronautId) {
            return res.json({
                astronaut_id: astronautId,
                incidents: rows
            });
        }

        return res.json({ incidents: rows });
    });
});


// --- Incident Actions API ---
const INCIDENT_ACTION_TRANSITIONS = {
    ACKNOWLEDGE: {
        from: ['PENDING_MEDICAL_REVIEW'],
        to: 'ACKNOWLEDGED',
        timelineMilestone: 'ACKNOWLEDGED',
        timelineColumn: 'acknowledged_at'
    },
    START_REVIEW: {
        from: ['ACKNOWLEDGED'],
        to: 'IN_REVIEW',
        timelineMilestone: 'APPROVED_OR_ESCALATED',
        timelineColumn: 'approved_or_escalated_at'
    },
    COMPLETE_REVIEW: {
        from: ['IN_REVIEW', 'ACKNOWLEDGED'],
        to: 'REVIEW_COMPLETED',
        timelineMilestone: 'CLOSED',
        timelineColumn: 'closed_at'
    }
};

function applyIncidentAction({ incidentId, action, actor, notes, requestId }) {
    const transition = INCIDENT_ACTION_TRANSITIONS[action];
    if (!transition) {
        return Promise.resolve({
            statusCode: 400,
            payload: {
                success: false,
                error: 'Invalid action',
                allowed_actions: Object.keys(INCIDENT_ACTION_TRANSITIONS)
            }
        });
    }

    if (!requestId) {
        return Promise.resolve({
            statusCode: 400,
            payload: {
                success: false,
                error: 'request_id is required for idempotency'
            }
        });
    }

    return new Promise((resolve) => {
        db.serialize(() => {
            db.run('BEGIN IMMEDIATE', (beginErr) => {
                if (beginErr) {
                    return resolve({ statusCode: 500, payload: { success: false, error: 'Could not start transaction' } });
                }

                const rollback = (statusCode, payload) => {
                    db.run('ROLLBACK', () => resolve({ statusCode, payload }));
                };

                db.get(
                    'SELECT * FROM incident_actions WHERE request_id = ?',
                    [requestId],
                    (actionErr, previousAction) => {
                        if (actionErr) return rollback(500, { success: false, error: actionErr.message });

                        if (previousAction) {
                            return rollback(409, {
                                success: false,
                                error: 'request_id already used',
                                previous_action: previousAction
                            });
                        }

                        db.get(
                            'SELECT * FROM incidents WHERE incident_id = ?',
                            [incidentId],
                            (incidentErr, incident) => {
                                if (incidentErr) return rollback(500, { success: false, error: incidentErr.message });
                                if (!incident) return rollback(404, { success: false, error: 'Incident not found' });

                                if (!transition.from.includes(incident.status)) {
                                    return rollback(409, {
                                        success: false,
                                        error: 'Invalid status transition',
                                        current_status: incident.status,
                                        required_status: transition.from.join(' or ')
                                    });
                                }

                                const now = new Date().toISOString();
                                const columnSql = transition.timelineColumn
                                    ? `, ${transition.timelineColumn} = COALESCE(${transition.timelineColumn}, ?)`
                                    : '';
                                const updateParams = transition.timelineColumn
                                    ? [transition.to, now, now, incidentId, incident.status]
                                    : [transition.to, now, incidentId, incident.status];

                                db.run(
                                    `UPDATE incidents SET status = ?, updated_at = ?${columnSql} WHERE incident_id = ? AND status = ?`,
                                    updateParams,
                                    function (updateErr) {
                                        if (updateErr || this.changes !== 1) {
                                            return rollback(409, {
                                                success: false,
                                                error: updateErr?.message || 'Incident status changed; retry'
                                            });
                                        }

                                        db.run(
                                            `INSERT INTO incident_actions
                                             (incident_id, action_type, previous_status, new_status, actor, notes, request_id, created_at)
                                             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                                            [incidentId, action, incident.status, transition.to, actor, notes || null, requestId, now],
                                            function (insertErr) {
                                                if (insertErr) return rollback(500, { success: false, error: insertErr.message });

                                                const finishCommit = () => {
                                                    db.run('COMMIT', async (commitErr) => {
                                                        if (commitErr) {
                                                            return rollback(500, { success: false, error: commitErr.message });
                                                        }

                                                        try {
                                                            await recordTimelineMilestone({
                                                                incidentId,
                                                                milestone: transition.timelineMilestone,
                                                                status: transition.to,
                                                                actor: actor || 'MEDICAL_OFFICER',
                                                                notes: notes || `Action ${action} executed`,
                                                                occurredAt: now,
                                                                column: transition.timelineColumn
                                                            });

                                                            await enqueueOutbox({
                                                                entityType: 'INCIDENT',
                                                                entityId: incidentId,
                                                                idempotencyKey: `INCIDENT_ACTION:${incidentId}:${requestId}`,
                                                                payload: {
                                                                    incident_id: incidentId,
                                                                    astronaut_id: incident.astronaut_id,
                                                                    action,
                                                                    previous_status: incident.status,
                                                                    new_status: transition.to,
                                                                    actor,
                                                                    notes: notes || null,
                                                                    created_at: now
                                                                }
                                                            });
                                                        } catch (postErr) {
                                                            console.warn('[Incident Action] Post-commit hook warning:', postErr.message);
                                                        }

                                                        return resolve({
                                                            statusCode: 200,
                                                            payload: {
                                                                success: true,
                                                                accepted: true,
                                                                request_id: requestId,
                                                                incident_id: incidentId,
                                                                astronaut_id: incident.astronaut_id,
                                                                action,
                                                                previous_status: incident.status,
                                                                new_status: transition.to,
                                                                status: transition.to,
                                                                persisted: true,
                                                                actor,
                                                                created_at: now
                                                            }
                                                        });
                                                    });
                                                };

                                                if (action === 'ACKNOWLEDGE') {
                                                    db.run(
                                                        "UPDATE incident_escalations SET status = 'CANCELLED', cancelled_at = ?, updated_at = ? WHERE incident_id = ? AND status = 'ACTIVE'",
                                                        [now, now, incidentId],
                                                        (escalationErr) => {
                                                            if (escalationErr) {
                                                                return rollback(500, { success: false, error: escalationErr.message });
                                                            }
                                                            finishCommit();
                                                        }
                                                    );
                                                } else {
                                                    finishCommit();
                                                }
                                            }
                                        );
                                    }
                                );
                            }
                        );
                    }
                );
            });
        });
    });
}

router.post('/v1/incidents/:incident_id/actions', requireApiKey, async (req, res) => {
    const incidentId = req.params.incident_id;
    const { action, actor, reviewer_id, notes, request_id } = req.body || {};
    const resolvedActor = actor || reviewer_id || 'API_REVIEWER';

    const result = await applyIncidentAction({
        incidentId,
        action,
        actor: resolvedActor,
        notes,
        requestId: request_id
    });

    return res.status(result.statusCode).json(result.payload);
});


// --- Workflow 02: AI Health Assistant ---
router.post('/v1/health-assistant', requireApiKey, async (req, res) => {
    const webhookUrl = process.env.HEALTH_ASSISTANT_WEBHOOK_URL;

    if (!webhookUrl) {
        return res.status(503).json({
            accepted: false,
            error: 'Health Assistant webhook is not configured'
        });
    }

    const body = req.body || {};
    const { schema_version, request_id, astronaut_id, request_type, question } = body;

    if (
        schema_version !== '1.0' ||
        typeof request_id !== 'string' ||
        !request_id.trim() ||
        request_id !== request_id.trim() ||
        request_id.length > 128 ||
        typeof astronaut_id !== 'string' ||
        !astronaut_id.trim() ||
        astronaut_id !== astronaut_id.trim() ||
        astronaut_id.length > 64 ||
        !['HEALTH_BRIEFING', 'QUESTION'].includes(request_type) ||
        (request_type === 'QUESTION' &&
            (typeof question !== 'string' ||
             !question.trim() ||
             question !== question.trim() ||
             question.length > 2000)) ||
        (question !== undefined && typeof question !== 'string')
    ) {
        return res.status(400).json({
            accepted: false,
            error: 'Invalid Health Assistant request'
        });
    }

    try {
        const response = await axios.post(webhookUrl, {
            schema_version,
            request_id,
            astronaut_id,
            request_type,
            question: question || ''
        }, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 90000
        });

        return res.status(response.status).json(response.data);
    } catch (error) {
        console.error('Health Assistant delivery failed:', error.message);

        return res.status(502).json({
            accepted: false,
            request_id,
            error: 'Health Assistant service is unavailable'
        });
    }
});

// --- Workflow 04 & Offline Reliability: Mission Connection & Smart Sync ---
router.get('/v1/mission/connection', requireAuthOrApiKey, async (req, res) => {
    try {
        const status = await getSyncStatus();
        return res.json({
            local_monitoring: 'ONLINE',
            earth_connection: status.connection_mode === 'ONLINE' ? 'CONNECTED' : 'DISCONNECTED',
            connection_mode: status.connection_mode,
            pending_sync: status.pending_outbox_count,
            last_sync_at: status.last_successful_sync_at,
            ai_service_status: status.ai_service_status
        });
    } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
});

router.get('/sync/status', requireAuthOrApiKey, async (req, res) => {
    try {
        const status = await getSyncStatus();
        return res.json({
            success: true,
            ...status
        });
    } catch (error) {
        console.error('Sync status error:', error.message);
        return res.status(500).json({ success: false, error: 'Failed to read sync status' });
    }
});

router.post('/system/connection-mode', requireRoleOrApiKey('doctor', 'admin'), async (req, res) => {
    try {
        const requested = req.body?.connection_mode || req.body?.mode;
        const result = await setConnectionMode(requested);
        return res.json(result);
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            error: error.message
        });
    }
});

router.post('/sync/trigger', requireRoleOrApiKey('doctor', 'admin'), async (req, res) => {
    try {
        const result = await processOutboxSync({ triggerSource: req.body?.source || 'manual' });
        return res.json(result);
    } catch (error) {
        console.error('Sync trigger error:', error.message);
        return res.status(500).json({ success: false, error: error.message });
    }
});


 
// Local Doctor AI Assistant - Workflow 02
router.post('/doctor/health-assistant', requireRole('doctor', 'admin'), doctorLocalGuard, async (req, res) => {

    const webhookUrl = process.env.HEALTH_ASSISTANT_WEBHOOK_URL;
    const { astronaut_id, question } = req.body || {};

    if (!webhookUrl) {
        return res.status(503).json({
            accepted: false,
            error: 'Health Assistant webhook is not configured'
        });
    }

    if (
        typeof astronaut_id !== 'string' ||
        !/^ASTRO_0[1-4]$/.test(astronaut_id) ||
        typeof question !== 'string' ||
        !question.trim() ||
        question.trim().length > 2000
    ) {
        return res.status(400).json({
            accepted: false,
            error: 'Invalid astronaut ID or question'
        });
    }

    const request_id = 'ASTRO-' + astronaut_id + '-QUESTION-' + Date.now();

    try {
        const response = await axios.post(webhookUrl, {
            schema_version: '1.0',
            request_id,
            astronaut_id,
            request_type: 'QUESTION',
            question: question.trim()
        }, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 90000
        });

        return res.status(response.status).json(response.data);

    } catch (error) {
        console.error('Doctor AI Assistant failed:', {
            message: error.message,
            status: error.response?.status,
            data: error.response?.data
        });

        return res.status(502).json({
            accepted: false,
            request_id,
            error: 'Health Assistant service is unavailable'
        });
    }
});


// Doctor Dashboard: local incidents feed (enriched with timeline, actions & report metadata)
router.get('/doctor/incidents', requireRole('doctor', 'admin'), doctorLocalGuard, async (req, res) => {
    try {
        const astronautId = req.query.astronaut_id;
        const sql = astronautId
            ? `SELECT incident_id, event_id, astronaut_id, status, engine_status, severity, event_type,
                      created_at, updated_at, assigned_role, source, payload_json,
                      detected_at, logged_at, sent_for_review_at, acknowledged_at,
                      approved_or_escalated_at, closed_at
               FROM incidents WHERE astronaut_id = ? ORDER BY created_at DESC`
            : `SELECT incident_id, event_id, astronaut_id, status, engine_status, severity, event_type,
                      created_at, updated_at, assigned_role, source, payload_json,
                      detected_at, logged_at, sent_for_review_at, acknowledged_at,
                      approved_or_escalated_at, closed_at
               FROM incidents ORDER BY created_at DESC`;

        const rows = await dbAll(sql, astronautId ? [astronautId] : []);
        const actions = await dbAll('SELECT * FROM recommended_actions ORDER BY id ASC');
        const auditLogs = await dbAll('SELECT * FROM action_audit_log ORDER BY created_at ASC, id ASC');
        const reports = await dbAll(
            'SELECT id, incident_id, generated_at, sync_status FROM offline_reports ORDER BY id DESC'
        );

        const actionsByIncident = new Map();
        const auditByAction = new Map();
        for (const log of auditLogs) {
            if (!auditByAction.has(log.action_id)) auditByAction.set(log.action_id, []);
            auditByAction.get(log.action_id).push(log);
        }
        for (const act of actions) {
            if (!actionsByIncident.has(act.incident_id)) actionsByIncident.set(act.incident_id, []);
            actionsByIncident.get(act.incident_id).push({
                ...act,
                audit_logs: auditByAction.get(act.id) || []
            });
        }

        const latestReportByIncident = new Map();
        for (const rep of reports) {
            if (!latestReportByIncident.has(rep.incident_id)) {
                latestReportByIncident.set(rep.incident_id, rep);
            }
        }

        const enriched = await Promise.all(rows.map(async (row) => {
            const payload = safeJsonParse(row.payload_json, {}) || {};
            const event = payload.event || {};
            let recActions = actionsByIncident.get(row.incident_id);
            if (!recActions || recActions.length === 0) {
                recActions = await ensureRecommendedActionsForIncident(
                    row.incident_id,
                    payload,
                    row.event_type || payload.event_type || '',
                    enqueueOutbox
                );
            }

            return {
                incident_id: row.incident_id,
                event_id: row.event_id,
                astronaut_id: row.astronaut_id,
                status: row.status,
                engine_status: row.engine_status,
                severity: row.severity,
                event_type: row.event_type || event.type || payload.event_type || null,
                created_at: row.created_at,
                updated_at: row.updated_at,
                assigned_role: row.assigned_role,
                source: row.source,
                timeline: {
                    detected_at: row.detected_at || row.created_at,
                    logged_at: row.logged_at || row.created_at,
                    sent_for_review_at: row.sent_for_review_at || row.created_at,
                    acknowledged_at: row.acknowledged_at || null,
                    approved_or_escalated_at: row.approved_or_escalated_at || null,
                    closed_at: row.closed_at || null
                },
                event_summary: {
                    anomaly_score: event.anomaly_score ?? payload.anomaly_score ?? null,
                    peak_zscore: event.peak_zscore ?? null,
                    explanation: event.explanation || payload.explanation || null,
                    vitals_involved: Array.isArray(event.vitals_involved) ? event.vitals_involved : []
                },
                recommended_actions: recActions || [],
                latest_report: latestReportByIncident.get(row.incident_id) || null
            };
        }));

        return res.json({ incidents: enriched });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});


// WF05: Manually queue triage for a doctor-selected incident
router.post('/doctor/incidents/:incident_id/wf05-trigger', requireRole('doctor', 'admin'), doctorLocalGuard, (req, res) => {

    if (req.body?.schema_version !== '1.0') {
        return res.status(400).json({ success: false, error: 'schema_version 1.0 is required' });
    }

    const incidentId = req.params.incident_id;
    const now = new Date().toISOString();

    db.get(
        'SELECT incident_id, astronaut_id, triage_status FROM incidents WHERE incident_id = ?',
        [incidentId],
        (err, incident) => {
            if (err) return res.status(500).json({ success: false, error: err.message });
            if (!incident) return res.status(404).json({ success: false, error: 'Incident not found' });

            if (['COMPLETED', 'FALLBACK'].includes(String(incident.triage_status || '').toUpperCase())) {
                return res.status(409).json({
                    success: false,
                    error: 'Triage has already been completed for this incident',
                    triage_status: incident.triage_status
                });
            }

            db.get(
                'SELECT id, status FROM incident_triage_jobs WHERE incident_id = ? ORDER BY id DESC LIMIT 1',
                [incidentId],
                (jobErr, job) => {
                    if (jobErr) return res.status(500).json({ success: false, error: jobErr.message });

                    if (job && job.status === 'PENDING') {
                        return res.json({
                            success: true,
                            queued: true,
                            existing: true,
                            incident_id: incidentId,
                            job_id: job.id,
                            job_status: 'PENDING',
                            message: 'Triage job is already waiting in the queue'
                        });
                    }

                    if (job && job.status === 'PROCESSING') {
                        return res.status(409).json({
                            success: false,
                            error: 'Triage job is already processing',
                            job_status: job.status
                        });
                    }

                    if (job && job.status === 'COMPLETED') {
                        return res.status(409).json({
                            success: false,
                            error: 'Triage job has already been completed',
                            job_status: job.status
                        });
                    }

                    const done = (writeErr, jobId) => {
                        if (writeErr) {
                            return res.status(500).json({
                                success: false,
                                error: 'Failed to queue WF05',
                                details: writeErr.message
                            });
                        }

                        return res.json({
                            success: true,
                            queued: true,
                            incident_id: incidentId,
                            astronaut_id: incident.astronaut_id,
                            job_id: jobId,
                            job_status: 'PENDING',
                            schema_version: '1.0',
                            message: 'Triage job queued for the existing WF05 scheduler'
                        });
                    };

                    if (job && job.status === 'FAILED') {
                        db.run(
                            "UPDATE incident_triage_jobs SET status = 'PENDING', locked_at = NULL, completed_at = NULL, last_error = NULL, updated_at = ? WHERE id = ?",
                            [now, job.id],
                            function (updateErr) {
                                done(updateErr, job.id);
                            }
                        );
                    } else if (!job) {
                        db.run(
                            "INSERT INTO incident_triage_jobs (incident_id, status, attempt_count, created_at, updated_at) VALUES (?, 'PENDING', 0, ?, ?)",
                            [incidentId, now, now],
                            function (insertErr) {
                                done(insertErr, this?.lastID);
                            }
                        );
                    } else {
                        return res.status(409).json({
                            success: false,
                            error: 'Unsupported triage job state',
                            job_status: job.status
                        });
                    }
                }
            );
        }
    );
});
// WF05: Doctor Dashboard notification status
router.get('/doctor/incidents/:incident_id/wf05-status', requireRole('doctor', 'admin'), doctorLocalGuard, (req, res) => {

    const incidentId = req.params.incident_id;

    db.get(
        `SELECT i.incident_id, i.astronaut_id, i.severity, i.status,
                i.triage_status, i.triage_generated_at, i.triage_brief_json,
                (SELECT status FROM incident_triage_jobs
                 WHERE incident_id = i.incident_id ORDER BY id DESC LIMIT 1) AS job_status,
                (SELECT status FROM incident_escalations
                 WHERE incident_id = i.incident_id ORDER BY id DESC LIMIT 1) AS escalation_status,
                (SELECT stage FROM incident_escalations
                 WHERE incident_id = i.incident_id ORDER BY id DESC LIMIT 1) AS escalation_stage,
                (SELECT reminder_count FROM incident_escalations
                 WHERE incident_id = i.incident_id ORDER BY id DESC LIMIT 1) AS reminder_count
         FROM incidents i WHERE i.incident_id = ?`,
        [incidentId],
        (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!row) return res.status(404).json({ error: 'Incident not found' });

            res.json({
                success: true,
                incident: row,
                triage: {
                    status: row.triage_status || row.job_status || 'NOT_CREATED',
                    generated_at: row.triage_generated_at,
                    brief: wf05ParseJson(row.triage_brief_json, null)
                },
                escalation: {
                    status: row.escalation_status,
                    stage: row.escalation_stage,
                    reminder_count: row.reminder_count || 0
                }
            });
        }
    );
});
// Doctor Incident Review Actions (Offline-first SQLite execution, optional async n8n forward)
router.post('/doctor/incidents/:incident_id/actions', requireRole('doctor', 'admin'), doctorLocalGuard, async (req, res) => {
    const incidentId = req.params.incident_id;
    const action = req.body?.action;
    const notes = req.body?.notes ?? '';
    const requestId = req.body?.request_id || `DOC-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
    const actor = req.session?.user?.username || 'MEDICAL_OFFICER_01';

    const result = await applyIncidentAction({
        incidentId,
        action,
        actor,
        notes,
        requestId
    });

    if (result.statusCode !== 200) {
        return res.status(result.statusCode).json(result.payload);
    }

    // Optional best-effort remote webhook forwarding when configured and ONLINE
    const webhookUrl = process.env.INCIDENT_REVIEW_WEBHOOK_URL;
    if (webhookUrl) {
        try {
            const syncState = await ensureSyncState();
            if (syncState.connection_mode === 'ONLINE') {
                axios.post(
                    webhookUrl,
                    {
                        schema_version: '1.0',
                        request_id: requestId,
                        incident_id: incidentId,
                        astronaut_id: result.payload.astronaut_id,
                        action,
                        reviewer_id: actor,
                        notes
                    },
                    {
                        timeout: 5000,
                        headers: {
                            'Content-Type': 'application/json',
                            'x-api-key': process.env.API_KEY || ''
                        }
                    }
                ).catch((hookErr) => {
                    console.warn('[Incident Action] Optional webhook forward failed:', hookErr.message);
                });
            }
        } catch {
            // Non-blocking
        }
    }

    return res.json(result.payload);
});

// Incident Timeline Milestones
router.get('/incidents/:incident_id/timeline', requireAuthOrApiKey, async (req, res) => {
    try {
        const timeline = await getIncidentTimeline(req.params.incident_id);
        if (!timeline) {
            return res.status(404).json({ success: false, error: 'Incident not found' });
        }

        if (
            req.session?.user?.role === 'astronaut' &&
            timeline.incident.astronaut_id !== req.session.user.astronaut_id
        ) {
            return res.status(403).json({ success: false, error: 'Access to this incident is forbidden' });
        }

        return res.json({
            success: true,
            ...timeline
        });
    } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
});

// Protocol-Based Recommended Actions & Audit Log
router.get('/incidents/:incident_id/recommended-actions', requireAuthOrApiKey, async (req, res) => {
    try {
        const incident = await dbGet(
            'SELECT incident_id, astronaut_id, event_type, payload_json FROM incidents WHERE incident_id = ?',
            [req.params.incident_id]
        );
        if (!incident) {
            return res.status(404).json({ success: false, error: 'Incident not found' });
        }

        if (
            req.session?.user?.role === 'astronaut' &&
            incident.astronaut_id !== req.session.user.astronaut_id
        ) {
            return res.status(403).json({ success: false, error: 'Access to this incident is forbidden' });
        }

        const payload = safeJsonParse(incident.payload_json, {}) || {};
        const actions = await ensureRecommendedActionsForIncident(
            incident.incident_id,
            payload,
            incident.event_type || payload.event_type || '',
            enqueueOutbox
        );
        const auditLogs = await dbAll(
            'SELECT * FROM action_audit_log WHERE incident_id = ? ORDER BY created_at DESC, id DESC',
            [incident.incident_id]
        );

        return res.json({
            success: true,
            incident_id: incident.incident_id,
            actions,
            audit_log: auditLogs
        });
    } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
});

router.post('/actions/:action_id/decision', requireRoleOrApiKey('doctor', 'admin'), async (req, res) => {
    const actionId = Number.parseInt(req.params.action_id, 10);
    const decision = String(req.body?.decision || '').toUpperCase().trim();
    const reviewerName = String(
        req.body?.reviewer_name || req.session?.user?.username || 'MEDICAL_OFFICER'
    ).trim();
    const notes = req.body?.notes ? String(req.body.notes).trim() : null;

    if (!Number.isInteger(actionId) || actionId < 1) {
        return res.status(400).json({ success: false, error: 'Valid action_id is required' });
    }

    if (!['APPROVED', 'REJECTED'].includes(decision)) {
        return res.status(400).json({
            success: false,
            error: "decision must be 'APPROVED' or 'REJECTED'"
        });
    }

    if (!reviewerName) {
        return res.status(400).json({ success: false, error: 'reviewer_name is required' });
    }

    try {
        const action = await dbGet('SELECT * FROM recommended_actions WHERE id = ?', [actionId]);
        if (!action) {
            return res.status(404).json({ success: false, error: 'Recommended action not found' });
        }

        const now = new Date().toISOString();

        await dbRun(
            'UPDATE recommended_actions SET status = ?, updated_at = ? WHERE id = ?',
            [decision, now, actionId]
        );

        const auditInsert = await dbRun(
            `INSERT INTO action_audit_log
             (action_id, incident_id, decision, reviewer_name, notes, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [actionId, action.incident_id, decision, reviewerName, notes, now]
        );

        await recordTimelineMilestone({
            incidentId: action.incident_id,
            milestone: decision === 'APPROVED' ? 'ACTION_APPROVED' : 'ACTION_REJECTED',
            status: decision,
            actor: reviewerName,
            notes: `${action.protocol_name} (${decision})${notes ? `: ${notes}` : ''}`,
            occurredAt: now,
            column: decision === 'APPROVED' ? 'approved_or_escalated_at' : null
        });

        await enqueueOutbox({
            entityType: 'ACTION',
            entityId: String(actionId),
            idempotencyKey: `ACTION_DECISION:${actionId}:${decision}:${auditInsert.lastID}`,
            payload: {
                action_id: actionId,
                audit_id: auditInsert.lastID,
                incident_id: action.incident_id,
                protocol_name: action.protocol_name,
                protocol_version: action.protocol_version,
                decision,
                reviewer_name: reviewerName,
                notes,
                decided_at: now
            }
        });

        const updatedAction = await dbGet('SELECT * FROM recommended_actions WHERE id = ?', [actionId]);
        const auditRecord = await dbGet('SELECT * FROM action_audit_log WHERE id = ?', [auditInsert.lastID]);

        return res.json({
            success: true,
            action: updatedAction,
            audit_entry: auditRecord,
            queued_for_sync: true
        });
    } catch (error) {
        console.error('Action decision error:', error.message);
        return res.status(500).json({ success: false, error: error.message });
    }
});

// Deterministic Offline HTML Medical Reports
router.post('/incidents/:incident_id/report', requireRoleOrApiKey('doctor', 'admin'), async (req, res) => {
    try {
        const report = await generateOfflineReport(req.params.incident_id);
        return res.status(201).json({
            success: true,
            report
        });
    } catch (error) {
        console.error('Offline report generation error:', error.message);
        return res.status(error.statusCode || 500).json({
            success: false,
            error: error.message
        });
    }
});

router.get('/incidents/:incident_id/report', requireAuthOrApiKey, async (req, res) => {
    try {
        const incident = await dbGet(
            'SELECT incident_id, astronaut_id FROM incidents WHERE incident_id = ?',
            [req.params.incident_id]
        );
        if (!incident) {
            return res.status(404).json({ success: false, error: 'Incident not found' });
        }

        if (
            req.session?.user?.role === 'astronaut' &&
            incident.astronaut_id !== req.session.user.astronaut_id
        ) {
            return res.status(403).json({ success: false, error: 'Access to this report is forbidden' });
        }

        const report = await getLatestOfflineReport(req.params.incident_id);
        if (!report) {
            return res.status(404).json({
                success: false,
                error: 'No offline report generated for this incident yet'
            });
        }

        if (req.query.format === 'html') {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.send(report.report_html);
        }

        return res.json({
            success: true,
            report
        });
    } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
});

 
// =====================================================
// WF05 TRIAGE APIs
// =====================================================

function wf05ParseJson(value, fallback = {}) {
    try {
        return typeof value === 'string' ? JSON.parse(value) : (value || fallback);
    } catch {
        return fallback;
    }
}

function wf05CollectEvidenceRefs(value, prefix, output = []) {
    if (value === null || value === undefined) return output;

    if (Array.isArray(value)) {
        value.forEach((item, index) =>
            wf05CollectEvidenceRefs(item, prefix + '[' + index + ']', output)
        );
    } else if (typeof value === 'object') {
        Object.entries(value).forEach(([key, item]) =>
            wf05CollectEvidenceRefs(item, prefix + '.' + key, output)
        );
    } else {
        output.push(prefix);
    }

    return output;
}

async function wf05LoadTriageContext(incidentId) {
    const incident = await new Promise((resolve, reject) => {
        db.get(
            'SELECT * FROM incidents WHERE incident_id = ?',
            [incidentId],
            (err, row) => err ? reject(err) : resolve(row)
        );
    });

    if (!incident) return null;

    const eventPayload = wf05ParseJson(incident.payload_json, {});
    let engineReport = null;
    let engineEvents = [];

    try {
        const response = await axios.get(HEALTH_ENGINE_URL + '/api/v1/report', {
            params: { astronaut_id: incident.astronaut_id },
            timeout: 10000
        });
        engineReport = response.data;
    } catch (error) {
        console.warn('[WF05] Engine report unavailable:', error.message);
    }

    try {
        const response = await axios.get(HEALTH_ENGINE_URL + '/api/v1/events', {
            params: { astronaut_id: incident.astronaut_id },
            timeout: 10000
        });
        engineEvents = Array.isArray(response.data)
            ? response.data
            : (response.data?.events || []);
    } catch (error) {
        console.warn('[WF05] Engine events unavailable:', error.message);
    }

    const evidenceRefs = [
        ...wf05CollectEvidenceRefs(eventPayload, 'incident.payload'),
        ...wf05CollectEvidenceRefs(engineReport, 'engine_report'),
        ...wf05CollectEvidenceRefs(engineEvents, 'engine_events')
    ];

    return {
        incident: {
            incident_id: incident.incident_id,
            event_id: incident.event_id,
            astronaut_id: incident.astronaut_id,
            status: incident.status,
            engine_status: incident.engine_status,
            severity: incident.severity,
            created_at: incident.created_at,
            updated_at: incident.updated_at
        },
        event: eventPayload,
        engine_report: engineReport,
        engine_events: engineEvents,
        evidence_refs: [...new Set(evidenceRefs)]
    };
}

// 1. Ready triage jobs
router.get('/v1/triage/due', requireApiKey, (req, res) => {
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));

    db.all(
        "SELECT j.id AS job_id, j.incident_id, j.status AS job_status, " +
        "j.attempt_count, j.created_at, j.updated_at, " +
        "i.event_id, i.astronaut_id, i.severity, i.status AS incident_status " +
        "FROM incident_triage_jobs j " +
        "JOIN incidents i ON i.incident_id = j.incident_id " +
        "WHERE j.status IN ('PENDING', 'FAILED') " +
        "ORDER BY j.created_at ASC LIMIT ?",
        [limit],
        (err, rows) => {
            if (err) {
                return res.status(500).json({
                    success: false,
                    error: 'Failed to fetch due triage jobs',
                    details: err.message
                });
            }

            return res.json({
                success: true,
                count: rows.length,
                jobs: rows
            });
        }
    );
});

// 2. Incident context and available evidence
router.get('/v1/incidents/:incident_id/triage-context', requireApiKey, async (req, res) => {
    try {
        const context = await wf05LoadTriageContext(req.params.incident_id);

        if (!context) {
            return res.status(404).json({
                success: false,
                error: 'Incident not found'
            });
        }

        return res.json({
            success: true,
            context
        });
    } catch (error) {
        console.error('[WF05] Triage context error:', error.message);
        return res.status(500).json({
            success: false,
            error: 'Failed to load triage context'
        });
    }
});

// 3. Validate and save AI triage brief
router.post('/v1/incidents/:incident_id/triage-brief', requireApiKey, async (req, res) => {
    const body = req.body || {};
    const requiredFields = [
        'summary', 'findings', 'evidence_refs',
        'suggested_checks', 'confidence', 'limitations', 'request_id'
    ];

    const missing = requiredFields.filter(key =>
        body[key] === undefined || body[key] === null
    );

    if (missing.length) {
        return res.status(400).json({
            success: false,
            error: 'Missing required fields',
            missing
        });
    }

    if (!Array.isArray(body.evidence_refs) ||
        !Array.isArray(body.findings) ||
        !Array.isArray(body.suggested_checks) ||
        !Array.isArray(body.limitations)) {
        return res.status(400).json({
            success: false,
            error: 'findings, evidence_refs, suggested_checks and limitations must be arrays'
        });
    }

    if (typeof body.confidence !== 'number' ||
        body.confidence < 0 || body.confidence > 1) {
        return res.status(400).json({
            success: false,
            error: 'confidence must be a number between 0 and 1'
        });
    }

    if (typeof body.summary !== 'string' || !body.summary.trim()) {
        return res.status(400).json({
            success: false,
            error: 'summary must be a non-empty string'
        });
    }

    try {
        const context = await wf05LoadTriageContext(req.params.incident_id);

        if (!context) {
            return res.status(404).json({
                success: false,
                error: 'Incident not found'
            });
        }

        const allowedRefs = new Set(context.evidence_refs);
        const invalidRefs = body.evidence_refs.filter(ref =>
            typeof ref !== 'string' || !allowedRefs.has(ref)
        );

        if (invalidRefs.length) {
            return res.status(400).json({
                success: false,
                error: 'One or more evidence_refs do not exist in incident context',
                invalid_evidence_refs: invalidRefs
            });
        }

        const now = new Date().toISOString();
        const briefStatus = body.brief_type === 'FALLBACK' ||
            body.status === 'FALLBACK' ? 'FALLBACK' : 'COMPLETED';

        const brief = {
            summary: body.summary,
            findings: body.findings,
            evidence_refs: body.evidence_refs,
            suggested_checks: body.suggested_checks,
            confidence: body.confidence,
            limitations: body.limitations,
            request_id: String(body.request_id),
            status: briefStatus,
            generated_at: now
        };

        db.serialize(() => {
            db.run('BEGIN IMMEDIATE');

            db.run(
                'UPDATE incidents SET triage_brief_json = ?, triage_status = ?, triage_generated_at = ?, updated_at = ? WHERE incident_id = ?',
                [JSON.stringify(brief), briefStatus, now, now, req.params.incident_id],
                function (updateErr) {
                    if (updateErr || this.changes === 0) {
                        return db.run('ROLLBACK', () => res.status(500).json({
                            success: false,
                            error: updateErr?.message || 'Failed to save triage brief'
                        }));
                    }

                    db.run(
                        "UPDATE incident_triage_jobs SET status = 'COMPLETED', completed_at = ?, locked_at = NULL, last_error = NULL, updated_at = ? WHERE incident_id = ?",
                        [now, now, req.params.incident_id],
                        (jobErr) => {
                            if (jobErr) {
                                return db.run('ROLLBACK', () => res.status(500).json({
                                    success: false,
                                    error: 'Brief saved but job update failed',
                                    details: jobErr.message
                                }));
                            }

                            db.run('COMMIT', (commitErr) => {
                                if (commitErr) {
                                    return res.status(500).json({
                                        success: false,
                                        error: 'Failed to commit triage brief'
                                    });
                                }

                                return res.json({
                                    success: true,
                                    incident_id: req.params.incident_id,
                                    triage_status: briefStatus,
                                    triage_generated_at: now,
                                    brief
                                });
                            });
                        }
                    );
                }
            );
        });
    } catch (error) {
        console.error('[WF05] Save triage brief error:', error.message);
        return res.status(500).json({
            success: false,
            error: 'Failed to process triage brief'
        });
    }
});

// =====================================================
// END WF05 TRIAGE APIs
// =====================================================



// =====================================================
// WF05 ESCALATION APIs
// =====================================================

// 1. Get due escalations
router.get('/v1/escalations/due', requireApiKey, (req, res) => {
    const now = new Date().toISOString();
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));

    db.all(
        "SELECT e.id AS escalation_id, e.incident_id, e.status, e.stage, e.due_at, e.reminder_count, " +
        "i.event_id, i.astronaut_id, i.severity, i.status AS incident_status " +
        "FROM incident_escalations e " +
        "JOIN incidents i ON i.incident_id = e.incident_id " +
        "WHERE e.status = 'ACTIVE' AND e.due_at <= ? " +
        "ORDER BY e.due_at ASC LIMIT ?",
        [now, limit],
        (err, rows) => {
            if (err) return res.status(500).json({ success: false, error: err.message });
            return res.json({ success: true, count: rows.length, escalations: rows });
        }
    );
});

// 2. Advance reminder/escalation stage
router.post('/v1/escalations/:id/advance', requireApiKey, (req, res) => {
    const escalationId = Number.parseInt(req.params.id, 10);
    const requestId = req.body?.request_id;

    if (!Number.isInteger(escalationId) || escalationId < 1 || !requestId) {
        return res.status(400).json({
            success: false,
            error: 'Valid escalation id and request_id are required'
        });
    }

    const now = new Date().toISOString();
    const escalationDelay = Math.max(
        1,
        Number.parseInt(process.env.WF05_ESCALATION_DELAY_MINUTES || "5", 10) || 5
    );

    db.serialize(() => {
        db.run('BEGIN IMMEDIATE', (beginErr) => {
            if (beginErr) return res.status(500).json({ success: false, error: beginErr.message });

            const rollback = (status, payload) =>
                db.run('ROLLBACK', () => res.status(status).json(payload));

            db.get(
                'SELECT * FROM incident_escalations WHERE id = ?',
                [escalationId],
                (err, row) => {
                    if (err) return rollback(500, { success: false, error: err.message });
                    if (!row) return rollback(404, { success: false, error: 'Escalation not found' });

                    if (row.last_request_id === String(requestId)) {
                        return db.run('COMMIT', () => res.json({
                            success: true,
                            idempotent: true,
                            escalation_id: row.id,
                            incident_id: row.incident_id,
                            status: row.status,
                            stage: row.stage
                        }));
                    }

                    if (row.status !== 'ACTIVE') {
                        return rollback(409, {
                            success: false,
                            error: 'Escalation is not active',
                            current_status: row.status
                        });
                    }

                    const nextStage = row.stage === 'REMINDER_1' ? 'ESCALATED' : null;
                    const nextStatus = nextStage ? 'ACTIVE' : 'COMPLETED';
                    const nextDueAt = nextStage
                        ? new Date(Date.now() + escalationDelay * 60000).toISOString()
                        : row.due_at;

                    db.run(
                        "UPDATE incident_escalations SET " +
                        "stage = COALESCE(?, stage), status = ?, due_at = ?, " +
                        "reminder_count = reminder_count + ?, last_request_id = ?, updated_at = ? " +
                        "WHERE id = ? AND status = 'ACTIVE'",
                        [
                            nextStage,
                            nextStatus,
                            nextDueAt,
                            row.stage === 'REMINDER_1' ? 1 : 0,
                            String(requestId),
                            now,
                            escalationId
                        ],
                        function (updateErr) {
                            if (updateErr) return rollback(500, { success: false, error: updateErr.message });
                            if (this.changes !== 1) return rollback(409, { success: false, error: 'Escalation changed; retry' });

                            db.run('COMMIT', (commitErr) => {
                                if (commitErr) return res.status(500).json({ success: false, error: commitErr.message });

                                return res.json({
                                    success: true,
                                    escalation_id: escalationId,
                                    incident_id: row.incident_id,
                                    previous_stage: row.stage,
                                    stage: nextStage || row.stage,
                                    status: nextStatus,
                                    due_at: nextDueAt,
                                    request_id: String(requestId)
                                });
                            });
                        }
                    );
                }
            );
        });
    });
});

// 3. Cancel active escalation
router.post('/v1/escalations/:id/cancel', requireApiKey, (req, res) => {
    const escalationId = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(escalationId) || escalationId < 1) {
        return res.status(400).json({ success: false, error: 'Invalid escalation id' });
    }

    const now = new Date().toISOString();

    db.run(
        "UPDATE incident_escalations SET status = 'CANCELLED', cancelled_at = ?, updated_at = ? " +
        "WHERE id = ? AND status = 'ACTIVE'",
        [now, now, escalationId],
        function (err) {
            if (err) return res.status(500).json({ success: false, error: err.message });
            if (this.changes === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Active escalation not found'
                });
            }

            return res.json({
                success: true,
                escalation_id: escalationId,
                status: 'CANCELLED',
                cancelled_at: now
            });
        }
    );
});

// =====================================================
// END WF05 ESCALATION APIs
// =====================================================

module.exports = router;








