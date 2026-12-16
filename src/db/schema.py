"""Ordered migration steps. docs/architecture.md §4 is the canon of the schema the
steps produce: column names, types, defaults and primary keys of the surviving tables
must match §4 exactly (§4 shows them after the last step; the version-2 enrollment
delta mirrors §4's "Миграция 2 — enrollment" block, and the tables version 9 drops
appear in §4 only as that drop). The migration
runner (migrations.py) applies these steps under an explicit BEGIN IMMEDIATE
transaction each.

A step is ``(target_version: int, statements: list[str])``. Each statement is a
single DDL/DML operation; the runner executes them in order inside one
transaction and then sets ``PRAGMA user_version = target_version``.
"""

# --- Version 1: the full initial schema (§4) --------------------------------
_V1_STATEMENTS: list[str] = [
    # instances
    """
    CREATE TABLE instances (
        id TEXT PRIMARY KEY,                  -- instanceId from extension settings
        title TEXT,                           -- human-readable name, arrives in hello
        conn_epoch INTEGER NOT NULL DEFAULT 0,-- monotonic connection counter
        connected INTEGER NOT NULL DEFAULT 0,
        focused_window_id INTEGER,            -- instance's foreground window, NULL = none
        session_id TEXT,
        snapshot_at INTEGER,                  -- server time the request was sent
        last_seen_at INTEGER,
        reject_reason TEXT,                   -- reason of last rejection (auth/protocol)
        reject_at INTEGER,
        allow_execute_js INTEGER NOT NULL DEFAULT 0
    )
    """,
    # tabs
    """
    CREATE TABLE tabs (
        instance_id TEXT NOT NULL,
        tab_id INTEGER NOT NULL,
        window_id INTEGER,
        url TEXT,
        title TEXT,
        fav_icon_url TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 0,
        opened_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        age_unknown INTEGER NOT NULL DEFAULT 0,     -- age was assigned, not observed
        self_navigating INTEGER NOT NULL DEFAULT 0, -- page navigates itself (§5)
        audible INTEGER NOT NULL DEFAULT 0,         -- audible: close guard (§7)
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (instance_id, tab_id)
    )
    """,
    # windows
    """
    CREATE TABLE windows (
        instance_id TEXT NOT NULL,
        window_id INTEGER NOT NULL,
        type TEXT NOT NULL,                   -- normal | popup | app | devtools
        state TEXT,                           -- normal | minimized | maximized | fullscreen
        PRIMARY KEY (instance_id, window_id)
    )
    """,
    # rules
    """
    CREATE TABLE rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pattern TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        singleton INTEGER NOT NULL DEFAULT 0,
        canonical_url TEXT,
        note TEXT,
        invalid INTEGER NOT NULL DEFAULT 0,   -- does not compile; excluded from matching
        created_at INTEGER NOT NULL
    )
    """,
    # actions
    """
    CREATE TABLE actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pass_id TEXT,                         -- pass id: lets a whole pass be rolled back
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        instance_from TEXT,
        instance_to TEXT,
        tab_id INTEGER,                       -- source tab
        session_id_from TEXT,                 -- source session at decision time
        tab_id_to INTEGER,                    -- copy created by phase A (§7 step 7)
        session_id_to TEXT,                   -- target session at ack time
        origin_action_id INTEGER,             -- phase B -> phase A row; restore -> close
        rule_id INTEGER,                      -- which rule decided; NULL for the drain
        rule_pattern TEXT,                    -- copy of the pattern: rule may be deleted
        -- WHY this row exists. On a row with status='deferred' this is the CAUSE and
        -- `reason` carries the aggregated COUNT, not a message — /metrics builds the
        -- `curator_deferred_total{cause}` label from this column, so the vocabulary is
        -- load-bearing rather than descriptive:
        --   pass routing : rule_home | unruled_drain | dedupe | singleton
        --   deferrals    : target_not_ready | dup_same_pass
        --   manual verbs : reset (§8) | undo (§10) | mcp_relocate (§11)
        decision TEXT,
        src_opened_at INTEGER,                -- source clock, inherited by the copy
        src_last_active_at INTEGER,
        src_age_unknown INTEGER NOT NULL DEFAULT 0,
        url TEXT,                             -- full, for the archive and restore
        url_norm TEXT,                        -- origin+path, for search and dedupe
        title TEXT,
        pinned INTEGER,
        reason TEXT,                          -- rejection reason or a counter on deferred
        initiator TEXT NOT NULL,              -- curator | mcp | user
        detail TEXT,                          -- payload by kind: on *_close - survivor
        restored_at INTEGER
    )
    """,
    "CREATE INDEX actions_ts       ON actions(ts)",
    "CREATE INDEX actions_pass     ON actions(pass_id)",
    "CREATE INDEX actions_url_norm ON actions(url_norm)",
    "CREATE INDEX actions_origin   ON actions(origin_action_id)",
    # passes
    """
    CREATE TABLE passes (                     -- fact of a pass: a pass with no
        pass_id TEXT PRIMARY KEY,             -- decisions writes no actions rows
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        ok INTEGER,                           -- NULL = did not finish
        instances_ready INTEGER,
        tabs_considered INTEGER,
        actions_count INTEGER,
        error TEXT
    )
    """,
    "CREATE INDEX passes_started ON passes(started_at)",
    # js_audit
    """
    CREATE TABLE js_audit (                   -- separate retention: the only trace
        id INTEGER PRIMARY KEY AUTOINCREMENT, -- of arbitrary code execution
        ts INTEGER NOT NULL,
        instance_id TEXT NOT NULL,
        tab_id INTEGER,
        url_at_exec TEXT,
        world TEXT,
        code TEXT NOT NULL,                   -- full, never truncated
        outcome TEXT,                         -- ok | error | disabled
        initiator TEXT NOT NULL,              -- user | mcp | curator
        auth_ctx TEXT,                        -- transport, address, MCP session id
        detail TEXT
    )
    """,
    # quarantine
    """
    CREATE TABLE quarantine (
        instance_id TEXT NOT NULL,
        url TEXT NOT NULL,                    -- keyed by URL, not tab_id: tab_id
        strikes INTEGER NOT NULL DEFAULT 0,   -- evaporates on browser restart
        until INTEGER NOT NULL,
        reason TEXT,
        PRIMARY KEY (instance_id, url)
    )
    """,
    # exemptions
    """
    CREATE TABLE exemptions (
        instance_id TEXT NOT NULL,
        url TEXT NOT NULL,
        until INTEGER NOT NULL,
        reason TEXT,
        PRIMARY KEY (instance_id, url)
    )
    """,
    # quick_links
    """
    CREATE TABLE quick_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT NOT NULL UNIQUE,
        title TEXT,
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL
    )
    """,
    # settings — runtime state, NOT config: pass lease, curator_stopped_at,
    # resume_pending, the runtime execute_js switch.
    "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)",
]

