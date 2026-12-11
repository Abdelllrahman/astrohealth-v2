import React, { memo, useMemo } from 'react';
import { Line } from 'react-chartjs-2';
import {
    Chart as ChartJS,
    CategoryScale,
    LinearScale,
    PointElement,
    LineElement,
    Title,
    Tooltip,
    Legend,
    Filler
} from 'chart.js';

ChartJS.register(
    CategoryScale,
    LinearScale,
    PointElement,
    LineElement,
    Title,
    Tooltip,
    Legend,
    Filler
);

const formatTimeLabel = (ts) => {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return String(ts || '');
    return new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    }).format(d);
};

const VitalsChart = memo(({ data = [], label, color = '#22d3ee', min, max, baseline = null, unit = '' }) => {
    const { chartData, hasExpected, hasBands } = useMemo(() => {
        const labels = data.map((d) => formatTimeLabel(d.timestamp));

        const expectedSeries = data.map((d) => {
            if (d.expected !== null && d.expected !== undefined && Number.isFinite(Number(d.expected))) {
                return Number(d.expected);
            }
            return baseline?.mean !== undefined ? Number(baseline.mean) : null;
        });

        const sigma = baseline?.std !== undefined ? Number(baseline.std) : null;
        const upperBand = data.map((d, idx) => {
            if (baseline?.normal_max !== undefined && expectedSeries[idx] === Number(baseline.mean)) {
                return Number(baseline.normal_max);
            }
            if (expectedSeries[idx] !== null && sigma !== null) {
                return Number((expectedSeries[idx] + 2 * sigma).toFixed(2));
            }
            return null;
        });

        const lowerBand = data.map((d, idx) => {
            if (baseline?.normal_min !== undefined && expectedSeries[idx] === Number(baseline.mean)) {
                return Number(baseline.normal_min);
            }
            if (expectedSeries[idx] !== null && sigma !== null) {
                return Number((expectedSeries[idx] - 2 * sigma).toFixed(2));
            }
            return null;
        });

        const expectedAvailable = expectedSeries.some((v) => v !== null);
        const bandsAvailable = upperBand.some((v) => v !== null) && lowerBand.some((v) => v !== null);

        const pointRadii = data.map((d) => (d.isAnomaly ? 5.5 : 2));
        const pointColors = data.map((d) => (d.isAnomaly ? '#f87171' : color));
        const pointBorders = data.map((d) => (d.isAnomaly ? '#fef2f2' : color));

        const datasets = [];

        if (bandsAvailable) {
            datasets.push({
                label: 'Baseline +2σ',
                data: upperBand,
                borderColor: 'rgba(56, 189, 248, 0.25)',
                borderDash: [4, 4],
                borderWidth: 1,
                pointRadius: 0,
                fill: false,
                tension: 0.35
            });
            datasets.push({
                label: 'Normal Band (-2σ to +2σ)',
                data: lowerBand,
                borderColor: 'rgba(56, 189, 248, 0.25)',
                borderDash: [4, 4],
                borderWidth: 1,
                backgroundColor: 'rgba(34, 211, 238, 0.08)',
                pointRadius: 0,
                fill: '-1',
                tension: 0.35
            });
        }

        if (expectedAvailable) {
            datasets.push({
                label: 'Personal Baseline',
                data: expectedSeries,
                borderColor: 'rgba(148, 163, 184, 0.72)',
                borderDash: [6, 4],
                borderWidth: 1.5,
                pointRadius: 0,
                fill: false,
                tension: 0.35
            });
        }

        datasets.push({
            label,
            data: data.map((d) => d.value),
            borderColor: color,
            backgroundColor: `${color}26`,
            borderWidth: 2.2,
            pointRadius: pointRadii,
            pointHoverRadius: 6.5,
            pointBackgroundColor: pointColors,
            pointBorderColor: pointBorders,
            pointBorderWidth: 1.5,
            fill: !bandsAvailable,
            tension: 0.35
        });

        return {
            chartData: { labels, datasets },
            hasExpected: expectedAvailable,
            hasBands: bandsAvailable
        };
    }, [data, label, color, baseline]);

    const options = useMemo(() => ({
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: 'index', intersect: false },
        scales: {
            y: {
                min,
                max,
                grid: { color: 'rgba(148, 163, 184, 0.16)' },
                ticks: { color: '#94a3b8', font: { size: 11 } }
            },
            x: {
                grid: { display: false },
                ticks: {
                    color: '#64748b',
                    maxRotation: 0,
                    autoSkip: true,
                    maxTicksLimit: 6,
                    font: { size: 10 }
                }
            }
        },
        plugins: {
            legend: {
                display: hasExpected || hasBands,
                position: 'top',
                labels: {
                    color: '#cbd5e1',
                    boxWidth: 12,
                    font: { size: 10 },
                    filter: (item) => item.text !== 'Baseline +2σ'
                }
            },
            tooltip: {
                backgroundColor: 'rgba(4, 15, 30, 0.95)',
                borderColor: 'rgba(34, 211, 238, 0.4)',
                borderWidth: 1,
                titleColor: '#67e8f9',
                bodyColor: '#f0f9ff',
                callbacks: {
                    afterBody: (items) => {
                        const idx = items?.[0]?.dataIndex;
                        const point = idx !== undefined ? data[idx] : null;
                        if (!point) return [];
                        const extra = [];
                        if (point.expected != null) {
                            extra.push(`Baseline Expected: ${Number(point.expected).toFixed(1)}${unit ? ` ${unit}` : ''}`);
                        }
                        if (point.isAnomaly) {
                            extra.push(`⚠ Anomaly Flagged (Score: ${Number(point.anomalyScore || 0).toFixed(2)})`);
                        }
                        return extra;
                    }
                }
            }
        }
    }), [min, max, hasExpected, hasBands, data, unit]);

    return <Line data={chartData} options={options} />;
});

export default VitalsChart;
