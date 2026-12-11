const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const crypto = require('crypto');

// DB_PATH lets containers keep the database on a mounted volume (default: next to this file)
const dbPath = process.env.DB_PATH
    ? path.resolve(process.env.DB_PATH)
    : path.resolve(__dirname, 'health_monitor.db');

const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error opening database:', err.message);
        return;
    }

    console.log('Connected to the SQLite database.');
    initDb();
});

function safeAddColumn(tableName, columnName, columnDef, label = 'Migration') {
    db.run(
        `ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef}`,
        (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error(`${label} (${tableName}.${columnName}):`, err.message);
            }
        }
    );
}

function initDb() {
    db.serialize(() => {
        db.run('PRAGMA journal_mode = WAL');
        db.run('PRAGMA busy_timeout = 5000');
        db.run('PRAGMA foreign_keys = ON');

        db.run(`CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sender_role TEXT,
            receiver_role TEXT,
            content TEXT,
            timestamp TEXT,
            status TEXT,
            astronaut_id TEXT
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS profiles (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT,
            role TEXT,
            age INTEGER,
            blood_type TEXT,
            medical_history TEXT
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS vitals_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT,
            heart_rate INTEGER,
            spo2 INTEGER,
            bp_sys INTEGER,
            bp_dia INTEGER,
            temperature REAL,
            stress_level INTEGER,
            sleep_hours REAL,
            risk_label TEXT,
            astronaut_id TEXT NOT NULL DEFAULT 'ASTRO_01'
        )`);

        // Local telemetry ticks persisted from the Health Intelligence Engine
        db.run(`CREATE TABLE IF NOT EXISTS vitals_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            astronaut_id TEXT NOT NULL,
            tick_seq INTEGER,
            run INTEGER NOT NULL DEFAULT 1,
            timestamp TEXT NOT NULL,
            heart_rate REAL,
            spo2 REAL,
            skin_temp REAL,
            hrv REAL,
            respiratory_rate REAL,
            sleep_hours REAL,
            activity_state TEXT,
            is_corrupted INTEGER NOT NULL DEFAULT 0,
            corruption_reason TEXT,
            anomaly_score REAL DEFAULT 0,
            is_anomaly INTEGER NOT NULL DEFAULT 0,
            trigger_alert INTEGER NOT NULL DEFAULT 0,
            zscores_json TEXT,
            expected_json TEXT,
            intelligence_json TEXT,
            created_at TEXT NOT NULL
        )`);

        db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_vitals_history_unique_tick
            ON vitals_history(astronaut_id, run, tick_seq)
            WHERE tick_seq IS NOT NULL`);

        db.run(`CREATE INDEX IF NOT EXISTS idx_vitals_history_astro_ts
            ON vitals_history(astronaut_id, timestamp DESC)`);

        // Personal baselines per astronaut persisted for offline reports & charts
        db.run(`CREATE TABLE IF NOT EXISTS astronaut_baselines (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            astronaut_id TEXT NOT NULL UNIQUE,
            calibration_samples INTEGER,
            calibration_hours REAL,
            calibration_ends TEXT,
            use_circadian INTEGER NOT NULL DEFAULT 1,
            sleep_baseline_hours REAL,
            trend_thresholds_json TEXT,
            metrics_json TEXT NOT NULL,
            baseline_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS tasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            text TEXT,
            completed INTEGER DEFAULT 0,
            timestamp TEXT,
            type TEXT DEFAULT 'personal'
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS health_alert_outbox (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            event_id TEXT NOT NULL UNIQUE,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            delivered_at TEXT
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS incidents (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            incident_id TEXT NOT NULL UNIQUE,
            event_id TEXT NOT NULL UNIQUE,
            astronaut_id TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'PENDING_MEDICAL_REVIEW',
            severity TEXT NOT NULL,
            event_type TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            assigned_role TEXT NOT NULL DEFAULT 'MEDICAL_OFFICER',
            source TEXT,
            payload_json TEXT,
            engine_status TEXT NOT NULL DEFAULT 'ACTIVE',
            detected_at TEXT,
            logged_at TEXT,
            sent_for_review_at TEXT,
            acknowledged_at TEXT,
            approved_or_escalated_at TEXT,
            closed_at TEXT
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS incident_actions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            incident_id TEXT NOT NULL,
            action_type TEXT NOT NULL,
            previous_status TEXT,
            new_status TEXT NOT NULL,
            actor TEXT,
            notes TEXT,
            request_id TEXT UNIQUE,
            created_at TEXT NOT NULL
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS incident_timeline (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            incident_id TEXT NOT NULL,
            milestone TEXT NOT NULL,
            status TEXT,
            actor TEXT,
            notes TEXT,
            occurred_at TEXT NOT NULL,
            FOREIGN KEY (incident_id) REFERENCES incidents(incident_id)
        )`);

        db.run(`CREATE INDEX IF NOT EXISTS idx_incident_timeline_incident
            ON incident_timeline(incident_id, occurred_at)`);

        db.run(`CREATE INDEX IF NOT EXISTS idx_incident_actions_incident
            ON incident_actions(incident_id, created_at)`);

        db.run(`CREATE INDEX IF NOT EXISTS idx_incidents_astronaut
            ON incidents(astronaut_id, created_at)`);

        db.run(`CREATE TABLE IF NOT EXISTS engine_sync_state (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            engine_instance_id TEXT NOT NULL,
            next_since_seq INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS engine_event_receipts (
            emission_id TEXT NOT NULL,
            engine_instance_id TEXT NOT NULL,
            sequence INTEGER NOT NULL,
            event_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            processed_at TEXT NOT NULL,
            PRIMARY KEY (engine_instance_id, emission_id)
        )`);

        // Offline reliability, outbox & sync history
        db.run(`CREATE TABLE IF NOT EXISTS system_sync_state (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            connection_mode TEXT NOT NULL DEFAULT 'ONLINE'
                CHECK(connection_mode IN ('ONLINE', 'BLACKOUT')),
            last_successful_sync_at TEXT,
            ai_service_status TEXT NOT NULL DEFAULT 'OFFLINE_STANDBY',
            updated_at TEXT NOT NULL
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS sync_outbox (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            entity_type TEXT NOT NULL
                CHECK(entity_type IN ('TELEMETRY', 'INCIDENT', 'ACTION', 'REPORT')),
            entity_id TEXT NOT NULL,
            idempotency_key TEXT NOT NULL UNIQUE,
            payload_json TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'PENDING'
                CHECK(status IN ('PENDING', 'SYNCED', 'FAILED')),
            retry_count INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            synced_at TEXT,
            created_at TEXT NOT NULL
        )`);

        db.run(`CREATE INDEX IF NOT EXISTS idx_sync_outbox_status_created
            ON sync_outbox(status, created_at)`);

        db.run(`CREATE TABLE IF NOT EXISTS sync_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            synced_at TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('SUCCESS', 'FAILED')),
            items_processed INTEGER NOT NULL DEFAULT 0,
            failure_reason TEXT
        )`);

        db.run(`CREATE INDEX IF NOT EXISTS idx_sync_history_synced_at
            ON sync_history(synced_at DESC)`);

        // Protocol-based recommended actions & audit log
        db.run(`CREATE TABLE IF NOT EXISTS recommended_actions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            incident_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            protocol_name TEXT NOT NULL,
            protocol_source TEXT NOT NULL,
            protocol_version TEXT NOT NULL,
            action_summary TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL'
                CHECK(status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'SENT')),
            created_at TEXT NOT NULL,
            updated_at TEXT,
            FOREIGN KEY (incident_id) REFERENCES incidents(incident_id)
        )`);

        db.run(`CREATE INDEX IF NOT EXISTS idx_recommended_actions_incident
            ON recommended_actions(incident_id, status)`);

        db.run(`CREATE TABLE IF NOT EXISTS action_audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            action_id INTEGER NOT NULL,
            incident_id TEXT NOT NULL,
            decision TEXT NOT NULL CHECK(decision IN ('APPROVED', 'REJECTED')),
            reviewer_name TEXT NOT NULL,
            notes TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (action_id) REFERENCES recommended_actions(id),
            FOREIGN KEY (incident_id) REFERENCES incidents(incident_id)
        )`);

        db.run(`CREATE INDEX IF NOT EXISTS idx_action_audit_log_incident
            ON action_audit_log(incident_id, created_at)`);

        // Deterministic offline HTML medical reports
        db.run(`CREATE TABLE IF NOT EXISTS offline_reports (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            incident_id TEXT NOT NULL,
            report_html TEXT NOT NULL,
            file_path TEXT,
            generated_at TEXT NOT NULL,
            sync_status TEXT NOT NULL DEFAULT 'PENDING'
                CHECK(sync_status IN ('PENDING', 'SYNCED', 'FAILED')),
            FOREIGN KEY (incident_id) REFERENCES incidents(incident_id)
        )`);

        db.run(`CREATE INDEX IF NOT EXISTS idx_offline_reports_incident
            ON offline_reports(incident_id, generated_at DESC)`);

        // Authentication users
        db.run(`CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            password_salt TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('admin', 'astronaut', 'doctor')),
            astronaut_id TEXT UNIQUE,
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL
        )`);

        // Persistent sessions
        db.run(`CREATE TABLE IF NOT EXISTS user_sessions (
            sid TEXT PRIMARY KEY,
            sess TEXT NOT NULL,
            expires INTEGER NOT NULL
        )`);

        db.run(`CREATE INDEX IF NOT EXISTS idx_user_sessions_expires
            ON user_sessions(expires)`);

        // Safe column migrations for existing databases
        safeAddColumn('incidents', 'engine_status', "TEXT NOT NULL DEFAULT 'ACTIVE'", 'Incidents migration');
        safeAddColumn('incidents', 'event_type', 'TEXT', 'Incidents migration');
        safeAddColumn('incidents', 'detected_at', 'TEXT', 'Incident timeline migration');
        safeAddColumn('incidents', 'logged_at', 'TEXT', 'Incident timeline migration');
        safeAddColumn('incidents', 'sent_for_review_at', 'TEXT', 'Incident timeline migration');
        safeAddColumn('incidents', 'acknowledged_at', 'TEXT', 'Incident timeline migration');
        safeAddColumn('incidents', 'approved_or_escalated_at', 'TEXT', 'Incident timeline migration');
        safeAddColumn('incidents', 'closed_at', 'TEXT', 'Incident timeline migration');

        safeAddColumn('messages', 'astronaut_id', 'TEXT', 'Messages migration');
        safeAddColumn('tasks', 'type', "TEXT DEFAULT 'personal'", 'Tasks migration');
        safeAddColumn('vitals_log', 'astronaut_id', "TEXT NOT NULL DEFAULT 'ASTRO_01'", 'Vitals migration');

        // WF05: Smart Escalation + AI Triage Brief migrations
        const incidentTriageColumns = [
            ['triage_brief_json', 'TEXT'],
            ['triage_status', "TEXT NOT NULL DEFAULT 'PENDING'"],
            ['triage_generated_at', 'TEXT']
        ];

        incidentTriageColumns.forEach(([column, definition]) => {
            safeAddColumn('incidents', column, definition, 'WF05 incidents migration');
        });

        db.run(`CREATE TABLE IF NOT EXISTS incident_triage_jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            incident_id TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL DEFAULT 'PENDING'
                CHECK(status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED')),
            attempt_count INTEGER NOT NULL DEFAULT 0,
            locked_at TEXT,
            completed_at TEXT,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (incident_id) REFERENCES incidents(incident_id)
        )`);

        db.run(`CREATE INDEX IF NOT EXISTS idx_triage_jobs_status_created
            ON incident_triage_jobs(status, created_at)`);

        db.run(`CREATE TABLE IF NOT EXISTS incident_escalations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            incident_id TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL DEFAULT 'ACTIVE'
                CHECK(status IN ('ACTIVE', 'CANCELLED', 'COMPLETED')),
            stage TEXT NOT NULL DEFAULT 'REMINDER_1'
                CHECK(stage IN ('REMINDER_1', 'ESCALATED')),
            due_at TEXT NOT NULL,
            reminder_count INTEGER NOT NULL DEFAULT 0,
            last_request_id TEXT UNIQUE,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            cancelled_at TEXT,
            FOREIGN KEY (incident_id) REFERENCES incidents(incident_id)
        )`);

        db.run(`CREATE INDEX IF NOT EXISTS idx_escalations_due
            ON incident_escalations(status, due_at)`);

        // End WF05 migrations

        // Seed default sync state row (id = 1)
        const now = new Date().toISOString();
        db.run(
            `INSERT OR IGNORE INTO system_sync_state
             (id, connection_mode, last_successful_sync_at, ai_service_status, updated_at)
             VALUES (1, 'ONLINE', NULL, 'OFFLINE_STANDBY', ?)`,
            [now]
        );

        seedDefaultUsers();
    });
}

function seedDefaultUsers() {
    // Demo accounts are created once (INSERT OR IGNORE). Set SEED_PASSWORD before the FIRST start
    // of a deployment that is reachable from the internet; existing users are never modified.
    const SEED_PASSWORD = process.env.SEED_PASSWORD || '123456';
    if (SEED_PASSWORD === '123456' && process.env.NODE_ENV === 'production') {
        console.warn('[security] Demo accounts use the default password. Set SEED_PASSWORD before first start, or change the passwords.');
    }
    const accounts = [
        { username: 'admin', password: SEED_PASSWORD, role: 'admin', astronautId: null },
        { username: 'astro01', password: SEED_PASSWORD, role: 'astronaut', astronautId: 'ASTRO_01' },
        { username: 'astro02', password: SEED_PASSWORD, role: 'astronaut', astronautId: 'ASTRO_02' },
        { username: 'astro03', password: SEED_PASSWORD, role: 'astronaut', astronautId: 'ASTRO_03' },
        { username: 'astro04', password: SEED_PASSWORD, role: 'astronaut', astronautId: 'ASTRO_04' },
        { username: 'doctor', password: SEED_PASSWORD, role: 'doctor', astronautId: null }
    ];

    const insert = db.prepare(`
        INSERT OR IGNORE INTO users
        (username, password_salt, password_hash, role, astronaut_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
    `);

    for (const account of accounts) {
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.scryptSync(account.password, salt, 64).toString('hex');

        insert.run(
            account.username,
            salt,
            hash,
            account.role,
            account.astronautId,
            new Date().toISOString()
        );
    }

    insert.finalize((err) => {
        if (err) {
            console.error('User seeding failed:', err.message);
            return;
        }

        console.log('Authentication database initialized.');
    });
}

module.exports = db;