# --- Version 2: enrollment storage -----------------------------------------
# Per-install secrets: an instance says hello with an install_uuid + a per-install
# secret. This step adds the tables, columns and the guarding index, and migrates
# existing rows.
#
# Each ALTER TABLE / CREATE / UPDATE is ONE statement and its OWN list entry: the
# runner executes them individually inside a single BEGIN IMMEDIATE transaction, so
# a SQLite build that rejects multiple ADD COLUMN per statement is never a factor.
_V2_STATEMENTS: list[str] = [
    # Pending enrollment requests. Keyed by install_uuid so a repeat hello UPSERTs
    # the same row rather than piling up.
    """
    CREATE TABLE enroll_requests (
        install_uuid TEXT PRIMARY KEY,
        origin TEXT,                          -- chrome-extension:// origin of the hello
        suggested_title TEXT,                 -- human-readable name proposed by the client
        protocol_version INTEGER NOT NULL,
        secret_hash TEXT NOT NULL,            -- sha256 of the raw secret (server-hashed on
                                              -- receipt); the raw secret is never stored
        first_seen_at INTEGER NOT NULL,       -- NOT bumped by a repeat: else the TTL is never
                                              -- reached and a stale request lives forever
        last_seen_at INTEGER NOT NULL
    )
    """,
    # Audit trail of operator/admin actions (approve, revoke, open-window, ...).
    # Deliberately OUTSIDE retention (src/db/retention.py): a security trail is kept.
    """
    CREATE TABLE admin_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        action TEXT NOT NULL,
        install_uuid TEXT,
        instance_id TEXT,
        initiator TEXT NOT NULL,              -- who acted: admin | system
        detail TEXT
    )
    """,
    "CREATE INDEX admin_audit_ts ON admin_audit(ts)",
    # New instances columns. Default 'pending' (NOT 'active'): a post-migration hello
    # must not silently re-activate a row — approval is an explicit later step.
    "ALTER TABLE instances ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'",
    "ALTER TABLE instances ADD COLUMN secret_hash TEXT",
    "ALTER TABLE instances ADD COLUMN install_uuid TEXT",
    "ALTER TABLE instances ADD COLUMN enrolled_at INTEGER",
    "ALTER TABLE instances ADD COLUMN revoked_at INTEGER",
    # One enrolled secret per instance. NULL values do NOT collide under a UNIQUE
    # index in SQLite, so every not-yet-enrolled row (secret_hash IS NULL) coexists.
    "CREATE UNIQUE INDEX instances_secret_hash ON instances(secret_hash)",
    # Migrate EVERY pre-existing instance (including MAIN) to 'revoked': before
    # enrollment there were no secrets, so none of these rows is enrolled. After the
    # upgrade MAIN therefore requires explicit re-approval — a documented consequence
    # (a later task raises the operator alert).
    "UPDATE instances SET status='revoked' WHERE secret_hash IS NULL",
]

