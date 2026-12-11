import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import axios from 'axios';
import { API_URL } from '../../config';
import { useAuth } from '../../context/AuthContext';
import './IncidentCaseModal.css';

const formatUtc = (ts) => {
    if (!ts) return '—';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return String(ts);
    return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
};

const PrintCaseSheet = ({ incident, timeline, actions, auditLog, syncStatus, vitals }) => {
    if (!incident) return null;
    const printedAt = new Date().toISOString();
    const stages = timeline?.stages || [];

    return createPortal(
        <div className="astro-print-portal" aria-hidden="true">
            <div className="print-header">
                <div>
                    <div className="print-brand">ASTROHEALTH</div>
                    <div className="print-sub">Orbital Crew Health Monitoring &amp; Medical Operations Platform</div>
                </div>
                <div className="print-meta">
                    <div><strong>Incident ID:</strong> {incident.incident_id}</div>
                    <div><strong>Event ID:</strong> {incident.event_id}</div>
                    <div><strong>Generated:</strong> {formatUtc(printedAt)}</div>
                    <div>
                        <strong>Sync Mode:</strong> {syncStatus?.connection_mode || 'ONLINE'} ·{' '}
                        <strong>Pending Outbox:</strong> {syncStatus?.pending_outbox_count ?? 0}
                    </div>
                </div>
            </div>

            <div className="print-disclaimer">
                <strong>RESEARCH PROTOTYPE NOTICE:</strong> Research Prototype — Not an official medical document or NASA-certified record.
                Telemetry and assessments shown in this printout are for research and operational demonstration only.
            </div>

            <div className="print-section-title">1. Incident &amp; Astronaut Summary</div>
            <div className="print-grid">
                <div className="print-kv"><span>Astronaut ID</span><strong>{incident.astronaut_id}</strong></div>
                <div className="print-kv"><span>Severity</span><strong>{incident.severity}</strong></div>
                <div className="print-kv"><span>Review Status</span><strong>{incident.status}</strong></div>
                <div className="print-kv"><span>Engine Status</span><strong>{incident.engine_status || 'ACTIVE'}</strong></div>
            </div>
            {incident.event_summary?.explanation && (
                <p style={{ margin: '4px 0 8px' }}>
                    <strong>Engine Assessment:</strong> {incident.event_summary.explanation}
                </p>
            )}

            <div className="print-section-title">2. Key Vital Signs Snapshot</div>
            <div className="print-grid">
                <div className="print-kv"><span>Heart Rate</span><strong>{vitals?.heart_rate != null ? `${Number(vitals.heart_rate).toFixed(1)} BPM` : '—'}</strong></div>
                <div className="print-kv"><span>SpO2</span><strong>{vitals?.spo2 != null ? `${Number(vitals.spo2).toFixed(1)} %` : '—'}</strong></div>
                <div className="print-kv"><span>Skin Temp</span><strong>{vitals?.temperature != null ? `${Number(vitals.temperature).toFixed(2)} °C` : '—'}</strong></div>
                <div className="print-kv"><span>HRV / Resp Rate</span><strong>{vitals?.hrv != null ? `${Number(vitals.hrv).toFixed(0)} ms` : '—'} / {vitals?.respiratory_rate != null ? `${Number(vitals.respiratory_rate).toFixed(1)} br/m` : '—'}</strong></div>
            </div>

            <div className="print-section-title">3. Incident Lifecycle Timeline</div>
            <table className="print-table">
                <thead>
                    <tr>
                        <th>Stage</th>
                        <th>State</th>
                        <th>Timestamp (UTC)</th>
                    </tr>
                </thead>
                <tbody>
                    {stages.map((st) => (
                        <tr key={st.key}>
                            <td><strong>{st.label}</strong></td>
                            <td>{st.completed ? 'COMPLETED' : 'PENDING'}</td>
                            <td>{formatUtc(st.timestamp)}</td>
                        </tr>
                    ))}
                </tbody>
            </table>

            <div className="print-section-title">4. Protocol-Based Recommended Actions &amp; Audit Decisions</div>
            <table className="print-table">
                <thead>
                    <tr>
                        <th>Protocol Name</th>
                        <th>Reference &amp; Version</th>
                        <th>Status</th>
                        <th>Action Summary</th>
                    </tr>
                </thead>
                <tbody>
                    {actions.length === 0 ? (
                        <tr><td colSpan={4}>No protocol-based actions attached to this incident.</td></tr>
                    ) : actions.map((a) => (
                        <tr key={a.id}>
                            <td><strong>{a.protocol_name}</strong></td>
                            <td>{a.protocol_source} ({a.protocol_version})</td>
                            <td><strong>{a.status}</strong></td>
                            <td>{a.action_summary}</td>
                        </tr>
                    ))}
                </tbody>
            </table>

            {auditLog.length > 0 && (
                <>
                    <div className="print-section-title">5. Medical Officer Audit Log</div>
                    <table className="print-table">
                        <thead>
                            <tr>
                                <th>Decision</th>
                                <th>Reviewer</th>
                                <th>Notes</th>
                                <th>Timestamp (UTC)</th>
                            </tr>
                        </thead>
                        <tbody>
                            {auditLog.map((entry) => (
                                <tr key={entry.id}>
                                    <td><strong>{entry.decision}</strong></td>
                                    <td>{entry.reviewer_name}</td>
                                    <td>{entry.notes || '—'}</td>
                                    <td>{formatUtc(entry.created_at)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </>
            )}

            <div className="print-footer">
                <span>ASTROHEALTH · Research Prototype — Not an official medical document or NASA-certified record.</span>
                <span>{incident.incident_id} · {incident.astronaut_id}</span>
            </div>
        </div>,
        document.body
    );
};

const IncidentCaseModal = ({
    incident,
    initialTab = 'timeline',
    vitals = null,
    syncStatus = null,
    onClose,
    onSyncRefresh,
    onIncidentUpdated
}) => {
    const { user } = useAuth();
    const [activeTab, setActiveTab] = useState(initialTab);
    const [timeline, setTimeline] = useState(null);
    const [actions, setActions] = useState([]);
    const [auditLog, setAuditLog] = useState([]);
    const [report, setReport] = useState(null);
    const [loading, setLoading] = useState(true);
    const [busyActionId, setBusyActionId] = useState(null);
    const [generatingReport, setGeneratingReport] = useState(false);
    const [reviewerName, setReviewerName] = useState(user?.username || 'Dr. Dhushyanth C');
    const [decisionNotes, setDecisionNotes] = useState('');
    const [feedback, setFeedback] = useState(null);

    const incidentId = incident?.incident_id;

    const loadCaseDetails = useCallback(async () => {
        if (!incidentId) return;
        setLoading(true);
        try {
            const [tlRes, actRes] = await Promise.all([
                axios.get(`${API_URL}/api/incidents/${encodeURIComponent(incidentId)}/timeline`, { timeout: 8000 }),
                axios.get(`${API_URL}/api/incidents/${encodeURIComponent(incidentId)}/recommended-actions`, { timeout: 8000 })
            ]);
            setTimeline(tlRes.data);
            setActions(Array.isArray(actRes.data?.actions) ? actRes.data.actions : []);
            setAuditLog(Array.isArray(actRes.data?.audit_log) ? actRes.data.audit_log : []);

            try {
                const repRes = await axios.get(`${API_URL}/api/incidents/${encodeURIComponent(incidentId)}/report`, { timeout: 8000 });
                setReport(repRes.data?.report || null);
            } catch {
                setReport(null);
            }
        } catch (err) {
            setFeedback({
                isError: true,
                text: err.response?.data?.error || 'Failed to load incident case details.'
            });
        } finally {
            setLoading(false);
        }
    }, [incidentId]);

    useEffect(() => {
        setActiveTab(initialTab);
        setFeedback(null);
        loadCaseDetails();
    }, [incidentId, initialTab, loadCaseDetails]);

    useEffect(() => {
        if (!incidentId) return undefined;
        const prevOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';

        const handleKeyDown = (e) => {
            if (e.key === 'Escape') {
                onClose?.();
            }
        };
        window.addEventListener('keydown', handleKeyDown);

        return () => {
            document.body.style.overflow = prevOverflow;
            window.removeEventListener('keydown', handleKeyDown);
        };
    }, [incidentId, onClose]);

    const handleActionDecision = async (actionId, decision) => {
        if (!reviewerName.trim()) {
            setFeedback({ isError: true, text: 'Reviewer name is required for audit logging.' });
            return;
        }
        setBusyActionId(actionId);
        setFeedback(null);
        try {
            const res = await axios.post(
                `${API_URL}/api/actions/${actionId}/decision`,
                {
                    decision,
                    reviewer_name: reviewerName.trim(),
                    notes: decisionNotes.trim() || undefined
                },
                { timeout: 10000 }
            );
            if (res.data?.success) {
                setFeedback({
                    isError: false,
                    text: `Protocol action #${actionId} marked ${decision} and queued in sync outbox.`
                });
                setDecisionNotes('');
                await loadCaseDetails();
                onSyncRefresh?.();
                onIncidentUpdated?.();
            }
        } catch (err) {
            setFeedback({
                isError: true,
                text: err.response?.data?.error || 'Failed to record action decision.'
            });
        } finally {
            setBusyActionId(null);
        }
    };

    const handleGenerateReport = async () => {
        if (!incidentId) return;
        setGeneratingReport(true);
        setFeedback(null);
        try {
            const res = await axios.post(
                `${API_URL}/api/incidents/${encodeURIComponent(incidentId)}/report`,
                {},
                { timeout: 12000 }
            );
            if (res.data?.report) {
                setReport(res.data.report);
                setActiveTab('report');
                setFeedback({
                    isError: false,
                    text: `Deterministic offline HTML report #${res.data.report.id} generated and queued in outbox.`
                });
                await loadCaseDetails();
                onSyncRefresh?.();
                onIncidentUpdated?.();
            }
        } catch (err) {
            setFeedback({
                isError: true,
                text: err.response?.data?.error || 'Failed to generate offline report.'
            });
        } finally {
            setGeneratingReport(false);
        }
    };

    const handleOpenHtmlTab = () => {
        if (!report?.report_html) return;
        const blob = new Blob([report.report_html], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        window.open(url, '_blank', 'noopener,noreferrer');
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    };

    const handlePrintCase = () => {
        window.print();
    };

    if (!incident) return null;

    return (
        <>
            <div className="icm-backdrop" role="dialog" aria-modal="true" aria-label={`Incident Case ${incident.incident_id}`} onClick={onClose}>
                <div className="icm-modal" onClick={(e) => e.stopPropagation()}>
                    <div className="icm-head">
                        <div className="icm-title-group">
                            <h2>Incident Case Inspection · {incident.incident_id}</h2>
                            <div className="icm-subtitle">
                                <span>Astronaut: <strong>{incident.astronaut_id}</strong></span>
                                <span>Severity: <strong>{incident.severity}</strong></span>
                                <span>Status: <strong>{incident.status}</strong></span>
                                <span>Link: <strong>{syncStatus?.connection_mode || 'ONLINE'}</strong></span>
                            </div>
                        </div>

                        <div className="icm-head-actions">
                            <button
                                type="button"
                                className="icm-btn icm-btn-print"
                                onClick={handlePrintCase}
                            >
                                Print Case / Save PDF
                            </button>
                            <button
                                type="button"
                                className="icm-btn"
                                disabled={generatingReport}
                                onClick={handleGenerateReport}
                            >
                                {generatingReport ? 'Generating...' : 'Generate Offline HTML Report'}
                            </button>
                            <button type="button" className="icm-close" aria-label="Close Case Inspection" onClick={onClose}>
                                ✕
                            </button>
                        </div>
                    </div>

                    <div className="icm-tabs" role="tablist">
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'timeline'}
                            className={`icm-tab${activeTab === 'timeline' ? ' is-active' : ''}`}
                            onClick={() => setActiveTab('timeline')}
                        >
                            Lifecycle Timeline
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'protocols'}
                            className={`icm-tab${activeTab === 'protocols' ? ' is-active' : ''}`}
                            onClick={() => setActiveTab('protocols')}
                        >
                            Protocol Actions &amp; Audit ({actions.length})
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'report'}
                            className={`icm-tab${activeTab === 'report' ? ' is-active' : ''}`}
                            onClick={() => setActiveTab('report')}
                        >
                            Offline Medical Report {report ? '✓' : ''}
                        </button>
                    </div>

                    <div className="icm-body">
                        <div className="icm-banner-warn">
                            <strong>Research Prototype:</strong> Reference monitoring protocols and deterministic offline reports are for
                            operational research only — not an official medical document or NASA-certified record.
                        </div>

                        {feedback && (
                            <div className={`icm-feedback${feedback.isError ? ' is-error' : ''}`}>
                                {feedback.text}
                            </div>
                        )}

                        {loading ? (
                            <div style={{ color: '#94a3b8', padding: '24px 0', textAlign: 'center' }}>
                                Loading local SQLite incident timeline and protocols...
                            </div>
                        ) : activeTab === 'timeline' ? (
                            <>
                                <div className="icm-stages">
                                    {(timeline?.stages || []).map((stage) => (
                                        <div key={stage.key} className={`icm-stage-card${stage.completed ? ' is-done' : ''}`}>
                                            <div className="icm-stage-pill">
                                                <span>{stage.completed ? '●' : '○'}</span>
                                                {stage.completed ? 'Completed' : 'Pending'}
                                            </div>
                                            <div className="icm-stage-label">{stage.label}</div>
                                            <div className="icm-stage-time">{formatUtc(stage.timestamp)}</div>
                                        </div>
                                    ))}
                                </div>

                                <div>
                                    <h4 style={{ margin: '4px 0 10px', fontSize: '0.78rem', textTransform: 'uppercase', letterSpacing: '0.08em', color: '#7dd3fc' }}>
                                        Chronological Event &amp; Action Log
                                    </h4>
                                    <div className="icm-timeline-list">
                                        {(timeline?.events || []).length === 0 ? (
                                            <div style={{ color: '#94a3b8', fontSize: '0.82rem' }}>No timeline log entries recorded yet.</div>
                                        ) : timeline.events.map((ev) => (
                                            <div key={ev.id} className="icm-timeline-item">
                                                <div>
                                                    <strong>{ev.milestone}</strong>
                                                    <div style={{ color: '#e2e8f0', marginTop: 2 }}>{ev.notes || ev.status}</div>
                                                    <div style={{ color: '#94a3b8', fontSize: '0.72rem', marginTop: 2 }}>Actor: {ev.actor || 'SYSTEM'}</div>
                                                </div>
                                                <div style={{ color: '#94a3b8', fontSize: '0.74rem', whiteSpace: 'nowrap' }}>
                                                    {formatUtc(ev.occurred_at)}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            </>
                        ) : activeTab === 'protocols' ? (
                            <>
                                <div className="icm-reviewer-bar">
                                    <label>
                                        Reviewer Name
                                        <input
                                            type="text"
                                            value={reviewerName}
                                            onChange={(e) => setReviewerName(e.target.value)}
                                            placeholder="Medical Officer name"
                                        />
                                    </label>
                                    <label>
                                        Decision Notes (Optional)
                                        <input
                                            type="text"
                                            value={decisionNotes}
                                            onChange={(e) => setDecisionNotes(e.target.value)}
                                            placeholder="Verification notes for audit log..."
                                        />
                                    </label>
                                </div>

                                {actions.length === 0 ? (
                                    <div style={{ color: '#94a3b8', fontSize: '0.86rem' }}>
                                        No protocol-based actions found for this incident.
                                    </div>
                                ) : actions.map((act) => (
                                    <div key={act.id} className="icm-action-card">
                                        <div className="icm-action-top">
                                            <div>
                                                <div className="icm-action-title">{act.protocol_name}</div>
                                                <div className="icm-action-source">
                                                    Source: {act.protocol_source} · Version: {act.protocol_version}
                                                </div>
                                            </div>
                                            <span className={`icm-status-chip is-${String(act.status || '').toLowerCase()}`}>
                                                {act.status}
                                            </span>
                                        </div>

                                        <p className="icm-action-summary">{act.action_summary}</p>

                                        <div className="icm-action-buttons">
                                            <button
                                                type="button"
                                                className="icm-btn icm-btn-approve"
                                                disabled={busyActionId === act.id || act.status === 'SENT'}
                                                onClick={() => handleActionDecision(act.id, 'APPROVED')}
                                            >
                                                {busyActionId === act.id ? 'Saving...' : 'Approve Protocol Action'}
                                            </button>
                                            <button
                                                type="button"
                                                className="icm-btn icm-btn-reject"
                                                disabled={busyActionId === act.id || act.status === 'SENT'}
                                                onClick={() => handleActionDecision(act.id, 'REJECTED')}
                                            >
                                                Reject
                                            </button>
                                        </div>
                                    </div>
                                ))}

                                <div className="icm-audit-box">
                                    <h4>Action Audit Log ({auditLog.length})</h4>
                                    {auditLog.length === 0 ? (
                                        <div style={{ color: '#94a3b8', fontSize: '0.8rem' }}>
                                            No approval or rejection decisions recorded yet.
                                        </div>
                                    ) : (
                                        <div className="icm-timeline-list">
                                            {auditLog.map((entry) => (
                                                <div key={entry.id} className="icm-timeline-item">
                                                    <div>
                                                        <strong>{entry.decision}</strong> · Action #{entry.action_id} · by {entry.reviewer_name}
                                                        {entry.notes && <div style={{ color: '#cbd5e1', marginTop: 2 }}>Notes: {entry.notes}</div>}
                                                    </div>
                                                    <div style={{ color: '#94a3b8', fontSize: '0.74rem', whiteSpace: 'nowrap' }}>
                                                        {formatUtc(entry.created_at)}
                                                    </div>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            </>
                        ) : (
                            <>
                                <div className="icm-report-toolbar">
                                    <div style={{ fontSize: '0.82rem', color: '#cbd5e1' }}>
                                        {report ? (
                                            <>
                                                <strong>Report #{report.id}</strong> · Generated {formatUtc(report.generated_at)} ·{' '}
                                                Sync Status: <strong>{report.sync_status}</strong>
                                            </>
                                        ) : (
                                            'No deterministic offline HTML report has been generated for this incident yet.'
                                        )}
                                    </div>
                                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                                        <button
                                            type="button"
                                            className="icm-btn"
                                            disabled={generatingReport}
                                            onClick={handleGenerateReport}
                                        >
                                            {generatingReport ? 'Generating...' : report ? 'Regenerate Offline Report' : 'Generate Offline Report'}
                                        </button>
                                        {report?.report_html && (
                                            <button type="button" className="icm-btn" onClick={handleOpenHtmlTab}>
                                                Open HTML in New Tab
                                            </button>
                                        )}
                                        <button type="button" className="icm-btn icm-btn-print" onClick={handlePrintCase}>
                                            Print Case / Save PDF
                                        </button>
                                    </div>
                                </div>

                                {report?.report_html ? (
                                    <iframe
                                        className="icm-report-frame"
                                        title={`Offline Report ${incident.incident_id}`}
                                        sandbox="allow-same-origin"
                                        srcDoc={report.report_html}
                                    />
                                ) : (
                                    <div style={{
                                        padding: 36,
                                        textAlign: 'center',
                                        borderRadius: 10,
                                        border: '1px dashed rgba(34, 211, 238, 0.35)',
                                        color: '#94a3b8',
                                        fontSize: '0.86rem'
                                    }}>
                                        Click <strong>Generate Offline Report</strong> to build a deterministic HTML case report directly from local SQLite records (zero internet or AI required).
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                </div>
            </div>

            <PrintCaseSheet
                incident={incident}
                timeline={timeline}
                actions={actions}
                auditLog={auditLog}
                syncStatus={syncStatus}
                vitals={vitals}
            />
        </>
    );
};

export default IncidentCaseModal;
