import React, { useState, useEffect } from 'react';
import axios from 'axios';
import Card from '../Common/Card';
import { API_URL, ENGINE_URL as ENGINE_BASE_URL } from '../../config';

const ENGINE_TICKS_URL = `${ENGINE_BASE_URL}/api/v1/live/ticks`;

const HistoryWidget = ({ astronautId = 'ASTRO_01' }) => {
    const [history, setHistory] = useState([]);
    const [loading, setLoading] = useState(true);
    const [filter, setFilter] = useState('All');
    const [error, setError] = useState('');

    useEffect(() => {
        fetchHistory();
        const interval = setInterval(fetchHistory, 10000);
        return () => clearInterval(interval);
    }, [astronautId]);

    const fetchHistory = async () => {
        try {
            let cursor = 0;
            let allTicks = [];
            let hasMore = true;
            let pages = 0;
            const maxPages = 20;

            while (hasMore && pages < maxPages) {
                const res = await axios.get(ENGINE_TICKS_URL, {
                    params: {
                        astronaut_id: astronautId,
                        since_seq: cursor,
                        limit: 5000
                    },
                    withCredentials: false,
                timeout: 15000
                });

                const ticks = Array.isArray(res.data?.ticks)
                    ? res.data.ticks : [];

                if (!ticks.length) break;

                allTicks.push(...ticks);
                pages++;

                const nextCursor = Number(
                    res.data?.next_since_seq ??
                    Math.max(...ticks.map(t => Number(t.tick_seq) || 0))
                );

                hasMore = Boolean(res.data?.has_more);

                if (hasMore && (!Number.isFinite(nextCursor) || nextCursor <= cursor)) {
                    console.warn('Engine pagination stopped: cursor did not advance.');
                    break;
                }

                cursor = nextCursor;
            }

            const uniqueTicks = Array.from(
                new Map(allTicks.map(t => [`${t.run}-${t.tick_seq}`, t])).values()
            );

            const mapped = uniqueTicks.map(tick => ({
                id: `${tick.run}-${tick.tick_seq}`,
                timestamp: tick.timestamp,
                model_version: tick.model_version,
                heart_rate: tick.vitals?.heart_rate_bpm,
                spo2: tick.vitals?.spo2_pct,
                hrv: tick.vitals?.hrv_ms,
                temperature: tick.vitals?.skin_temp_c,
                respiratory_rate: tick.vitals?.resp_rate_bpm,
                flagged: Boolean(
                    tick.trigger_alert ||
                    tick.intelligence?.hybrid_anomaly ||
                    tick.intelligence?.stat_anomaly ||
                    tick.intelligence?.ml_anomaly ||
                    tick.intelligence?.trend_drift ||
                    tick.data_quality?.is_corrupted
                ),
                explanation: tick.intelligence?.explanation || 'No additional engine explanation.',
                data_quality: tick.data_quality?.corruption_reason || 'UNKNOWN',
                scenario: tick.demo_only_scenario_label || 'SIMULATION'
            }));

            setHistory(mapped.filter(record => record.timestamp && record.heart_rate !== undefined && record.spo2 !== undefined && record.explanation).reverse());
            setError('');
            console.info(`Engine history loaded: ${mapped.length} ticks across ${pages} page(s).`);
        } catch (err) {
            try {
                const sqlRes = await axios.get(`${API_URL}/api/v1/vitals/history/${encodeURIComponent(astronautId)}`, {
                    params: { limit: 200 },
                    timeout: 8000
                });
                const readings = Array.isArray(sqlRes.data?.readings) ? sqlRes.data.readings : [];
                if (readings.length > 0) {
                    const mappedSql = readings.map((r, idx) => ({
                        id: `sqlite-${r.id || idx}`,
                        timestamp: r.timestamp,
                        model_version: 'sqlite-archive',
                        heart_rate: r.heart_rate,
                        spo2: r.spo2,
                        hrv: r.hrv,
                        temperature: r.skin_temp,
                        respiratory_rate: r.respiratory_rate,
                        flagged: Boolean(r.is_anomaly || r.trigger_alert || r.is_corrupted),
                        explanation: r.intelligence?.explanation || 'Persisted local SQLite telemetry snapshot.',
                        data_quality: r.corruption_reason || 'HEALTHY',
                        scenario: 'SQLITE_OFFLINE'
                    })).reverse();
                    setHistory(mappedSql);
                    setError('');
                    return;
                }
            } catch {
                // Fall through to error message below
            }
            console.error('Engine history unavailable:', err);
            setError('Engine history is currently unavailable.');
        } finally {
            setLoading(false);
        }
    };

    const filteredHistory = history.filter(record => {
        if (filter === 'All') return true;
        if (filter === 'Flagged') return record.flagged;
        if (filter === 'Nominal') return !record.flagged;
        return true;
    });

    const exportToCSV = () => {
        if (!filteredHistory.length) return;

        const headers = [
            'Timestamp', 'Model Version', 'Heart Rate BPM',
            'SpO2 Percent', 'HRV ms', 'Skin Temperature C',
            'Respiratory Rate br/min', 'Engine Flagged',
            'Engine Explanation', 'Data Quality', 'Scenario'
        ];

        const escape = value => `"${String(value ?? '').replace(/"/g, '""')}"`;

        const rows = filteredHistory.map(record => [
            record.timestamp,
            record.model_version,
            record.heart_rate,
            record.spo2,
            record.hrv,
            record.temperature,
            record.respiratory_rate,
            record.flagged,
            record.explanation,
            record.data_quality,
            record.scenario
        ].map(escape).join(','));

        const blob = new Blob(
            [[headers.map(escape).join(','), ...rows].join('\n')],
            { type: 'text/csv;charset=utf-8;' }
        );

        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `engine_history_${new Date().toISOString()}.csv`;
        link.click();
        URL.revokeObjectURL(url);
    };

    const latest = history[history.length - 1];

    return (
        <Card
            title="Historical Engine Analysis (Simulation Data)"
            style={{ gridColumn: 'span 2', height: '400px', overflow: 'hidden' }}
        >
            <div style={{ marginBottom: '8px', fontSize: '0.78rem', color: '#a9bdd3' }}>
                Source: {astronautId} | Engine: {latest?.model_version || 'Waiting'}
                {' | '}Historical telemetry and engine findings — not medical advice.
            </div>

            <div style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '10px',
                marginBottom: '12px'
            }}>
                <div style={{ display: 'flex', gap: '8px' }}>
                    {['All', 'Flagged', 'Nominal'].map(value => (
                        <button
                            key={value}
                            onClick={() => setFilter(value)}
                            style={{
                                padding: '6px 12px',
                                borderRadius: '6px',
                                border: filter === value ? '1px solid #22d3ee' : '1px solid rgba(34, 211, 238, 0.3)',
                                background: filter === value ? 'rgba(34, 211, 238, 0.2)' : '#0a2440',
                                color: filter === value ? '#f0f9ff' : '#a9bdd3',
                                cursor: 'pointer'
                            }}
                        >
                            {value}
                        </button>
                    ))}
                </div>

                <button onClick={exportToCSV} className="btn">
                    Export CSV
                </button>
            </div>

            <div style={{ overflowY: 'auto', height: 'calc(100% - 90px)' }}>
                {loading ? (
                    <p>Loading engine history...</p>
                ) : error ? (
                    <p style={{ color: '#fca5a5' }}>{error}</p>
                ) : filteredHistory.length === 0 ? (
                    <p>No engine records available for this filter.</p>
                ) : (
                    <table style={{
                        width: '100%',
                        borderCollapse: 'collapse',
                        fontSize: '0.85rem'
                    }}>
                        <thead style={{
                            position: 'sticky',
                            top: 0,
                            background: '#0c2a4a',
                            zIndex: 1
                        }}>
                            <tr style={{
                                borderBottom: '2px solid rgba(34, 211, 238, 0.3)',
                                color: '#67e8f9',
                                textAlign: 'left'
                            }}>
                                <th style={{ padding: '9px' }}>Time</th>
                                <th style={{ padding: '9px' }}>Vitals</th>
                                <th style={{ padding: '9px' }}>Engine Status</th>
                                <th style={{ padding: '9px' }}>Engine Finding</th>
                            </tr>
                        </thead>
                        <tbody>
                            {filteredHistory.map(record => (
                                <tr key={record.id} style={{
                                    borderBottom: '1px solid rgba(34, 211, 238, 0.14)',
                                    color: '#e6f4ff'
                                }}>
                                    <td style={{ padding: '9px', whiteSpace: 'nowrap' }}>
                                        {new Date(record.timestamp).toLocaleString('en-GB', { timeZone: 'Africa/Cairo', hour12: false })}
                                    </td>
                                    <td style={{ padding: '9px', minWidth: '180px' }}>
                                        HR: {record.heart_rate ?? 'N/A'} bpm<br />
                                        SpO2: {record.spo2 ?? 'N/A'}%<br />
                                        HRV: {record.hrv ?? 'N/A'} ms<br />
                                        Temp: {record.temperature ?? 'N/A'} °C<br />
                                        Resp: {record.respiratory_rate ?? 'N/A'} br/min
                                    </td>
                                    <td style={{
                                        padding: '9px',
                                        color: record.flagged ? '#f87171' : '#4ade80',
                                        fontWeight: 600
                                    }}>
                                        {record.flagged ? 'FLAGGED' : 'NOMINAL'}
                                    </td>
                                    <td style={{ padding: '9px', minWidth: '180px' }}>
                                        {record.explanation}
                                        <br />
                                        <small style={{ color: '#a9bdd3' }}>
                                            Data quality: {record.data_quality}
                                        </small>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </div>
        </Card>
    );
};

export default HistoryWidget;