# --- Version 3: enrollment without approval (§6) -----------------------------
# The WINDOW is the permission: an enroll_request that carries the right code into an
# open window creates the ACTIVE instance immediately, under the id the human typed in
# the extension settings. Drops ``enroll_requests`` (nothing uses it) and
# ``instances.title`` (the id IS the name).
#
# ``ALTER TABLE ... DROP COLUMN`` needs SQLite >= 3.35 (3.46.1 in python:3.11-slim) and
# refuses an indexed or view/trigger-referenced column — ``title`` is plain.
_V3_STATEMENTS: list[str] = [
    "DROP TABLE enroll_requests",
    "ALTER TABLE instances DROP COLUMN title",
]

# --- Version 4: the capability report (§11/§12) ------------------------------
# Two more facts ride the hello -> instances -> list_instances path:
#
# * ``allow_debugger`` — a per-copy options checkbox, DEFAULT 0 (dropped again in v6).
# * ``ext_version`` — which extension bundle is running
#   (``chrome.runtime.getManifest().version``). The service and the extension update by
#   DIFFERENT paths, so "new service + old extension" is a real state. NULLable: an
#   instance that has not said hello since the upgrade has not told us.
#
# Each ALTER TABLE is its own statement (the runner executes them in order inside one
# BEGIN IMMEDIATE), matching the v2 style.
_V4_STATEMENTS: list[str] = [
    "ALTER TABLE instances ADD COLUMN allow_debugger INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE instances ADD COLUMN ext_version TEXT",
]

# --- Version 5: HOW the audited code was executed (§12) ----------------------
# ``js_audit.code`` records WHAT ran; ``await_promise`` records the mode it ran IN, and
# without it the stored text is ambiguous. The same source means two different things on
# the two paths: through indirect eval it runs in the page's global scope and a top-level
# `return` is a SyntaxError, while as an async-function body it has its own scope and
# `return` is how it answers. §12 justifies keeping the code in full because "усечённый код
# нереконструируем" — a row that cannot say which of the two produced its effect is
# unreconstructable for the same reason, one field over.
#
# DEFAULT 0 is the honest backfill, not a convenience: every row written before this column
# existed came from the eval path, because that was the only path.
_V5_STATEMENTS: list[str] = [
    "ALTER TABLE js_audit ADD COLUMN await_promise INTEGER NOT NULL DEFAULT 0",
]

