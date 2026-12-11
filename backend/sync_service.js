const axios = require('axios');
const { dbGet, dbAll, dbRun } = require('./db_helpers');

let syncInProgress = false;

async function ensureSyncState() {
    const existing = await dbGet('SELECT * FROM system_sync_state WHERE id = 1');
    if (existing) return existing;

    const now = new Date().toISOString();
    await dbRun(
        `INSERT OR IGNORE INTO system_sync_state
         (id, connection_mode, last_successful_sync_at, ai_service_status, updated_at)
         VALUES (1, 'ONLINE', NULL, 'OFFLINE_STANDBY', ?)`,
        [now]
    );
    return dbGet('SELECT * FROM system_sync_state WHERE id = 1');
}

async function enqueueOutbox({ entityType, entityId, idempotencyKey, payload }) {
    const allowed = new Set(['TELEMETRY', 'INCIDENT', 'ACTION', 'REPORT']);
    if (!allowed.has(entityType)) {
        throw new Error(`Unsupported outbox entity_type: ${entityType}`);
    }

    const now = new Date().toISOString();
    const payloadJson = typeof payload === 'string' ? payload : JSON.stringify(payload || {});

    const res = await dbRun(
        `INSERT OR IGNORE INTO sync_outbox
         (entity_type, entity_id, idempotency_key, payload_json, status, retry_count, created_at)
         VALUES (?, ?, ?, ?, 'PENDING', 0, ?)`,
        [entityType, String(entityId), String(idempotencyKey), payloadJson, now]
    );

    return {
        queued: res.changes > 0,
        duplicate: res.changes === 0,
        idempotency_key: idempotencyKey
    };
}

async function getSyncStatus() {
    const state = await ensureSyncState();
    const pendingRow = await dbGet(
        "SELECT COUNT(*) AS count FROM sync_outbox WHERE status = 'PENDING'"
    );
    const failedRow = await dbGet(
        "SELECT COUNT(*) AS count FROM sync_outbox WHERE status = 'FAILED'"
    );
    const syncedRow = await dbGet(
        "SELECT COUNT(*) AS count FROM sync_outbox WHERE status = 'SYNCED'"
    );
    const history = await dbAll(
        'SELECT id, synced_at, status, items_processed, failure_reason FROM sync_history ORDER BY id DESC LIMIT 15'
    );
    const pendingItems = await dbAll(
        "SELECT id, entity_type, entity_id, idempotency_key, status, retry_count, created_at FROM sync_outbox WHERE status = 'PENDING' ORDER BY id ASC LIMIT 25"
    );

    return {
        connection_mode: state.connection_mode,
        pending_outbox_count: pendingRow?.count || 0,
        failed_outbox_count: failedRow?.count || 0,
        synced_outbox_count: syncedRow?.count || 0,
        last_successful_sync_at: state.last_successful_sync_at,
        ai_service_status: state.ai_service_status || 'OFFLINE_STANDBY',
        updated_at: state.updated_at,
        recent_sync_history: history,
        pending_items: pendingItems
    };
}

async function deliverOutboxItem(item) {
    const optionalWebhook = process.env.SYNC_OUTBOX_WEBHOOK_URL || '';
    if (!optionalWebhook) {
        return { delivered: true, mode: 'local_ack' };
    }

    await axios.post(
        optionalWebhook,
        {
            idempotency_key: item.idempotency_key,
            entity_type: item.entity_type,
            entity_id: item.entity_id,
            payload: JSON.parse(item.payload_json || '{}')
        },
        {
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': process.env.API_KEY || ''
            },
            timeout: 8000
        }
    );
    return { delivered: true, mode: 'remote_webhook' };
}

