import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import axios from 'axios';
import AIHealthReport from '../components/Messaging/AIHealthReport';
import DashboardLayout from '../components/Layout/DashboardLayout';
import VitalsWidget from '../components/Widgets/VitalsWidget';
import VitalsChart from '../components/Charts/VitalsChart';
import IncidentAnalyticsChart from '../components/Charts/IncidentAnalyticsChart';
import DiagnosticsWidget from '../components/Widgets/DiagnosticsWidget';
import AlertsWidget from '../components/Widgets/AlertsWidget';
import VitalsDetailModal from '../components/Widgets/VitalsDetailModal';
import PredictiveRiskWidget from '../components/Widgets/PredictiveRiskWidget';
import HistoryWidget from '../components/Widgets/HistoryWidget';
import AstronautProfileCard from '../components/Widgets/AstronautProfileCard';
import Card from '../components/Common/Card';
import { astronauts } from '../utils/astronauts';
import { alertLevelFrom, flaggedKeysFromFeatures } from '../utils/vitalSeverity';
import { fetchBaselineSnapshot, fetchTelemetryBatch } from '../utils/telemetryClient';
import IncidentCaseModal from '../components/Incidents/IncidentCaseModal';
import NotificationBell from '../components/Notifications/NotificationBell';
import { useDoctorNotifications } from '../hooks/useDoctorNotifications';
import './DoctorDashboard.css';
import { API_URL } from '../config';

const BACKEND_URL = API_URL;

const SectionHeader = ({ index, title, subtitle, action = null }) => (
    <div className="doc-col-full doc-section-head">
        <span className="doc-section-index">{index}</span>
        <div className="doc-section-text">
            <h3>{title}</h3>
            {subtitle && <p>{subtitle}</p>}
        </div>
        <span className="doc-section-line" aria-hidden="true" />
        {action}
    </div>
);

const riskTone = (label) => (
    label === 'HIGH RISK' ? 'is-high' : label === 'MONITOR CLOSELY' ? 'is-medium' : 'is-ok'
);