# --- Version 6: the single JS & Debugger checkbox (§12) ----------------------
# ``allow_execute_js`` gates both execute_js and the chrome.debugger path, so the
# ``allow_debugger`` column is unused and dropped. The extension-side key keeps the name
# ``allowExecuteJs`` (renaming it would reset every installed copy's checkbox to OFF).
#
# ``allow_debugger`` is a plain, unindexed column, so a single ``DROP COLUMN`` works
# (SQLite >= 3.35).
_V6_STATEMENTS: list[str] = [
    "ALTER TABLE instances DROP COLUMN allow_debugger",
]

# --- Version 7: open_tab's lease remembered per TAB --------------------------
# ``open_tab {lease_ttl_s}`` writes an ``exemptions`` row keyed by URL; this table also
# remembers WHICH tab got that lease, so ``navigate_tab`` can carry a live one to the new
# url and a reaped leased tab reads ``tab_reaped``, across service restarts. ``leased_at`` is when open_tab took
# the lease (a curator close before it belongs to an older tab with a reused id),
# ``until`` the lease deadline. Pruned by retention on the ``actions`` horizon.
_V7_STATEMENTS: list[str] = [
    """
    CREATE TABLE tab_leases (
        instance_id TEXT NOT NULL,
        tab_id INTEGER NOT NULL,
        leased_at INTEGER NOT NULL,
        until INTEGER NOT NULL,
        PRIMARY KEY (instance_id, tab_id)
    )
    """,
]

# --- Version 8: page notes left with Tack (§16 item 26) ----------------------
# One row per note: the Tack bar the extension injects into a page sends each note as it
# is saved (``md`` that note, ``count`` 1), and the same instance may delete it. Claude
# reads open rows through the MCP ``list_page_notes`` and closes them with
# ``mark_page_notes_done``, which sets ``done_at``; NULL means not applied yet.
_V8_STATEMENTS: list[str] = [
    """
    CREATE TABLE page_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        instance_id TEXT NOT NULL,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        md TEXT NOT NULL,
        count INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        done_at INTEGER
    )
    """,
]

# --- Version 9: the service is the MCP over the tabs, plus page notes -------
# The curator pass, the rules engine, the archive with restore/undo, the stop switch,
# exemptions and quarantine, open_tab's leases and the startpage's quick links are gone,
# and so are their tables. ``settings`` keeps only the enrollment window's two rows; the
# pass lease, the stop flag, the plan latch, the clock-step note and the quick-links
# idempotency markers are deleted with the features that wrote them. A DROP TABLE takes
# the table's indexes with it.
_V9_STATEMENTS: list[str] = [
    "DROP TABLE rules",
    "DROP TABLE actions",
    "DROP TABLE passes",
    "DROP TABLE quarantine",
    "DROP TABLE exemptions",
    "DROP TABLE quick_links",
    "DROP TABLE tab_leases",
    "DELETE FROM settings WHERE key NOT IN ('enroll_window_until', 'enroll_window_code')",
]

# Ordered list of steps. Append new steps with the next target_version and bump
# MAX_VERSION; never edit a shipped step (a migrated DB has already run it).
STEPS: list[tuple[int, list[str]]] = [
    (1, _V1_STATEMENTS),
    (2, _V2_STATEMENTS),
    (3, _V3_STATEMENTS),
    (4, _V4_STATEMENTS),
    (5, _V5_STATEMENTS),
    (6, _V6_STATEMENTS),
    (7, _V7_STATEMENTS),
    (8, _V8_STATEMENTS),
    (9, _V9_STATEMENTS),
]

MAX_VERSION: int = max(target for target, _ in STEPS)