async function processOutboxSync({ triggerSource = 'manual' } = {}) {
    if (syncInProgress) {
        return {
            success: false,
            in_progress: true,
            items_processed: 0,
            message: 'Sync already in progress'
        };
    }

    syncInProgress = true;
    const now = new Date().toISOString();

    try {
        const state = await ensureSyncState();

        if (state.connection_mode === 'BLACKOUT') {
            const pendingRow = await dbGet(
                "SELECT COUNT(*) AS count FROM sync_outbox WHERE status = 'PENDING'"
            );
            const reason = `Connection mode is BLACKOUT (${triggerSource}); outbound sync deferred`;

            await dbRun(
                `INSERT INTO sync_history (synced_at, status, items_processed, failure_reason)
                 VALUES (?, 'FAILED', 0, ?)`,
                [now, reason]
            );

            return {
                success: false,
                connection_mode: 'BLACKOUT',
                items_processed: 0,
                pending_outbox_count: pendingRow?.count || 0,
                failure_reason: reason,
                synced_at: now
            };
        }

        const pendingItems = await dbAll(
            "SELECT * FROM sync_outbox WHERE status = 'PENDING' ORDER BY id ASC"
        );

        let processedCount = 0;
        let failedCount = 0;
        let firstError = null;
        const seenKeys = new Set();

        for (const item of pendingItems) {
            if (seenKeys.has(item.idempotency_key)) {
                continue;
            }
            seenKeys.add(item.idempotency_key);

            try {
                await deliverOutboxItem(item);

                const itemSyncedAt = new Date().toISOString();
                const updateRes = await dbRun(
                    `UPDATE sync_outbox
                     SET status = 'SYNCED', synced_at = ?, last_error = NULL
                     WHERE id = ? AND status = 'PENDING'`,
                    [itemSyncedAt, item.id]
                );

                if (updateRes.changes > 0) {
                    processedCount += 1;

                    let payload = {};
                    try {
                        payload = JSON.parse(item.payload_json || '{}');
                    } catch {
                        payload = {};
                    }

                    if (item.entity_type === 'ACTION') {
                        const actionId = Number(payload.action_id || item.entity_id);
                        if (Number.isInteger(actionId) && actionId > 0) {
                            await dbRun(
                                `UPDATE recommended_actions
                                 SET status = 'SENT', updated_at = ?
                                 WHERE id = ? AND status = 'APPROVED'`,
                                [itemSyncedAt, actionId]
                            );
                        }
                    } else if (item.entity_type === 'REPORT') {
                        const reportId = Number(payload.report_id || item.entity_id);
                        if (Number.isInteger(reportId) && reportId > 0) {
                            await dbRun(
                                `UPDATE offline_reports
                                 SET sync_status = 'SYNCED'
                                 WHERE id = ?`,
                                [reportId]
                            );
                        }
                    }
                }
            } catch (itemErr) {
                failedCount += 1;
                if (!firstError) firstError = itemErr.message;
                await dbRun(
                    `UPDATE sync_outbox
                     SET retry_count = retry_count + 1, last_error = ?
                     WHERE id = ?`,
                    [itemErr.message, item.id]
                );
            }
        }

        const completedAt = new Date().toISOString();

        if (failedCount > 0 && processedCount === 0) {
            await dbRun(
                `INSERT INTO sync_history (synced_at, status, items_processed, failure_reason)
                 VALUES (?, 'FAILED', 0, ?)`,
                [completedAt, firstError || 'Outbound sync failed']
            );

            const statusSnapshot = await getSyncStatus();
            return {
                success: false,
                connection_mode: state.connection_mode,
                items_processed: 0,
                failed_count: failedCount,
                failure_reason: firstError,
                synced_at: completedAt,
                ...statusSnapshot
            };
        }

        await dbRun(
            `UPDATE system_sync_state
             SET last_successful_sync_at = ?, updated_at = ?
             WHERE id = 1`,
            [completedAt, completedAt]
        );

        await dbRun(
            `INSERT INTO sync_history (synced_at, status, items_processed, failure_reason)
             VALUES (?, 'SUCCESS', ?, ?)`,
            [completedAt, processedCount, failedCount > 0 ? `Partial failure: ${firstError}` : null]
        );

        const statusSnapshot = await getSyncStatus();
        return {
            success: true,
            items_processed: processedCount,
            failed_count: failedCount,
            synced_at: completedAt,
            ...statusSnapshot
        };
    } finally {
        syncInProgress = false;
    }
}

async function setConnectionMode(requestedMode) {
    const mode = String(requestedMode || '').toUpperCase().trim();
    if (mode !== 'ONLINE' && mode !== 'BLACKOUT') {
        const err = new Error("connection_mode must be 'ONLINE' or 'BLACKOUT'");
        err.statusCode = 400;
        throw err;
    }

    const previous = await ensureSyncState();
    const now = new Date().toISOString();

    await dbRun(
        `UPDATE system_sync_state
         SET connection_mode = ?, updated_at = ?
         WHERE id = 1`,
        [mode, now]
    );

    let syncResult = null;
    if (mode === 'ONLINE' && (previous.connection_mode === 'BLACKOUT' || true)) {
        const pendingRow = await dbGet(
            "SELECT COUNT(*) AS count FROM sync_outbox WHERE status = 'PENDING'"
        );
        if ((pendingRow?.count || 0) > 0 || previous.connection_mode === 'BLACKOUT') {
            syncResult = await processOutboxSync({ triggerSource: 'reconnect' });
        }
    }

    const status = await getSyncStatus();
    return {
        success: true,
        previous_mode: previous.connection_mode,
        connection_mode: status.connection_mode,
        auto_sync_triggered: Boolean(syncResult),
        sync_result: syncResult,
        status
    };
}

module.exports = {
    ensureSyncState,
    enqueueOutbox,
    getSyncStatus,
    processOutboxSync,
    setConnectionMode
};