const DoctorDashboard = () => {
    const [selectedAstronaut, setSelectedAstronaut] = useState(astronauts[0]);
    const [vitals, setVitals] = useState(null);
    const [riskData, setRiskData] = useState({});
    const [anomalyData, setAnomalyData] = useState({});
    const [history, setHistory] = useState({ heart_rate: [], spo2: [], bp: [], temperature: [], hrv: [], respiratory_rate: [] });
    const [baseline, setBaseline] = useState(null);
    const [telemetrySource, setTelemetrySource] = useState('engine');
    const [connectionMode, setConnectionMode] = useState('ONLINE');
    const [syncStatus, setSyncStatus] = useState(null);
    const [syncRefreshKey, setSyncRefreshKey] = useState(0);
    const [alerts, setAlerts] = useState([]);
    const [incidents, setIncidents] = useState([]);
    const [selectedIncident, setSelectedIncident] = useState(null);
    const [caseModalTab, setCaseModalTab] = useState('timeline');
    const [isModalOpen, setIsModalOpen] = useState(false);
    const [showHistory, setShowHistory] = useState(false);
    const [isAssistantOpen, setIsAssistantOpen] = useState(false);
    const [assistantMessages, setAssistantMessages] = useState([]);
    const [assistantLoading, setAssistantLoading] = useState(false);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');

    // Notification centre: polls the existing doctor endpoints (see hooks/useDoctorNotifications.js).
    const {
        notifications,
        unreadCount,
        unreadCritical,
        statusById,
        loading: notificationsLoading,
        error: notificationsError,
        partialFailures,
        lastUpdated: notificationsUpdated,
        alertTick,
        markRead,
        markAllRead,
        refresh: refreshNotifications
    } = useDoctorNotifications();

    // Incident that was opened from a notification (scrolled to + highlighted).
    const [focusRequest, setFocusRequest] = useState(null);
    const [highlightedIncident, setHighlightedIncident] = useState(null);
    const highlightTimer = useRef(null);

    const reloadIncidents = useCallback(async () => {
        try {
            const res = await axios.get(`${BACKEND_URL}/api/doctor/incidents`, {
                params: { astronaut_id: selectedAstronaut.id },
                timeout: 10000
            });
            setIncidents(Array.isArray(res.data?.incidents) ? res.data.incidents : []);
        } catch (err) {
            console.error('Incidents unavailable:', err);
        }
    }, [selectedAstronaut.id]);

    useEffect(() => {
        let cancelled = false;

        const loadIncidents = async () => {
            try {
                const res = await axios.get(`${BACKEND_URL}/api/doctor/incidents`, {
                    params: { astronaut_id: selectedAstronaut.id },
                    timeout: 10000
                });

                if (!cancelled) {
                    setIncidents(Array.isArray(res.data?.incidents) ? res.data.incidents : []);
                }
            } catch (err) {
                console.error('Incidents unavailable:', err);
            }
        };

        loadIncidents();
        const timer = setInterval(loadIncidents, 30000);

        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, [selectedAstronaut.id]);

    useEffect(() => {
        let cancelled = false;
        fetchBaselineSnapshot(selectedAstronaut.id).then((b) => {
            if (!cancelled) setBaseline(b);
        });
        return () => { cancelled = true; };
    }, [selectedAstronaut.id]);

    useEffect(() => {
        let cancelled = false;
        let cursor = 0;
        let cachedTicks = [];
        let inFlight = false;
        let timer = null;

        setLoading(true);
        setError('');
        setVitals(null);
        setRiskData({});
        setAnomalyData({});
        setHistory({
            heart_rate: [],
            spo2: [],
            bp: [],
            temperature: [],
            hrv: [],
            respiratory_rate: []
        });

        const loadAstronautData = async () => {
            if (cancelled || inFlight) return;

            inFlight = true;
            let nextDelay = 2000;

            try {
                const batch = await fetchTelemetryBatch({
                    astronautId: selectedAstronaut.id,
                    cursor,
                    cachedTicks,
                    connectionMode
                });

                if (cancelled) return;

                cachedTicks = batch.ticks;
                cursor = batch.cursor;
                if (batch.hasMore) nextDelay = 0;

                if (!batch.view) {
                    setError(`No telemetry data available for ${selectedAstronaut.id} (Engine & SQLite empty).`);
                    return;
                }

                setError('');
                setTelemetrySource(batch.source);
                setVitals(batch.view.vitals);
                setHistory(batch.view.history);
                setAnomalyData(batch.view.anomalyData);
                setRiskData(batch.view.riskData);
            } catch (err) {
                if (!cancelled) {
                    console.error('Failed to load astronaut telemetry:', err);
                    setError('Unable to load telemetry from Engine or local SQLite archive.');
                }
            } finally {
                inFlight = false;

                if (!cancelled) {
                    setLoading(false);
                    timer = setTimeout(loadAstronautData, nextDelay);
                }
            }
        };

        loadAstronautData();

        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [selectedAstronaut, connectionMode]);

    const doctorAlertLevel = alertLevelFrom(
        riskData.risk_label === 'HIGH RISK',
        riskData.risk_label === 'MONITOR CLOSELY'
    );
    const doctorFlaggedKeys = flaggedKeysFromFeatures(riskData.top_features);

    // Incident rows + the triage/escalation state that the notification poller already fetched.
    const enrichedIncidents = useMemo(() => incidents.map(item => {
        const wf = statusById[item.incident_id];
        return wf ? { ...item, triage: wf.triage, escalation: wf.escalation } : item;
    }), [incidents, statusById]);

    // Never show a missing reading as 0: the hologram formats undefined as an em dash.
    const hologramVitals = useMemo(() => (vitals
        ? Object.fromEntries(Object.entries(vitals).map(([key, value]) => [key, value ?? undefined]))
        : undefined), [vitals]);

    // Notification click -> select the astronaut, then scroll to + highlight the incident card.
    const handleNotificationSelect = useCallback((notification) => {
        markRead(notification.key);
        const target = astronauts.find(a => a.id === notification.astronautId);
        if (target) setSelectedAstronaut(prev => (prev.id === target.id ? prev : target));
        setFocusRequest({ incidentId: notification.incidentId, nonce: Date.now() });
    }, [markRead]);

    useEffect(() => {
        if (!focusRequest) return undefined;
        let tries = 0;
        // The card may not exist yet (astronaut switch -> incidents reload), so retry for ~8 s.
        const finder = setInterval(() => {
            tries += 1;
            const el = document.getElementById(`incident-${focusRequest.incidentId}`);
            if (el) {
                clearInterval(finder);
                el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                setHighlightedIncident(focusRequest.incidentId);
                clearTimeout(highlightTimer.current);
                highlightTimer.current = setTimeout(() => setHighlightedIncident(null), 7000);
            } else if (tries >= 40) {
                clearInterval(finder);
            }
        }, 200);
        return () => clearInterval(finder);
    }, [focusRequest]);

    useEffect(() => () => clearTimeout(highlightTimer.current), []);

    useEffect(() => {
        if (!isAssistantOpen) return undefined;
        const onKeyDown = (e) => {
            if (e.key === 'Escape') setIsAssistantOpen(false);
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [isAssistantOpen]);

    const sendAssistantMessage = async (content) => {
        if (!content.trim() || assistantLoading) return;

        const question = content.trim();

        if (/([\u0600-\u06FFa-zA-Z])\1{3,}/i.test(question)) {
            setAssistantMessages(prev => [
                ...prev,
                {
                    sender_role: 'Doctor',
                    content: question,
                    timestamp: new Date().toISOString()
                },
                {
                    sender_role: 'AI Assistant',
                    content: 'Hello Doctor! I am your AI Health Assistant. How can I help?',
                    timestamp: new Date().toISOString()
                }
            ]);
            return;
        }
        const normalizedGreeting = question.toLowerCase().trim();

        const greetingReplies = {
            hello: 'Hello Doctor! I am your AI Health Assistant. How can I help?',
            hi: 'Hi Doctor! How can I assist you today?',
            'good morning': 'Good morning, Doctor! How can I help?'
        };

        if (greetingReplies[normalizedGreeting]) {
            const timestamp = new Date().toISOString();

            setAssistantMessages(prev => [
                ...prev,
                {
                    sender_role: 'Doctor',
                    content: question,
                    timestamp
                },
                {
                    sender_role: 'AI Assistant',
                    content: greetingReplies[normalizedGreeting],
                    timestamp
                }
            ]);

            return;
        }
        setAssistantMessages(prev => [...prev, {
            sender_role: 'Doctor',
            content: question,
            timestamp: new Date().toISOString()
        }]);

        setAssistantLoading(true);

        try {
            const response = await axios.post(
                `${BACKEND_URL}/api/doctor/health-assistant`,
                {
                    astronaut_id: selectedAstronaut.id,
                    question
                },
                { timeout: 95000 }
            );

            const payload = response.data || {};
            const answerValue =
                payload.answer ||
                payload.response ||
                payload.report ||
                payload.message ||
                payload.findings ||
                payload;

            const answer = answerValue;

            setAssistantMessages(prev => [...prev, {
                sender_role: 'AI Assistant',
                content: answer,
                timestamp: new Date().toISOString()
            }]);

        } catch (err) {
            const errorMessage =
                err.response?.data?.error ||
                err.message ||
                'Could not contact AI Assistant';

            setAssistantMessages(prev => [...prev, {
                sender_role: 'AI Assistant',
                content: 'Automation error: ' + errorMessage,
                timestamp: new Date().toISOString()
            }]);

            console.error('AI Assistant error:', err);

        } finally {
            setAssistantLoading(false);
        }
    };

    const handleIncidentAction = async (incident, action) => {
        const confirmed = window.confirm(
            `Confirm ${action.replaceAll('_', ' ')} for ${incident.incident_id}?`
        );
        if (!confirmed) return;

        try {
            const response = await axios.post(
                `${BACKEND_URL}/api/doctor/incidents/${encodeURIComponent(incident.incident_id)}/actions`,
                { action, actor: 'DOCTOR' },
                { timeout: 35000 }
            );

            // WF03 (n8n) confirms with { accepted: true, persisted: true, new_status }; the backend proxy also adds `success`.
            const data = response.data || {};
            const confirmed = data.success === true
                || (data.accepted === true && data.persisted !== false)
                || Boolean(data.new_status);

            if (confirmed) {
                refreshNotifications();
                // re-read the incident list from the backend so the card shows the persisted status
                axios.get(`${BACKEND_URL}/api/doctor/incidents`, { params: { astronaut_id: selectedAstronaut.id }, timeout: 10000 })
                    .then(res => setIncidents(Array.isArray(res.data?.incidents) ? res.data.incidents : []))
                    .catch(() => {});
                setIncidents(prev => prev.map(item =>
                    item.incident_id === incident.incident_id
                        ? {
                            ...item,
                            status: data.new_status || item.status,
                            updated_at: data.updated_at || data.created_at || new Date().toISOString()
                        }
                        : item
                ));
                alert(`Incident ${incident.incident_id}: ${action} successful.`);
            } else {
                alert(data.message || data.error || 'Incident action was not confirmed by the server.');
            }
        } catch (err) {
            alert(
                err.response?.data?.message ||
                err.response?.data?.error ||
                err.message ||
                'Incident action failed'
            );
            console.error('Incident action failed:', err.response?.data || err);
        }
    };

    const handleSyncStatusChange = useCallback((s) => {
        setSyncStatus(s || null);
        if (s?.connection_mode) setConnectionMode(s.connection_mode);
    }, []);

    const handleInspectIncident = useCallback((inc, tab = 'timeline') => {
        setSelectedIncident(inc);
        setCaseModalTab(tab);
    }, []);

    const handleCloseCaseModal = useCallback(() => {
        setSelectedIncident(null);
    }, []);

    const handleSyncRefresh = useCallback(() => {
        setSyncRefreshKey((k) => k + 1);
    }, []);

    const handleIncidentUpdated = useCallback(() => {
        reloadIncidents();
        refreshNotifications();
    }, [reloadIncidents, refreshNotifications]);

    const telemetryReady = !loading && !error;
    const profileAlert = doctorAlertLevel === 'high';

    return (
        <DashboardLayout
            title="Medical Operations Dashboard"
            className={doctorAlertLevel === 'high' ? 'critical-alert' : doctorAlertLevel === 'medium' ? 'high-risk-alert' : ''}
            syncRefreshKey={syncRefreshKey}
            onSyncStatusChange={handleSyncStatusChange}
            topNavActions={(
                <NotificationBell
                    notifications={notifications}
                    unreadCount={unreadCount}
                    unreadCritical={unreadCritical}
                    alertTick={alertTick}
                    loading={notificationsLoading}
                    error={notificationsError}
                    partialFailures={partialFailures}
                    lastUpdated={notificationsUpdated}
                    onSelect={handleNotificationSelect}
                    onMarkAllRead={markAllRead}
                    onRefresh={refreshNotifications}
                />
            )}
        >
            {/* 1. Crew overview + astronaut selector */}
            <section className="doc-col-full doc-overview">
                <div>
                    <span className="doc-eyebrow">Medical Officer Console</span>
                    <h2>Crew Health Monitoring</h2>
                    <p>Select an astronaut to view their live health telemetry.</p>
                </div>

                <div className="doc-overview-controls">
                    <div className={`doc-chip ${telemetryReady ? riskTone(riskData.risk_label) : ''}`}>
                        <em>Engine assessment</em>
                        <strong>{telemetryReady ? (riskData.risk_label || 'ANALYZING') : '—'}</strong>
                    </div>
                    <div className="doc-chip">
                        <em>Data source</em>
                        <strong>{telemetrySource === 'sqlite' ? 'SQLite Archive' : 'Live Engine'}</strong>
                    </div>
                    <div className="doc-chip">
                        <em>Last telemetry</em>
                        <strong>{vitals?.timestamp ? new Date(vitals.timestamp).toLocaleTimeString() : '—'}</strong>
                    </div>
                    <label className="doc-select">
                        <em>Astronaut</em>
                        <select
                            value={selectedAstronaut.id}
                            onChange={(e) => {
                                const astronaut = astronauts.find(a => a.id === e.target.value);
                                if (astronaut) setSelectedAstronaut(astronaut);
                            }}
                        >
                            {astronauts.map(astronaut => (
                                <option key={astronaut.id} value={astronaut.id}>
                                    {astronaut.id}
                                </option>
                            ))}
                        </select>
                    </label>
                </div>
            </section>

            {/* 2-3. Astronaut profile / hologram + live vital signs */}
            <SectionHeader index="01" title="Astronaut Overview & Live Vital Signs" subtitle={`${selectedAstronaut.id} · real-time engine telemetry`} />

            <div className="doc-col-4 doc-stack">
                <AstronautProfileCard
                    astronaut={selectedAstronaut}
                    vitals={telemetryReady ? hologramVitals : undefined}
                    isAlert={profileAlert}
                    alertLevel={doctorAlertLevel}
                    flaggedKeys={doctorFlaggedKeys}
                />
            </div>

            <div className="doc-col-8 doc-stack">
                {loading ? (
                    <div className="doc-state">Loading {selectedAstronaut.id} telemetry...</div>
                ) : error ? (
                    <div className="doc-state is-error" role="alert">{error}</div>
                ) : (
                    <>
                        <VitalsWidget vitals={vitals} onClick={() => setIsModalOpen(true)} alertLevel={doctorAlertLevel} flaggedKeys={doctorFlaggedKeys} />
                        <div className="doc-chart-pair">
                            <Card title="Heart Rate vs. Personal Baseline">
                                <div className="doc-chart"><VitalsChart data={history.heart_rate} label="Heart Rate (BPM)" color="#ef4444" min={40} max={165} baseline={baseline?.metrics?.heart_rate_bpm} unit="BPM" /></div>
                            </Card>
                            <Card title="SpO2 vs. Personal Baseline">
                                <div className="doc-chart"><VitalsChart data={history.spo2} label="SpO2 (%)" color="#06b6d4" min={85} max={100} baseline={baseline?.metrics?.spo2_pct} unit="%" /></div>
                            </Card>
                        </div>
                    </>
                )}
            </div>

            {/* 4-5. Medical engine analysis + current health trend assessment */}
            {telemetryReady && (
                <>
                    <SectionHeader index="02" title="Medical Engine Analysis" subtitle="Risk assessment, anomaly detection and short-term trend" />
                    <div className="doc-col-4 doc-stack">
                        <DiagnosticsWidget riskData={riskData} anomalyData={anomalyData} />
                    </div>
                    <div className="doc-col-8 doc-stack">
                        <PredictiveRiskWidget riskData={riskData} anomalyData={anomalyData} history={history} />
                    </div>
                </>
            )}

            {/* 6. Historical engine analysis (collapsible to keep main operational view uncluttered) */}
            <SectionHeader
                index="03"
                title="Historical Engine Analysis"
                subtitle="Recorded engine ticks for the selected astronaut"
                action={(
                    <button
                        type="button"
                        className="doc-section-toggle"
                        aria-expanded={showHistory}
                        onClick={() => setShowHistory((v) => !v)}
                    >
                        {showHistory ? 'Hide Archive' : 'Show Archive'}
                    </button>
                )}
            />
            {showHistory && (
                <div className="doc-col-full doc-stack">
                    <HistoryWidget astronautId={selectedAstronaut.id} />
                </div>
            )}

            {/* 7-8. Medical incidents, analytics, review actions and medical orders */}
            <SectionHeader index="04" title="Medical Incidents, Analytics & Review Actions" subtitle="Severity distribution, lifecycle progress, protocol actions, and offline reports" />
            <div className="doc-col-full doc-stack">
                <IncidentAnalyticsChart incidents={enrichedIncidents} />
                <AlertsWidget
                    incidents={enrichedIncidents}
                    onAction={handleIncidentAction}
                    onInspect={handleInspectIncident}
                    highlightedId={highlightedIncident}
                />
            </div>

            {selectedIncident && (
                <IncidentCaseModal
                    incident={
                        enrichedIncidents.find((i) => i.incident_id === selectedIncident.incident_id)
                        || selectedIncident
                    }
                    initialTab={caseModalTab}
                    vitals={vitals}
                    syncStatus={syncStatus}
                    onClose={handleCloseCaseModal}
                    onSyncRefresh={handleSyncRefresh}
                    onIncidentUpdated={handleIncidentUpdated}
                />
            )}

            {telemetryReady && (
                <VitalsDetailModal
                    isOpen={isModalOpen}
                    onClose={() => setIsModalOpen(false)}
                    history={history}
                />
            )}

            {/* AI Health Assistant Slide-Over Drawer: non-intrusive, renders only when open */}
            {isAssistantOpen && (
                <div
                    className="doc-assistant-backdrop"
                    role="dialog"
                    aria-modal="true"
                    aria-label={`AI Health Assistant for ${selectedAstronaut.id}`}
                    onClick={() => setIsAssistantOpen(false)}
                >
                    <aside className="doc-assistant-drawer" onClick={(e) => e.stopPropagation()}>
                        <div className="doc-assistant-head">
                            <div>
                                <div className="doc-assistant-title">AI Health Assistant · {selectedAstronaut.id}</div>
                                <div className="doc-assistant-sub">
                                    {assistantLoading ? 'Analyzing astronaut telemetry...' : 'Ready for clinical query'}
                                </div>
                            </div>

                            <div className="doc-assistant-head-actions">
                                <button
                                    type="button"
                                    className="doc-assistant-clear"
                                    onClick={() => {
                                        if (assistantLoading) return;
                                        if (window.confirm('Are you sure you want to clear this conversation?')) {
                                            setAssistantMessages([]);
                                        }
                                    }}
                                    disabled={assistantLoading}
                                >
                                    Clear Chat
                                </button>
                                <button
                                    type="button"
                                    className="doc-assistant-close"
                                    aria-label="Close AI Health Assistant"
                                    onClick={() => setIsAssistantOpen(false)}
                                >
                                    ✕
                                </button>
                            </div>
                        </div>

                        <div className="doc-assistant-messages">
                            {assistantMessages.length === 0 && (
                                <div className="doc-assistant-empty">
                                    <div style={{ fontSize: '28px', marginBottom: 6 }}>+</div>
                                    <div style={{ fontWeight: '700', color: '#e0f2fe' }}>
                                        AI Medical Assistant
                                    </div>
                                    <div style={{ fontSize: '12px', marginTop: '6px', lineHeight: 1.5 }}>
                                        Ask a health question about {selectedAstronaut.id} without obstructing live dashboard telemetry.
                                    </div>
                                </div>
                            )}

                            {assistantMessages.map((msg, index) => {
                                const isDoctor = msg.sender_role === 'Doctor';
                                const isReport = !isDoctor &&
                                    typeof msg.content === 'object' &&
                                    msg.content !== null &&
                                    !Array.isArray(msg.content);

                                return (
                                    <div key={index} className={`doc-assistant-msg ${isDoctor ? 'is-doctor' : 'is-ai'}`}>
                                        <div className="doc-assistant-msg-meta">
                                            {msg.sender_role} | {new Date(msg.timestamp).toLocaleTimeString()}
                                        </div>

                                        {isReport ? (
                                            <AIHealthReport report={
                                                msg.content.report ||
                                                msg.content.answer ||
                                                msg.content.response ||
                                                msg.content.data ||
                                                msg.content
                                            } />
                                        ) : (
                                            <div style={{ whiteSpace: 'pre-wrap', fontSize: '13px', lineHeight: 1.6 }}>
                                                {typeof msg.content === 'string'
                                                    ? msg.content
                                                    : JSON.stringify(msg.content, null, 2)}
                                            </div>
                                        )}
                                    </div>
                                );
                            })}

                            {assistantLoading && (
                                <div style={{
                                    alignSelf: 'flex-start',
                                    padding: '10px 14px',
                                    background: 'rgba(34, 197, 94, 0.16)',
                                    color: '#86efac',
                                    borderRadius: '10px',
                                    fontSize: '12px',
                                    fontWeight: '700'
                                }}>
                                    Analyzing astronaut health data...
                                </div>
                            )}
                        </div>

                        <div className="doc-assistant-form-wrap">
                            <form
                                className="doc-assistant-form"
                                onSubmit={(e) => {
                                    e.preventDefault();
                                    const input = e.currentTarget.elements.assistantQuestion;
                                    if (input.value.trim() && !assistantLoading) {
                                        sendAssistantMessage(input.value);
                                        input.value = '';
                                    }
                                }}
                            >
                                <input
                                    name="assistantQuestion"
                                    type="text"
                                    className="doc-assistant-input"
                                    placeholder="Ask AI about astronaut health..."
                                    disabled={assistantLoading}
                                />
                                <button
                                    type="submit"
                                    className="doc-assistant-send"
                                    disabled={assistantLoading}
                                >
                                    Send
                                </button>
                            </form>
                        </div>
                    </aside>
                </div>
            )}
            {/* AI assistant launcher: fixed bottom right, same button language as the rest of the console */}
            {!isAssistantOpen && (
                <button
                    type="button"
                    className="doc-assistant-launch"
                    onClick={() => setIsAssistantOpen(true)}
                    aria-label="Open AI Health Assistant"
                    aria-expanded={false}
                >
                    <svg
                        className="doc-assistant-launch-icon"
                        viewBox="0 0 24 24"
                        width="20"
                        height="20"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.7"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                    >
                        <rect x="4" y="8.5" width="16" height="11.5" rx="3.5" />
                        <path d="M12 8.5V5.2" />
                        <circle cx="12" cy="3.9" r="1.3" fill="currentColor" stroke="none" />
                        <circle cx="9.2" cy="13.4" r="1.35" fill="currentColor" stroke="none" />
                        <circle cx="14.8" cy="13.4" r="1.35" fill="currentColor" stroke="none" />
                        <path d="M9.6 16.9h4.8" />
                        <path d="M2.6 12.4v3.6" />
                        <path d="M21.4 12.4v3.6" />
                    </svg>
                    <span className="doc-assistant-launch-label">AI Assistant</span>
                </button>
            )}

        </DashboardLayout>
    );
};

export default DoctorDashboard;
