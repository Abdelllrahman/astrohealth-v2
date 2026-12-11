import axios from 'axios';
import { API_URL, ENGINE_URL } from '../config';

function mapEngineTicks(ticks = [], astronautId) {
    return ticks.map((t) => {
        const intel = t.intelligence || {};
        const vitals = t.vitals || {};
        const expected = t.expected_now || {};
        const isAnomaly = Boolean(
            intel.hybrid_anomaly ||
            intel.stat_anomaly ||
            intel.ml_anomaly ||
            intel.trend_drift ||
            t.trigger_alert
        );

        return {
            timestamp: t.timestamp,
            astronaut_id: astronautId,
            vitals: {
                heart_rate: vitals.heart_rate_bpm ?? null,
                spo2: vitals.spo2_pct ?? null,
                temperature: vitals.skin_temp_c ?? null,
                hrv: vitals.hrv_ms ?? null,
                respiratory_rate: vitals.resp_rate_bpm ?? null,
                sleep_hours: vitals.sleep_hours ?? null
            },
            expected: {
                heart_rate: expected.heart_rate_bpm ?? null,
                spo2: expected.spo2_pct ?? null,
                temperature: expected.skin_temp_c ?? null,
                hrv: expected.hrv_ms ?? null,
                respiratory_rate: expected.resp_rate_bpm ?? null
            },
            zscores: t.zscores || intel.zscores || {},
            isAnomaly,
            triggerAlert: Boolean(t.trigger_alert),
            anomalyScore: intel.anomaly_score ?? 0,
            explanation: intel.explanation || null
        };
    });
}

function mapSqliteReadings(readings = [], astronautId) {
    return readings.map((r) => {
        const expected = r.expected_now || {};
        const intel = r.intelligence || {};
        return {
            timestamp: r.timestamp,
            astronaut_id: astronautId,
            vitals: {
                heart_rate: r.heart_rate ?? null,
                spo2: r.spo2 ?? null,
                temperature: r.skin_temp ?? null,
                hrv: r.hrv ?? null,
                respiratory_rate: r.respiratory_rate ?? null,
                sleep_hours: r.sleep_hours ?? null
            },
            expected: {
                heart_rate: expected.heart_rate_bpm ?? null,
                spo2: expected.spo2_pct ?? null,
                temperature: expected.skin_temp_c ?? null,
                hrv: expected.hrv_ms ?? null,
                respiratory_rate: expected.resp_rate_bpm ?? null
            },
            zscores: r.zscores || intel.zscores || {},
            isAnomaly: Boolean(r.is_anomaly || r.trigger_alert),
            triggerAlert: Boolean(r.trigger_alert),
            anomalyScore: r.anomaly_score ?? 0,
            explanation: intel.explanation || null
        };
    });
}

function buildSeries(normalizedTicks, key) {
    return normalizedTicks
        .map((t) => ({
            timestamp: t.timestamp,
            value: t.vitals[key],
            expected: t.expected[key],
            isAnomaly: t.isAnomaly,
            anomalyScore: t.anomalyScore
        }))
        .filter((item) => item.value !== null && item.value !== undefined && Number.isFinite(Number(item.value)));
}

export function deriveTelemetryView(normalizedTicks, astronautId, source) {
    if (!normalizedTicks.length) {
        return null;
    }

    const latest = normalizedTicks[normalizedTicks.length - 1];
    const latestVitals = {
        ...latest.vitals,
        timestamp: latest.timestamp,
        astronaut_id: astronautId
    };

    const topFeatures = Object.entries(latest.zscores || {})
        .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
        .slice(0, 3)
        .map(([k]) => k);

    const riskLabel = latest.triggerAlert
        ? 'HIGH RISK'
        : latest.isAnomaly
            ? 'MONITOR CLOSELY'
            : 'NOMINAL';

    return {
        source,
        vitals: latestVitals,
        history: {
            heart_rate: buildSeries(normalizedTicks, 'heart_rate'),
            spo2: buildSeries(normalizedTicks, 'spo2'),
            bp: [],
            temperature: buildSeries(normalizedTicks, 'temperature'),
            hrv: buildSeries(normalizedTicks, 'hrv'),
            respiratory_rate: buildSeries(normalizedTicks, 'respiratory_rate')
        },
        anomalyData: {
            is_anomaly: latest.isAnomaly,
            anomaly_score: latest.anomalyScore
        },
        riskData: {
            risk_label: riskLabel,
            probabilities: {},
            top_features: topFeatures,
            explanation: latest.explanation
        }
    };
}

export async function fetchBaselineSnapshot(astronautId) {
    try {
        const res = await axios.get(
            `${API_URL}/api/v1/astronauts/${encodeURIComponent(astronautId)}/baseline`,
            { timeout: 6000 }
        );
        return res.data?.baseline || null;
    } catch {
        return null;
    }
}

export async function fetchTelemetryBatch({ astronautId, cursor = 0, cachedTicks = [], connectionMode = 'ONLINE' }) {
    if (connectionMode !== 'BLACKOUT') {
        try {
            const response = await axios.get(`${ENGINE_URL}/api/v1/live/ticks`, {
                params: {
                    astronaut_id: astronautId,
                    since_seq: cursor,
                    limit: cursor === 0 ? 5000 : 500
                },
                withCredentials: false,
                timeout: 8000
            });

            const data = response.data || {};
            const incoming = mapEngineTicks(Array.isArray(data.ticks) ? data.ticks : [], astronautId);
            const nextTicks = (data.gap_detected || cursor === 0)
                ? incoming.slice(-50)
                : (incoming.length ? [...cachedTicks, ...incoming].slice(-50) : cachedTicks);

            return {
                ticks: nextTicks,
                cursor: Number(data.next_since_seq ?? cursor),
                hasMore: Boolean(data.has_more),
                source: 'engine',
                view: deriveTelemetryView(nextTicks, astronautId, 'engine')
            };
        } catch {
            // Fall through to local SQLite telemetry history
        }
    }

    const sqliteRes = await axios.get(
        `${API_URL}/api/v1/vitals/history/${encodeURIComponent(astronautId)}`,
        { params: { limit: 60 }, timeout: 8000 }
    );
    const readings = Array.isArray(sqliteRes.data?.readings) ? sqliteRes.data.readings : [];
    const mapped = mapSqliteReadings(readings, astronautId).slice(-50);

    return {
        ticks: mapped,
        cursor,
        hasMore: false,
        source: 'sqlite',
        view: deriveTelemetryView(mapped, astronautId, 'sqlite')
    };
}
