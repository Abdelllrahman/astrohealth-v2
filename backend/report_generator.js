const fs = require('fs');
const path = require('path');
const { dbGet, dbAll, dbRun } = require('./db_helpers');
const { enqueueOutbox, getSyncStatus } = require('./sync_service');
const { getIncidentTimeline, recordTimelineMilestone } = require('./incident_service');

const REPORTS_DIR = path.resolve(__dirname, 'reports');

function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function safeParseJson(value, fallback = null) {
    if (!value) return fallback;
    if (typeof value === 'object') return value;
    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
}

function fmtNum(val, digits = 1) {
    if (val === null || val === undefined || val === '') return '—';
    const n = Number(val);
    return Number.isFinite(n) ? n.toFixed(digits) : '—';
}

function buildBaselineComparisonRows(payload, latestVitalRow, baselineRow) {
    const event = payload?.event || {};
    const vitalsInvolved = Array.isArray(event.vitals_involved) ? event.vitals_involved : [];
    const involvedByVital = new Map(
        vitalsInvolved.map((v) => [String(v.vital || '').toLowerCase(), v])
    );

    const baselineData = safeParseJson(baselineRow?.baseline_json, {}) || {};
    const baselineMetrics = safeParseJson(baselineRow?.metrics_json, baselineData.metrics || {}) || {};
    const zscores = safeParseJson(latestVitalRow?.zscores_json, {}) || {};
    const expected = safeParseJson(latestVitalRow?.expected_json, {}) || {};

    const specs = [
        { key: 'heart_rate_bpm', label: 'Heart Rate', unit: 'BPM', rowKey: 'heart_rate', digits: 1 },
        { key: 'spo2_pct', label: 'Blood Oxygen (SpO2)', unit: '%', rowKey: 'spo2', digits: 1 },
        { key: 'skin_temp_c', label: 'Skin Temperature', unit: '°C', rowKey: 'temperature', digits: 2 },
        { key: 'hrv_ms', label: 'Heart Rate Variability (HRV)', unit: 'ms', rowKey: 'hrv', digits: 1 },
        { key: 'resp_rate_bpm', label: 'Respiratory Rate', unit: 'br/min', rowKey: 'respiratory_rate', digits: 1 }
    ];

    return specs.map((spec) => {
        const inv = involvedByVital.get(spec.key) || {};
        const metric = baselineMetrics[spec.key] || {};
        const observedVal = inv.observed_mean ?? (latestVitalRow ? latestVitalRow[spec.rowKey === 'temperature' ? 'skin_temp' : spec.rowKey] : null);
        const expectedVal = inv.expected_mean ?? expected[spec.key] ?? metric.mean ?? null;
        const sigmaVal = inv.baseline_sigma ?? metric.std ?? null;
        const zVal = inv.peak_zscore ?? inv.mean_zscore ?? zscores[spec.key] ?? null;

        let status = 'NOMINAL';
        if (zVal !== null && zVal !== undefined && Number.isFinite(Number(zVal))) {
            const absZ = Math.abs(Number(zVal));
            if (absZ >= 3.5) status = 'HIGH DEVIATION';
            else if (absZ >= 2.0) status = 'ELEVATED';
        }

        return {
            label: spec.label,
            unit: spec.unit,
            observed: fmtNum(observedVal, spec.digits),
            expected: fmtNum(expectedVal, spec.digits),
            sigma: sigmaVal != null ? `±${fmtNum(sigmaVal, spec.digits)}` : '—',
            normalRange: (metric.normal_min != null && metric.normal_max != null)
                ? `${fmtNum(metric.normal_min, spec.digits)} – ${fmtNum(metric.normal_max, spec.digits)}`
                : '—',
            zscore: zVal != null && Number.isFinite(Number(zVal)) ? Number(zVal).toFixed(2) : '—',
            status
        };
    });
}

