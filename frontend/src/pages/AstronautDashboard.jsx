import HoloBody from '../components/Widgets/HoloBody';
import './AstronautDashboard.css';
import React, { useState, useEffect } from 'react';
import { useParams } from 'react-router-dom';
import axios from 'axios';
import VitalsChart from '../components/Charts/VitalsChart';
import DashboardLayout from '../components/Layout/DashboardLayout';
import Card from '../components/Common/Card';
import VitalsWidget from '../components/Widgets/VitalsWidget';
import DiagnosticsWidget from '../components/Widgets/DiagnosticsWidget';
import AISuggestionsWidget from '../components/Widgets/AISuggestionsWidget';
import AstronautProfileCard from '../components/Widgets/AstronautProfileCard';
import HistoryWidget from '../components/Widgets/HistoryWidget';
import { astronauts } from '../utils/astronauts';
import { latestValidVitals } from '../utils/latestVitals';
import { alertLevelFrom, flaggedKeysFromFeatures } from '../utils/vitalSeverity';
import { fetchBaselineSnapshot, fetchTelemetryBatch } from '../utils/telemetryClient';

const AstronautDashboard = () => {
    const { astronautId } = useParams();
    const astronaut = astronauts.find(a => a.id === astronautId);

    const [vitals, setVitals] = useState(null);
    const [riskData, setRiskData] = useState({});
    const [anomalyData, setAnomalyData] = useState({});
    const [history, setHistory] = useState({ heart_rate: [], spo2: [] });
    const [baseline, setBaseline] = useState(null);
    const [telemetrySource, setTelemetrySource] = useState('engine');
    const [connectionMode, setConnectionMode] = useState('ONLINE');
    const [error, setError] = useState('');

    useEffect(() => {
        if (!astronaut) return;
        let cancelled = false;
        fetchBaselineSnapshot(astronautId).then((b) => {
            if (!cancelled && b) setBaseline(b);
        });
        return () => { cancelled = true; };
    }, [astronautId, astronaut]);

    useEffect(() => {
        if (!astronaut) return;

        let cancelled = false;
        let cursor = 0;
        let cachedTicks = [];
        let inFlight = false;
        let timer = null;

        const loadData = async () => {
            if (cancelled || inFlight) return;

            inFlight = true;
            let nextDelay = 2000;

            try {
                const batch = await fetchTelemetryBatch({
                    astronautId,
                    cursor,
                    cachedTicks,
                    connectionMode
                });

                if (cancelled) return;

                cachedTicks = batch.ticks;
                cursor = batch.cursor;
                if (batch.hasMore) nextDelay = 0;

                if (!batch.view) {
                    setError('No telemetry readings are available for this astronaut.');
                    return;
                }

                setError('');
                setTelemetrySource(batch.source);
                setHistory({
                    heart_rate: batch.view.history.heart_rate,
                    spo2: batch.view.history.spo2
                });
                setVitals(batch.view.vitals);
                setAnomalyData(batch.view.anomalyData);
                setRiskData(batch.view.riskData);
            } catch (err) {
                console.error('Telemetry load error:', err);
                if (!cancelled) {
                    setError('Telemetry unavailable from both Engine and local SQLite archive.');
                }
            } finally {
                inFlight = false;
                if (!cancelled) {
                    timer = setTimeout(loadData, nextDelay);
                }
            }
        };

        loadData();

        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [astronautId, astronaut, connectionMode]);

    const handleSyncStatusChange = React.useCallback((s) => {
        if (s?.connection_mode) setConnectionMode(s.connection_mode);
    }, []);

    if (!astronaut) {
        return (
            <div className="container" style={{ padding: 40, textAlign: 'center' }}>
                <h2>Astronaut not found</h2>
                <a href="/">Back to Selection</a>
            </div>
        );
    }

    if (error && !vitals) {
        return (
            <DashboardLayout
                title={`${astronautId.replace('_', ' ')} | Astronaut Health Dashboard`}
                onSyncStatusChange={handleSyncStatusChange}
                statusBadge={
                    <span className="status-badge status-warning">TELEMETRY STANDBY</span>
                }
            >
                <div className="col-span-12" style={{ padding: '48px 24px', textAlign: 'center' }}>
                    <h2>Health Telemetry Unavailable</h2>
                    <p style={{ color: '#94a3b8', marginBottom: 18 }}>{error}</p>
                    <a href="/" className="btn btn-primary">Back to Selection</a>
                </div>
            </DashboardLayout>
        );
    }

    if (!vitals) {
        return (
            <DashboardLayout
                title={`${astronautId.replace('_', ' ')} | Astronaut Health Dashboard`}
                onSyncStatusChange={handleSyncStatusChange}
                statusBadge={
                    <span className="status-badge" style={{ background: 'rgba(15, 23, 42, 0.7)', color: '#7dd3fc' }}>
                        CONNECTING...
                    </span>
                }
            >
                <div className="col-span-12" style={{ padding: '48px 24px', textAlign: 'center', color: '#94a3b8' }}>
                    Loading {astronautId} Health Telemetry...
                </div>
            </DashboardLayout>
        );
    }

    const isCritical = anomalyData.is_anomaly;
    const isHighRisk = riskData.risk_label === 'MONITOR CLOSELY';
    const alertLevel = alertLevelFrom(Boolean(isCritical), isHighRisk);
    const flaggedKeys = flaggedKeysFromFeatures(riskData.top_features);

    return (
        <DashboardLayout
            title={`${astronautId.replace('_', ' ')} | Astronaut Health Dashboard`}
            className={isCritical ? 'critical-alert' : isHighRisk ? 'high-risk-alert' : ''}
            onSyncStatusChange={handleSyncStatusChange}
            statusBadge={
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <span className="status-badge" style={{ background: 'rgba(15, 23, 42, 0.7)', color: '#7dd3fc' }}>
                        {telemetrySource === 'sqlite' ? 'SQLITE CACHE' : 'LIVE ENGINE'}
                    </span>
                    <div className={`status-badge ${isCritical ? 'status-critical' : isHighRisk ? 'status-warning' : 'status-normal'}`}>
                        SYSTEM STATUS: {riskData.risk_label}
                    </div>
                </div>
            }
        >
            <div className="col-span-4" style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
                <AstronautProfileCard astronaut={astronaut} vitals={vitals} isAlert={Boolean(isCritical)} alertLevel={alertLevel} flaggedKeys={flaggedKeys} />
                <DiagnosticsWidget riskData={riskData} anomalyData={anomalyData} />
            </div>

            <div className="col-span-8" style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
                <VitalsWidget vitals={vitals} alertLevel={alertLevel} flaggedKeys={flaggedKeys} />

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 24 }}>
                    <Card title="Heart Rate vs. Personal Baseline">
                        <div style={{ height: 260 }}>
                            <VitalsChart
                                data={history.heart_rate}
                                label="Heart Rate (BPM)"
                                color="#ef4444"
                                min={40}
                                max={165}
                                baseline={baseline?.metrics?.heart_rate_bpm}
                                unit="BPM"
                            />
                        </div>
                    </Card>
                    <Card title="SpO2 vs. Personal Baseline">
                        <div style={{ height: 260 }}>
                            <VitalsChart
                                data={history.spo2}
                                label="SpO2 (%)"
                                color="#06b6d4"
                                min={85}
                                max={100}
                                baseline={baseline?.metrics?.spo2_pct}
                                unit="%"
                            />
                        </div>
                    </Card>
                </div>
            </div>

            <div className="col-span-12" style={{ display: 'flex', flexDirection: 'column', gap: 24, minWidth: 0 }}>
                <AISuggestionsWidget
                    vitals={vitals}
                    riskData={riskData}
                    anomalyData={anomalyData}
                />
                <HistoryWidget astronautId={astronautId} />
            </div>
        </DashboardLayout>
    );
};

export default AstronautDashboard;





