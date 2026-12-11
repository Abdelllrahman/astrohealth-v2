import React, { memo, useMemo } from 'react';
import { Doughnut, Bar } from 'react-chartjs-2';
import {
    Chart as ChartJS,
    ArcElement,
    BarElement,
    CategoryScale,
    LinearScale,
    Tooltip,
    Legend
} from 'chart.js';
import Card from '../Common/Card';

ChartJS.register(ArcElement, BarElement, CategoryScale, LinearScale, Tooltip, Legend);

const DOUGHNUT_OPTIONS = {
    responsive: true,
    maintainAspectRatio: false,
    cutout: '62%',
    plugins: {
        legend: {
            position: 'right',
            labels: { color: '#cbd5e1', boxWidth: 11, font: { size: 11 } }
        }
    }
};

const BAR_OPTIONS = {
    responsive: true,
    maintainAspectRatio: false,
    indexAxis: 'y',
    plugins: { legend: { display: false } },
    scales: {
        x: {
            beginAtZero: true,
            ticks: { stepSize: 1, color: '#94a3b8', font: { size: 11 } },
            grid: { color: 'rgba(148, 163, 184, 0.14)' }
        },
        y: {
            ticks: { color: '#cbd5e1', font: { size: 11 } },
            grid: { display: false }
        }
    }
};

const IncidentAnalyticsChart = memo(({ incidents = [] }) => {
    const stats = useMemo(() => {
        const sevCounts = {
            HIGH_REVIEW_PRIORITY: 0,
            MODERATE_DEVIATION: 0,
            LOW_DEVIATION: 0,
            OTHER: 0
        };
        const statusCounts = {
            PENDING_MEDICAL_REVIEW: 0,
            ACKNOWLEDGED: 0,
            IN_REVIEW: 0,
            REVIEW_COMPLETED: 0
        };

        for (const inc of incidents) {
            const sev = String(inc.severity || '').toUpperCase();
            if (sev in sevCounts) sevCounts[sev] += 1;
            else if (sev === 'HIGH') sevCounts.HIGH_REVIEW_PRIORITY += 1;
            else if (sev === 'MEDIUM') sevCounts.MODERATE_DEVIATION += 1;
            else if (sev === 'LOW') sevCounts.LOW_DEVIATION += 1;
            else sevCounts.OTHER += 1;

            const st = String(inc.status || '').toUpperCase();
            if (st in statusCounts) statusCounts[st] += 1;
        }

        return { sevCounts, statusCounts };
    }, [incidents]);

    const severityData = useMemo(() => ({
        labels: ['High Priority', 'Moderate', 'Low', 'Other'],
        datasets: [
            {
                data: [
                    stats.sevCounts.HIGH_REVIEW_PRIORITY,
                    stats.sevCounts.MODERATE_DEVIATION,
                    stats.sevCounts.LOW_DEVIATION,
                    stats.sevCounts.OTHER
                ],
                backgroundColor: ['#f87171', '#fbbf24', '#38bdf8', '#64748b'],
                borderColor: '#041122',
                borderWidth: 2
            }
        ]
    }), [stats.sevCounts]);

    const lifecycleData = useMemo(() => ({
        labels: ['Pending Review', 'Acknowledged', 'In Review', 'Completed'],
        datasets: [
            {
                label: 'Incidents',
                data: [
                    stats.statusCounts.PENDING_MEDICAL_REVIEW,
                    stats.statusCounts.ACKNOWLEDGED,
                    stats.statusCounts.IN_REVIEW,
                    stats.statusCounts.REVIEW_COMPLETED
                ],
                backgroundColor: ['#f97316', '#38bdf8', '#a78bfa', '#34d399'],
                borderRadius: 6
            }
        ]
    }), [stats.statusCounts]);

    return (
        <Card title="Incident Severity & Lifecycle Breakdown">
            {incidents.length === 0 ? (
                <div style={{ color: '#94a3b8', fontSize: '0.86rem', padding: '14px 0' }}>
                    No incidents logged for this astronaut yet.
                </div>
            ) : (
                <div style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
                    gap: 20,
                    alignItems: 'center'
                }}>
                    <div style={{ height: 210, position: 'relative' }}>
                        <Doughnut
                            data={severityData}
                            options={DOUGHNUT_OPTIONS}
                        />
                    </div>

                    <div style={{ height: 210 }}>
                        <Bar
                            data={lifecycleData}
                            options={BAR_OPTIONS}
                        />
                    </div>
                </div>
            )}
        </Card>
    );
});

export default IncidentAnalyticsChart;