function renderReportHtml({
    incident,
    payload,
    baselineRow,
    vitalsRows,
    timelineData,
    actions,
    auditLogs,
    syncStatus,
    generatedAt
}) {
    const event = payload?.event || {};
    const latestVital = vitalsRows[0] || null;
    const comparisonRows = buildBaselineComparisonRows(payload, latestVital, baselineRow);
    const triggeredBy = event.triggered_by || {};
    const auditByAction = new Map();
    for (const log of auditLogs) {
        if (!auditByAction.has(log.action_id)) auditByAction.set(log.action_id, []);
        auditByAction.get(log.action_id).push(log);
    }

    const stagesHtml = (timelineData?.stages || []).map((stage) => `
        <tr>
            <td><strong>${escapeHtml(stage.label)}</strong></td>
            <td><span class="badge ${stage.completed ? 'badge-ok' : 'badge-muted'}">${stage.completed ? 'COMPLETED' : 'PENDING'}</span></td>
            <td>${escapeHtml(stage.timestamp ? new Date(stage.timestamp).toISOString() : '—')}</td>
        </tr>
    `).join('');

    const comparisonHtml = comparisonRows.map((row) => `
        <tr>
            <td><strong>${escapeHtml(row.label)}</strong></td>
            <td>${escapeHtml(row.observed)} ${escapeHtml(row.unit)}</td>
            <td>${escapeHtml(row.expected)} ${escapeHtml(row.unit)}</td>
            <td>${escapeHtml(row.sigma)}</td>
            <td>${escapeHtml(row.normalRange)}</td>
            <td>${escapeHtml(row.zscore)}</td>
            <td><span class="badge ${row.status === 'HIGH DEVIATION' ? 'badge-high' : row.status === 'ELEVATED' ? 'badge-warn' : 'badge-ok'}">${escapeHtml(row.status)}</span></td>
        </tr>
    `).join('');

    const actionsHtml = actions.length === 0
        ? '<p class="muted">No protocol-based actions recorded for this incident.</p>'
        : actions.map((act) => {
            const logs = auditByAction.get(act.id) || [];
            const logsHtml = logs.length
                ? logs.map((l) => `<li><strong>${escapeHtml(l.decision)}</strong> by ${escapeHtml(l.reviewer_name)} at ${escapeHtml(l.created_at)}${l.notes ? ` — "${escapeHtml(l.notes)}"` : ''}</li>`).join('')
                : '<li class="muted">Awaiting medical officer decision.</li>';

            return `
                <div class="protocol-card">
                    <div class="protocol-head">
                        <div>
                            <strong>${escapeHtml(act.protocol_name)}</strong>
                            <div class="meta-line">Source: ${escapeHtml(act.protocol_source)} · Version: ${escapeHtml(act.protocol_version)}</div>
                        </div>
                        <span class="badge ${act.status === 'APPROVED' || act.status === 'SENT' ? 'badge-ok' : act.status === 'REJECTED' ? 'badge-high' : 'badge-warn'}">${escapeHtml(act.status)}</span>
                    </div>
                    <p>${escapeHtml(act.action_summary)}</p>
                    <div class="audit-block">
                        <strong>Audit Trail:</strong>
                        <ul>${logsHtml}</ul>
                    </div>
                </div>
            `;
        }).join('');

    const recentReadingsHtml = vitalsRows.slice(0, 6).map((v) => `
        <tr>
            <td>${escapeHtml(v.timestamp)}</td>
            <td>${fmtNum(v.heart_rate, 1)}</td>
            <td>${fmtNum(v.spo2, 1)}</td>
            <td>${fmtNum(v.skin_temp, 2)}</td>
            <td>${fmtNum(v.hrv, 1)}</td>
            <td>${fmtNum(v.respiratory_rate, 1)}</td>
            <td>${fmtNum(v.anomaly_score, 2)}</td>
        </tr>
    `).join('') || '<tr><td colspan="7" class="muted">No local SQLite vitals snapshots recorded near this event yet.</td></tr>';

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>ASTROHEALTH Case Report — ${escapeHtml(incident.incident_id)}</title>
<style>
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; background: #f8fafc; margin: 0; padding: 28px; line-height: 1.5; }
    .report-shell { max-width: 960px; margin: 0 auto; background: #ffffff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 32px; }
    .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0284c7; padding-bottom: 16px; margin-bottom: 18px; gap: 16px; }
    .brand { font-size: 22px; font-weight: 800; color: #0369a1; letter-spacing: 0.04em; }
    .subtitle { font-size: 13px; color: #475569; margin-top: 2px; }
    .header-meta { text-align: right; font-size: 12px; color: #334155; }
    .disclaimer { background: #fef3c7; border: 1px solid #f59e0b; border-left: 5px solid #d97706; color: #78350f; padding: 12px 16px; border-radius: 6px; font-size: 12.5px; margin-bottom: 22px; }
    h2 { font-size: 15px; text-transform: uppercase; letter-spacing: 0.05em; color: #0f172a; border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; margin: 24px 0 12px; }
    .grid-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 12px; }
    .kv { background: #f1f5f9; border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px 12px; }
    .kv span { display: block; font-size: 11px; color: #64748b; text-transform: uppercase; }
    .kv strong { font-size: 14px; color: #0f172a; }
    table { width: 100%; border-collapse: collapse; font-size: 12.5px; margin-top: 8px; }
    th, td { border: 1px solid #e2e8f0; padding: 8px 10px; text-align: left; }
    th { background: #f1f5f9; color: #334155; font-weight: 700; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; }
    .badge-ok { background: #dcfce7; color: #166534; }
    .badge-warn { background: #fef3c7; color: #92400e; }
    .badge-high { background: #fee2e2; color: #991b1b; }
    .badge-muted { background: #e2e8f0; color: #475569; }
    .protocol-card { border: 1px solid #cbd5e1; border-radius: 8px; padding: 14px; margin-bottom: 12px; background: #f8fafc; }
    .protocol-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 8px; }
    .meta-line { font-size: 11.5px; color: #475569; margin-top: 2px; }
    .audit-block { font-size: 12px; margin-top: 8px; }
    .audit-block ul { margin: 4px 0 0 18px; padding: 0; }
    .muted { color: #64748b; font-size: 12.5px; }
    .footer { margin-top: 28px; padding-top: 12px; border-top: 1px solid #e2e8f0; font-size: 11px; color: #64748b; display: flex; justify-content: space-between; }
    @media print {
        body { background: #ffffff; padding: 0; }
        .report-shell { border: none; padding: 12px; }
    }
</style>
</head>
<body>
<div class="report-shell">
    <div class="header">
        <div>
            <div class="brand">ASTROHEALTH · DETERMINISTIC OFFLINE CASE REPORT</div>
            <div class="subtitle">Orbital Crew Health Monitoring &amp; Medical Operations Platform</div>
        </div>
        <div class="header-meta">
            <div><strong>Incident ID:</strong> ${escapeHtml(incident.incident_id)}</div>
            <div><strong>Event ID:</strong> ${escapeHtml(incident.event_id)}</div>
            <div><strong>Generated (UTC):</strong> ${escapeHtml(generatedAt)}</div>
            <div><strong>Link Mode:</strong> ${escapeHtml(syncStatus.connection_mode)} · <strong>AI:</strong> ${escapeHtml(syncStatus.ai_service_status)}</div>
        </div>
    </div>

    <div class="disclaimer">
        <strong>RESEARCH PROTOTYPE NOTICE:</strong> This report was generated deterministically offline from local SQLite telemetry and operational logs (zero AI or internet dependency). It is a <strong>Research Prototype</strong> and is <strong>NOT</strong> an official medical document, clinical diagnosis, or NASA-certified flight record.
    </div>

    <h2>1. Astronaut &amp; Incident Summary</h2>
    <div class="grid-4">
        <div class="kv"><span>Astronaut ID</span><strong>${escapeHtml(incident.astronaut_id)}</strong></div>
        <div class="kv"><span>Severity</span><strong>${escapeHtml(incident.severity)}</strong></div>
        <div class="kv"><span>Medical Review Status</span><strong>${escapeHtml(incident.status)}</strong></div>
        <div class="kv"><span>Engine Event Status</span><strong>${escapeHtml(incident.engine_status)}</strong></div>
    </div>
    <div class="grid-4">
        <div class="kv"><span>Event Classification</span><strong>${escapeHtml(incident.event_type || event.type || 'HEALTH_REVIEW_REQUIRED')}</strong></div>
        <div class="kv"><span>Anomaly Score</span><strong>${event.anomaly_score != null ? Number(event.anomaly_score).toFixed(2) : '—'}</strong></div>
        <div class="kv"><span>Peak Z-Score</span><strong>${event.peak_zscore != null ? Number(event.peak_zscore).toFixed(2) : '—'}</strong></div>
        <div class="kv"><span>Detectors Triggered</span><strong>${escapeHtml([triggeredBy.stat && 'STAT', triggeredBy.trend && 'TREND', triggeredBy.ml && 'ML'].filter(Boolean).join(' + ') || 'HYBRID')}</strong></div>
    </div>
    <p><strong>Engine Explanation:</strong> ${escapeHtml(event.explanation || payload?.explanation || 'No explanation recorded in payload.')}</p>

    <h2>2. Vitals at Event Time vs. Personal Baseline</h2>
    <table>
        <thead>
            <tr>
                <th>Metric</th>
                <th>Observed</th>
                <th>Expected / Baseline</th>
                <th>Residual Sigma</th>
                <th>Normal Envelope (±2σ)</th>
                <th>Z-Score</th>
                <th>Status</th>
            </tr>
        </thead>
        <tbody>${comparisonHtml}</tbody>
    </table>

    <h2>3. Local SQLite Telemetry Snapshots (Around Incident)</h2>
    <table>
        <thead>
            <tr>
                <th>Timestamp</th>
                <th>HR (BPM)</th>
                <th>SpO2 (%)</th>
                <th>Temp (°C)</th>
                <th>HRV (ms)</th>
                <th>Resp (br/min)</th>
                <th>Anomaly Score</th>
            </tr>
        </thead>
        <tbody>${recentReadingsHtml}</tbody>
    </table>

    <h2>4. Incident Lifecycle Timeline</h2>
    <table>
        <thead>
            <tr>
                <th>Milestone</th>
                <th>State</th>
                <th>Timestamp (UTC)</th>
            </tr>
        </thead>
        <tbody>${stagesHtml}</tbody>
    </table>

    <h2>5. Protocol-Based Recommended Actions &amp; Medical Audit Log</h2>
    ${actionsHtml}

    <div class="footer">
        <span>ASTROHEALTH Offline Report Engine v1.0 · Deterministic SQLite Snapshot</span>
        <span>Incident ${escapeHtml(incident.incident_id)} · Astronaut ${escapeHtml(incident.astronaut_id)}</span>
    </div>
</div>
</body>
</html>`;
}

async function generateOfflineReport(incidentId) {
    const incident = await dbGet('SELECT * FROM incidents WHERE incident_id = ?', [incidentId]);
    if (!incident) {
        const err = new Error('Incident not found');
        err.statusCode = 404;
        throw err;
    }

    const payload = safeParseJson(incident.payload_json, {}) || {};
    const baselineRow = await dbGet(
        'SELECT * FROM astronaut_baselines WHERE astronaut_id = ?',
        [incident.astronaut_id]
    );

    const targetTime = incident.detected_at || incident.created_at;
    let vitalsRows = await dbAll(
        `SELECT * FROM vitals_history
         WHERE astronaut_id = ? AND timestamp <= ?
         ORDER BY timestamp DESC LIMIT 10`,
        [incident.astronaut_id, targetTime]
    );

    if (vitalsRows.length === 0) {
        vitalsRows = await dbAll(
            `SELECT * FROM vitals_history
             WHERE astronaut_id = ?
             ORDER BY timestamp DESC LIMIT 10`,
            [incident.astronaut_id]
        );
    }

    const timelineData = await getIncidentTimeline(incidentId);
    const actions = await dbAll(
        'SELECT * FROM recommended_actions WHERE incident_id = ? ORDER BY id ASC',
        [incidentId]
    );
    const auditLogs = await dbAll(
        'SELECT * FROM action_audit_log WHERE incident_id = ? ORDER BY created_at ASC, id ASC',
        [incidentId]
    );
    const syncStatus = await getSyncStatus();

    const generatedAt = new Date().toISOString();
    const reportHtml = renderReportHtml({
        incident,
        payload,
        baselineRow,
        vitalsRows,
        timelineData,
        actions,
        auditLogs,
        syncStatus,
        generatedAt
    });

    if (!fs.existsSync(REPORTS_DIR)) {
        fs.mkdirSync(REPORTS_DIR, { recursive: true });
    }

    const safeStamp = generatedAt.replace(/[:.]/g, '-');
    const filename = `ASTROHEALTH_${incident.incident_id}_${safeStamp}.html`;
    const filePath = path.join(REPORTS_DIR, filename);
    fs.writeFileSync(filePath, reportHtml, 'utf8');

    const insertRes = await dbRun(
        `INSERT INTO offline_reports (incident_id, report_html, file_path, generated_at, sync_status)
         VALUES (?, ?, ?, ?, 'PENDING')`,
        [incidentId, reportHtml, filePath, generatedAt]
    );

    const reportId = insertRes.lastID;
    await enqueueOutbox({
        entityType: 'REPORT',
        entityId: String(reportId),
        idempotencyKey: `REPORT:${incidentId}:${reportId}`,
        payload: {
            report_id: reportId,
            incident_id: incidentId,
            astronaut_id: incident.astronaut_id,
            file_path: filePath,
            generated_at: generatedAt
        }
    });

    await recordTimelineMilestone({
        incidentId,
        milestone: 'OFFLINE_REPORT_GENERATED',
        status: incident.status,
        actor: 'OFFLINE_REPORT_ENGINE',
        notes: `Deterministic HTML medical case report #${reportId} generated and queued for sync`,
        occurredAt: generatedAt
    });

    const record = await dbGet('SELECT * FROM offline_reports WHERE id = ?', [reportId]);
    return record;
}

async function getLatestOfflineReport(incidentId) {
    return dbGet(
        'SELECT * FROM offline_reports WHERE incident_id = ? ORDER BY id DESC LIMIT 1',
        [incidentId]
    );
}

module.exports = {
    generateOfflineReport,
    getLatestOfflineReport
};
