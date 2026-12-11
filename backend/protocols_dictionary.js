const { dbGet, dbAll, dbRun } = require('./db_helpers');

/**
 * Verified space-medicine procedural & monitoring reference dictionary.
 * Strictly observational, sensor-verification, environmental, and flight-surgeon
 * review protocols — contains NO medication dosages or clinical prescriptions.
 */
const PROTOCOL_CATALOG = {
    TACHYCARDIA_CARDIOVASCULAR: {
        event_type: 'TACHYCARDIA_CARDIOVASCULAR',
        protocol_name: 'Cardiovascular Telemetry & Activity Verification Protocol',
        protocol_source: 'NASA HRP Risk of Cardiovascular Adaptations / ISS Flight Crew Health Stabilization Program',
        protocol_version: 'STD-3001-CV-2.1',
        action_summary: 'Cross-check elevated heart rate against scheduled EVA/exercise log, instruct crew member to rest in seated/neutral posture for 10 minutes, verify optical/ECG sensor contact, and repeat 3-lead or wearable HR trend review.'
    },
    HYPOXIA_SPO2_DEVIATION: {
        event_type: 'HYPOXIA_SPO2_DEVIATION',
        protocol_name: 'Pulse Oximetry & Cabin Atmosphere Verification Protocol',
        protocol_source: 'NASA-STD-3001 Vol. 2 (Atmospheric & Oxygenation Monitoring) / ISS Medical Flight Rules',
        protocol_version: 'STD-3001-O2-3.0',
        action_summary: 'Verify pulse oximeter probe placement and signal quality index, inspect cabin/suit ppO2 and ppCO2 telemetry, instruct crew member to perform slow controlled breathing check, and escalate to Flight Surgeon if SpO2 deviation persists.'
    },
    THERMAL_STRESS: {
        event_type: 'THERMAL_STRESS',
        protocol_name: 'Crew Thermoregulation & Cooling Loop Check Protocol',
        protocol_source: 'NASA HRP Thermoregulation & EVA Suit Thermal Control Guidelines',
        protocol_version: 'HRP-THM-1.4',
        action_summary: 'Verify skin thermistor placement against ambient cabin/suit temperature, assess hydration intake log and recent workload, inspect Liquid Cooling and Ventilation Garment (LCVG) flow if suited, and continue 15-minute thermal monitoring.'
    },
    RESPIRATORY_DEVIATION: {
        event_type: 'RESPIRATORY_DEVIATION',
        protocol_name: 'Respiratory Rate & Cabin Air Quality Check Protocol',
        protocol_source: 'ISS Environmental Control and Life Support (ECLSS) Medical Monitoring Reference',
        protocol_version: 'ECLSS-MED-2.0',
        action_summary: 'Confirm respiratory belt/impedance sensor integrity, verify cabin CO2 partial pressure readings, evaluate for post-exercise recovery lag, and schedule crew status check-in.'
    },
    CIRCADIAN_SLEEP_DISRUPTION: {
        event_type: 'CIRCADIAN_SLEEP_DISRUPTION',
        protocol_name: 'Sleep Loss & Circadian Countermeasure Review Protocol',
        protocol_source: 'NASA HRP Evidence Report: Sleep Loss & Circadian Desynchronization (NTRS 20160003864 / 20140003280)',
        protocol_version: 'NTRS-2016-SLP-1.2',
        action_summary: 'Review 72-hour sleep-wake log and HRV recovery trend, evaluate workload scheduling for non-critical task deferral, verify cabin lighting/quiet-hours compliance, and flag for Flight Surgeon fatigue assessment.'
    },
    SUSTAINED_DRIFT_REVIEW: {
        event_type: 'SUSTAINED_DRIFT_REVIEW',
        protocol_name: 'Sustained Multi-Hour Physiological Drift Escalation Protocol',
        protocol_source: 'ASTROHEALTH / ISS Medical Operations Flight Rules — Longitudinal Telemetry Review',
        protocol_version: 'OPS-DRIFT-2.1',
        action_summary: 'Compile multi-hour baseline comparison across all vital streams, rule out sensor calibration drift or artifact runs, initiate structured crew health check-in, and maintain continuous Flight Surgeon monitoring.'
    },
    GENERAL_ANOMALY_REVIEW: {
        event_type: 'GENERAL_ANOMALY_REVIEW',
        protocol_name: 'General Biometric Anomaly Verification & Medical Review Protocol',
        protocol_source: 'ISS Medical Operations Crew Health Monitoring Standard Operating Procedure',
        protocol_version: 'MED-SOP-1.0',
        action_summary: 'Verify telemetry stream data quality (exclude sensor dropouts/flatlines), compare current reading against astronaut circadian baseline, confirm crew subjective wellness via private medical check-in, and document outcome.'
    }
};

