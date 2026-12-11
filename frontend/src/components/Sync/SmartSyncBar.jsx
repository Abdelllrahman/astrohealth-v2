import React, { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { API_URL } from '../../config';
import { useAuth } from '../../context/AuthContext';
import './SmartSyncBar.css';

const formatSyncTime = (iso) => {
    if (!iso) return 'Never';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString(undefined, {
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
    });
};

const SmartSyncBar = ({ onSyncStatusChange, refreshKey = 0, extraActions = null }) => {
    const { user } = useAuth();
    const canControlSync = user?.role === 'doctor' || user?.role === 'admin';

    const [syncState, setSyncState] = useState({
        connection_mode: 'ONLINE',
        pending_outbox_count: 0,
        failed_outbox_count: 0,
        last_successful_sync_at: null,
        ai_service_status: 'OFFLINE_STANDBY',
        recent_sync_history: [],
        pending_items: []
    });
    const [busy, setBusy] = useState('');
    const [feedback, setFeedback] = useState(null);
    const [historyOpen, setHistoryOpen] = useState(false);
    const onSyncStatusChangeRef = useRef(onSyncStatusChange);

    useEffect(() => {
        onSyncStatusChangeRef.current = onSyncStatusChange;
    }, [onSyncStatusChange]);

    const fetchSyncStatus = useCallback(async () => {
        try {
            const res = await axios.get(`${API_URL}/api/sync/status`, { timeout: 6000 });
            if (res.data?.success) {
                setSyncState(res.data);
                onSyncStatusChangeRef.current?.(res.data);
            }
        } catch {
            // Keep last known sync status if backend poll fails momentarily
        }
    }, []);

    useEffect(() => {
        if (!historyOpen) return undefined;
        const onKeyDown = (e) => {
            if (e.key === 'Escape') setHistoryOpen(false);
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [historyOpen]);

    useEffect(() => {
        fetchSyncStatus();
        const timer = setInterval(fetchSyncStatus, 8000);
        return () => clearInterval(timer);
    }, [fetchSyncStatus, refreshKey]);

    const handleToggleConnection = async () => {
        if (!canControlSync || busy) return;
        const nextMode = syncState.connection_mode === 'ONLINE' ? 'BLACKOUT' : 'ONLINE';
        setBusy('mode');
        setFeedback(null);
        try {
            const res = await axios.post(
                `${API_URL}/api/system/connection-mode`,
                { connection_mode: nextMode },
                { timeout: 10000 }
            );
            if (res.data?.status) {
                setSyncState(res.data.status);
                onSyncStatusChange?.(res.data.status);
            } else {
                await fetchSyncStatus();
            }

            if (nextMode === 'ONLINE' && res.data?.auto_sync_triggered) {
                const count = res.data?.sync_result?.items_processed ?? 0;
                setFeedback({
                    isError: false,
                    text: `Reconnected ONLINE · Auto-synced ${count} queued item(s)`
                });
            } else {
                setFeedback({
                    isError: nextMode === 'BLACKOUT',
                    text: nextMode === 'BLACKOUT'
                        ? 'Link switched to BLACKOUT (offline buffering active)'
                        : 'Link restored to ONLINE'
                });
            }
        } catch (err) {
            setFeedback({
                isError: true,
                text: err.response?.data?.error || 'Failed to switch connection mode'
            });
        } finally {
            setBusy('');
        }
    };

    const handleManualSync = async () => {
        if (!canControlSync || busy) return;
        setBusy('sync');
        setFeedback(null);
        try {
            const res = await axios.post(`${API_URL}/api/sync/trigger`, { source: 'dashboard' }, { timeout: 10000 });
            await fetchSyncStatus();
            if (res.data?.success) {
                setFeedback({
                    isError: false,
                    text: `Synced ${res.data.items_processed ?? 0} outbox item(s)`
                });
            } else {
                setFeedback({
                    isError: true,
                    text: res.data?.failure_reason || 'Sync deferred'
                });
            }
        } catch (err) {
            setFeedback({
                isError: true,
                text: err.response?.data?.error || 'Sync trigger failed'
            });
        } finally {
            setBusy('');
        }
    };

    const isBlackout = syncState.connection_mode === 'BLACKOUT';
    const pendingCount = Number(syncState.pending_outbox_count || 0);

    return (
        <>
            <div className={`sync-bar-wrap${isBlackout ? ' is-blackout' : ''}`} role="region" aria-label="Smart Sync Status">
                <div className="sync-bar-inner">
                    <div className="sync-bar-metrics">
                        <span className={`sync-pill ${isBlackout ? 'is-blackout' : 'is-online'}`}>
                            <span className="sync-dot" aria-hidden="true" />
                            Link: {syncState.connection_mode}
                        </span>

                        <span className={`sync-pill ${pendingCount > 0 ? 'is-pending' : ''}`}>
                            Outbox Pending: {pendingCount}
                        </span>

                        <span className="sync-pill is-standby">
                            AI Service: {syncState.ai_service_status || 'OFFLINE_STANDBY'}
                        </span>

                        <span className="sync-meta-item">
                            Last Sync: <strong>{formatSyncTime(syncState.last_successful_sync_at)}</strong>
                        </span>
                    </div>

                    <div className="sync-bar-actions">
                        {feedback && (
                            <span className={`sync-feedback${feedback.isError ? ' is-error' : ''}`}>
                                {feedback.text}
                            </span>
                        )}

                        {canControlSync && (
                            <>
                                <button
                                    type="button"
                                    className={`sync-btn${isBlackout ? ' is-primary' : ' is-warn'}`}
                                    disabled={Boolean(busy)}
                                    onClick={handleToggleConnection}
                                >
                                    {busy === 'mode'
                                        ? 'Updating...'
                                        : isBlackout
                                            ? 'Restore ONLINE'
                                            : 'Simulate BLACKOUT'}
                                </button>

                                <button
                                    type="button"
                                    className="sync-btn"
                                    disabled={Boolean(busy)}
                                    onClick={handleManualSync}
                                >
                                    {busy === 'sync' ? 'Syncing...' : 'Sync Now'}
                                </button>
                            </>
                        )}

                        <button
                            type="button"
                            className="sync-btn"
                            onClick={() => {
                                fetchSyncStatus();
                                setHistoryOpen(true);
                            }}
                        >
                            Sync History ({syncState.recent_sync_history?.length || 0})
                        </button>

                        {extraActions}
                    </div>
                </div>
            </div>

            {historyOpen && (
                <div className="sync-modal-backdrop" role="dialog" aria-modal="true" aria-label="Sync History">
                    <div className="sync-modal">
                        <div className="sync-modal-head">
                            <h3>Offline Sync &amp; Outbox History</h3>
                            <button
                                type="button"
                                className="sync-modal-close"
                                aria-label="Close Sync History"
                                onClick={() => setHistoryOpen(false)}
                            >
                                ✕
                            </button>
                        </div>

                        <div className="sync-modal-body">
                            <div className="sync-modal-section">
                                <h4>Pending Outbox Queue ({syncState.pending_items?.length || 0})</h4>
                                {(!syncState.pending_items || syncState.pending_items.length === 0) ? (
                                    <div className="sync-meta-item">No pending items in local SQLite outbox.</div>
                                ) : (
                                    <table className="sync-table">
                                        <thead>
                                            <tr>
                                                <th>Entity</th>
                                                <th>ID</th>
                                                <th>Idempotency Key</th>
                                                <th>Status</th>
                                                <th>Created</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {syncState.pending_items.map((item) => (
                                                <tr key={item.id}>
                                                    <td>{item.entity_type}</td>
                                                    <td>{item.entity_id}</td>
                                                    <td style={{ fontFamily: 'monospace', fontSize: '0.7rem' }}>{item.idempotency_key}</td>
                                                    <td><span className="sync-badge is-pending">{item.status}</span></td>
                                                    <td>{formatSyncTime(item.created_at)}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                )}
                            </div>

                            <div className="sync-modal-section">
                                <h4>Recent Sync Runs</h4>
                                {(!syncState.recent_sync_history || syncState.recent_sync_history.length === 0) ? (
                                    <div className="sync-meta-item">No sync batches recorded yet.</div>
                                ) : (
                                    <table className="sync-table">
                                        <thead>
                                            <tr>
                                                <th>Timestamp</th>
                                                <th>Status</th>
                                                <th>Items</th>
                                                <th>Details / Failure Reason</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {syncState.recent_sync_history.map((run) => (
                                                <tr key={run.id}>
                                                    <td>{formatSyncTime(run.synced_at)}</td>
                                                    <td>
                                                        <span className={`sync-badge ${run.status === 'SUCCESS' ? 'is-success' : 'is-failed'}`}>
                                                            {run.status}
                                                        </span>
                                                    </td>
                                                    <td>{run.items_processed}</td>
                                                    <td>{run.failure_reason || 'Batch synchronized idempotently'}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                )}
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </>
    );
};

export default SmartSyncBar;
