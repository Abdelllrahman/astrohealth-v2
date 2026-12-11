const { dbGet, dbAll, dbRun } = require('./db_helpers');
const { enqueueOutbox } = require('./sync_service');
const { ensureRecommendedActionsForIncident } = require('./protocols_dictionary');

const LIFECYCLE_COLUMNS = new Set([
    'detected_at',
    'logged_at',
    'sent_for_review_at',
    'acknowledged_at',
    'approved_or_escalated_at',
    'closed_at'
]);

async function recordTimelineMilestone({
    incidentId,
    milestone,
    status = null,
    actor = 'SYSTEM',
    notes = null,
    occurredAt = new Date().toISOString(),
    column = null,
    deduplicateMilestone = false
}) {
    if (!incidentId || !milestone) return;

    if (column && LIFECYCLE_COLUMNS.has(column)) {
        await dbRun(
            `UPDATE incidents
             SET ${column} = COALESCE(${column}, ?)
             WHERE incident_id = ?`,
            [occurredAt, incidentId]
        );
    }

    if (deduplicateMilestone) {
        const existing = await dbGet(
            'SELECT id FROM incident_timeline WHERE incident_id = ? AND milestone = ?',
            [incidentId, milestone]
        );
        if (existing) return;
    }

    await dbRun(
        `INSERT INTO incident_timeline (incident_id, milestone, status, actor, notes, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [incidentId, milestone, status, actor, notes, occurredAt]
    );
}

async function getIncidentTimeline(incidentId) {
    const incident = await dbGet(
        `SELECT incident_id, event_id, astronaut_id, status, severity, event_type,
                engine_status, source, created_at, updated_at,
                detected_at, logged_at, sent_for_review_at,
                acknowledged_at, approved_or_escalated_at, closed_at
         FROM incidents
         WHERE incident_id = ?`,
        [incidentId]
    );

    if (!incident) return null;

    const timelineRows = await dbAll(
        `SELECT id, incident_id, milestone, status, actor, notes, occurred_at
         FROM incident_timeline
         WHERE incident_id = ?
         ORDER BY occurred_at ASC, id ASC`,
        [incidentId]
    );

    const actionRows = await dbAll(
        `SELECT id, incident_id, action_type, previous_status, new_status, actor, notes, request_id, created_at
         FROM incident_actions
         WHERE incident_id = ?
         ORDER BY created_at ASC, id ASC`,
        [incidentId]
    );

    const stages = [
        {
            key: 'DETECTED',
            label: 'Anomaly Detected',
            timestamp: incident.detected_at || incident.created_at || null,
            completed: Boolean(incident.detected_at || incident.created_at)
        },
        {
            key: 'LOGGED',
            label: 'Incident Logged Locally',
            timestamp: incident.logged_at || incident.created_at || null,
            completed: Boolean(incident.logged_at || incident.created_at)
        },
        {
            key: 'SENT_FOR_REVIEW',
            label: 'Queued for Medical Review',
            timestamp: incident.sent_for_review_at || incident.created_at || null,
            completed: Boolean(incident.sent_for_review_at || incident.created_at)
        },
        {
            key: 'ACKNOWLEDGED',
            label: 'Acknowledged by Medical Officer',
            timestamp: incident.acknowledged_at || null,
            completed: Boolean(incident.acknowledged_at)
        },
        {
            key: 'APPROVED_OR_ESCALATED',
            label: 'Action Approved / Escalated',
            timestamp: incident.approved_or_escalated_at || null,
            completed: Boolean(incident.approved_or_escalated_at)
        },
        {
            key: 'CLOSED',
            label: 'Review Completed / Closed',
            timestamp: incident.closed_at || null,
            completed: Boolean(incident.closed_at)
        }
    ];

    return {
        incident,
        stages,
        events: timelineRows,
        actions: actionRows
    };
}

function createWf05TasksAsync(incidentId, now) {
    const delayMinutes = Math.max(1, Number.parseInt(process.env.WF05_REMINDER_DELAY_MINUTES || '5', 10) || 5);
    const dueAt = new Date(Date.now() + delayMinutes * 60000).toISOString();

    return dbRun(
        "INSERT OR IGNORE INTO incident_triage_jobs (incident_id, status, created_at, updated_at) VALUES (?, 'PENDING', ?, ?)",
        [incidentId, now, now]
    ).then(() =>
        dbRun(
            "INSERT OR IGNORE INTO incident_escalations (incident_id, status, stage, due_at, reminder_count, created_at, updated_at) VALUES (?, 'ACTIVE', 'REMINDER_1', ?, 0, ?, ?)",
            [incidentId, dueAt, now, now]
        )
    );
}

async function upsertIncidentFromPayload(body = {}) {
    const event = body.event || {};
    const eventId = body.event_id || event.event_id;
    const astronautId = body.astronaut_id || event.astronaut_id;
    const severity = event.severity || body.severity;
    const rawEventType = body.event_type || event.event_type || event.type || 'HEALTH_REVIEW_REQUIRED';
    const isResolved = rawEventType === 'HEALTH_EVENT_RESOLVED' || event.status === 'RESOLVED';
    const isEscalated = rawEventType === 'HEALTH_EVENT_ESCALATED';
    const engineStatus = isResolved ? 'RESOLVED' : 'ACTIVE';

    if (!eventId || !astronautId || !severity) {
        const err = new Error('event_id, astronaut_id and event.severity are required');
        err.statusCode = 400;
        throw err;
    }

    const now = new Date().toISOString();
    const detectedAt = event.start || body.created_at || body.timestamp || now;
    const createdAt = body.created_at || detectedAt || now;
    const source = body.data_source?.type || body.source || 'health_engine';
    const payloadJson = JSON.stringify(body);
    const eventTypeSummary = event.type || rawEventType;

    let existing = await dbGet('SELECT * FROM incidents WHERE event_id = ?', [eventId]);

    if (!existing && isResolved) {
        const err = new Error('Cannot resolve an incident that does not exist');
        err.statusCode = 404;
        throw err;
    }

    let incidentId;
    let isNew = false;

    if (!existing) {
        const temporaryId = `PENDING-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        try {
            const insertRes = await dbRun(
                `INSERT INTO incidents
                 (incident_id, event_id, astronaut_id, status, severity, event_type,
                  created_at, updated_at, assigned_role, source, payload_json, engine_status,
                  detected_at, logged_at, sent_for_review_at)
                 VALUES (?, ?, ?, 'PENDING_MEDICAL_REVIEW', ?, ?, ?, ?, 'MEDICAL_OFFICER', ?, ?, ?, ?, ?, ?)`,
                [
                    temporaryId,
                    eventId,
                    astronautId,
                    severity,
                    eventTypeSummary,
                    createdAt,
                    now,
                    source,
                    payloadJson,
                    engineStatus,
                    detectedAt,
                    now,
                    now
                ]
            );
            incidentId = `INC-${String(insertRes.lastID).padStart(4, '0')}`;
            await dbRun('UPDATE incidents SET incident_id = ? WHERE id = ?', [incidentId, insertRes.lastID]);
            isNew = true;
        } catch (insertErr) {
            if (insertErr.code === 'SQLITE_CONSTRAINT' || insertErr.code === 'SQLITE_CONSTRAINT_UNIQUE') {
                existing = await dbGet('SELECT * FROM incidents WHERE event_id = ?', [eventId]);
                if (!existing) throw insertErr;
            } else {
                throw insertErr;
            }
        }
    }

    if (existing) {
        incidentId = existing.incident_id;
        await dbRun(
            `UPDATE incidents
             SET astronaut_id = ?, severity = ?, event_type = COALESCE(?, event_type),
                 updated_at = ?, source = ?, payload_json = ?, engine_status = ?
             WHERE event_id = ?`,
            [astronautId, severity, eventTypeSummary, now, source, payloadJson, engineStatus, eventId]
        );
    }

    if (isNew) {
        await recordTimelineMilestone({
            incidentId,
            milestone: 'DETECTED',
            status: 'PENDING_MEDICAL_REVIEW',
            actor: 'HEALTH_ENGINE',
            notes: event.explanation || body.explanation || `Anomaly detected (${severity})`,
            occurredAt: detectedAt,
            column: 'detected_at',
            deduplicateMilestone: true
        });
        await recordTimelineMilestone({
            incidentId,
            milestone: 'LOGGED',
            status: 'PENDING_MEDICAL_REVIEW',
            actor: 'LOCAL_BACKEND',
            notes: `Incident ${incidentId} logged in local SQLite storage`,
            occurredAt: now,
            column: 'logged_at',
            deduplicateMilestone: true
        });
        await recordTimelineMilestone({
            incidentId,
            milestone: 'SENT_FOR_REVIEW',
            status: 'PENDING_MEDICAL_REVIEW',
            actor: 'LOCAL_BACKEND',
            notes: 'Routed to Medical Officer review queue',
            occurredAt: now,
            column: 'sent_for_review_at',
            deduplicateMilestone: true
        });
    }

    if (isEscalated) {
        await recordTimelineMilestone({
            incidentId,
            milestone: 'ESCALATED',
            status: existing ? existing.status : 'PENDING_MEDICAL_REVIEW',
            actor: 'HEALTH_ENGINE',
            notes: `Engine escalated event (${severity} · ${eventTypeSummary})`,
            occurredAt: now,
            column: 'approved_or_escalated_at',
            deduplicateMilestone: false
        });
    }

    if (isResolved) {
        await recordTimelineMilestone({
            incidentId,
            milestone: 'ENGINE_RESOLVED',
            status: existing ? existing.status : 'PENDING_MEDICAL_REVIEW',
            actor: 'HEALTH_ENGINE',
            notes: 'Telemetry anomaly subsided in Health Engine',
            occurredAt: now,
            column: null,
            deduplicateMilestone: true
        });
    }

    if (rawEventType === 'HEALTH_REVIEW_REQUIRED') {
        await dbRun(
            'INSERT OR IGNORE INTO health_alert_outbox (event_id, payload_json, created_at) VALUES (?, ?, ?)',
            [eventId, payloadJson, now]
        );
        await createWf05TasksAsync(incidentId, now);
    }

    // Generate protocol-based recommended actions if not already present
    await ensureRecommendedActionsForIncident(incidentId, body, rawEventType, enqueueOutbox);

    // Queue incident upsert idempotently in sync_outbox
    await enqueueOutbox({
        entityType: 'INCIDENT',
        entityId: incidentId,
        idempotencyKey: `INCIDENT:${incidentId}:${rawEventType}:${engineStatus}`,
        payload: {
            incident_id: incidentId,
            event_id: eventId,
            astronaut_id: astronautId,
            severity,
            event_type: rawEventType,
            engine_status: engineStatus,
            updated_at: now
        }
    });

    const latest = await dbGet('SELECT * FROM incidents WHERE incident_id = ?', [incidentId]);
    return {
        isNew,
        duplicate: !isNew,
        incident: latest
    };
}

module.exports = {
    recordTimelineMilestone,
    getIncidentTimeline,
    upsertIncidentFromPayload
};