function classifyProtocolKeys(payload = {}, fallbackEventType = '') {
    const keys = new Set();
    const event = payload.event || {};
    const vitalsInvolved = Array.isArray(event.vitals_involved) ? event.vitals_involved : [];
    const explanation = `${event.explanation || ''} ${payload.explanation || ''} ${fallbackEventType || ''}`.toLowerCase();

    for (const item of vitalsInvolved) {
        const vital = String(item.vital || '').toLowerCase();
        const dir = String(item.direction || '').toLowerCase();
        const peakZ = Number(item.peak_zscore ?? item.mean_zscore ?? 0);

        if (vital.includes('heart_rate')) {
            if (dir === 'high' || peakZ >= 0) {
                keys.add('TACHYCARDIA_CARDIOVASCULAR');
            } else {
                keys.add('GENERAL_ANOMALY_REVIEW');
            }
        } else if (vital.includes('spo2')) {
            keys.add('HYPOXIA_SPO2_DEVIATION');
        } else if (vital.includes('temp')) {
            keys.add('THERMAL_STRESS');
        } else if (vital.includes('resp')) {
            keys.add('RESPIRATORY_DEVIATION');
        } else if (vital.includes('hrv')) {
            keys.add('CIRCADIAN_SLEEP_DISRUPTION');
        }
    }

    if (explanation.includes('tachycardia') || explanation.includes('heart rate') || explanation.includes('hr ')) {
        keys.add('TACHYCARDIA_CARDIOVASCULAR');
    }
    if (explanation.includes('hypoxia') || explanation.includes('spo2') || explanation.includes('oxygen')) {
        keys.add('HYPOXIA_SPO2_DEVIATION');
    }
    if (explanation.includes('temp') || explanation.includes('thermal') || explanation.includes('fever')) {
        keys.add('THERMAL_STRESS');
    }
    if (explanation.includes('sleep') || explanation.includes('circadian') || explanation.includes('hrv')) {
        keys.add('CIRCADIAN_SLEEP_DISRUPTION');
    }
    if (explanation.includes('resp')) {
        keys.add('RESPIRATORY_DEVIATION');
    }
    if (event.type === 'SUSTAINED_DRIFT' || String(fallbackEventType).toUpperCase() === 'HEALTH_EVENT_ESCALATED') {
        keys.add('SUSTAINED_DRIFT_REVIEW');
    }

    if (keys.size === 0) {
        keys.add('GENERAL_ANOMALY_REVIEW');
    }

    return Array.from(keys).map((k) => PROTOCOL_CATALOG[k]);
}

async function ensureRecommendedActionsForIncident(incidentId, payload = {}, eventType = '', enqueueOutboxFn = null) {
    const existing = await dbAll(
        'SELECT * FROM recommended_actions WHERE incident_id = ? ORDER BY id ASC',
        [incidentId]
    );
    if (existing.length > 0) {
        return existing;
    }

    const protocols = classifyProtocolKeys(payload, eventType);
    const now = new Date().toISOString();
    const created = [];

    for (const proto of protocols) {
        const res = await dbRun(
            `INSERT INTO recommended_actions
             (incident_id, event_type, protocol_name, protocol_source, protocol_version, action_summary, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?)`,
            [
                incidentId,
                proto.event_type,
                proto.protocol_name,
                proto.protocol_source,
                proto.protocol_version,
                proto.action_summary,
                now,
                now
            ]
        );

        const row = await dbGet('SELECT * FROM recommended_actions WHERE id = ?', [res.lastID]);
        if (row) {
            created.push(row);
            if (typeof enqueueOutboxFn === 'function') {
                await enqueueOutboxFn({
                    entityType: 'ACTION',
                    entityId: String(row.id),
                    idempotencyKey: `ACTION_CREATED:${incidentId}:${row.id}:${proto.event_type}`,
                    payload: {
                        action_id: row.id,
                        incident_id: incidentId,
                        event_type: proto.event_type,
                        protocol_name: proto.protocol_name,
                        protocol_source: proto.protocol_source,
                        protocol_version: proto.protocol_version,
                        status: row.status,
                        created_at: now
                    }
                });
            }
        }
    }

    return created;
}

module.exports = {
    PROTOCOL_CATALOG,
    classifyProtocolKeys,
    ensureRecommendedActionsForIncident
};
