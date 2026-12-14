/**
 * Storage — SQLite database initialization and migration
 *
 * Replaces the engram Go binary with direct bun:sqlite access.
 * Data dir: ~/.ecomono/memory.db  (override with ECOMONO_DATA_DIR).
 */

import { Database } from "bun:sqlite"
import { existsSync, copyFileSync, mkdirSync, renameSync, statSync } from "fs"
import { join } from "path"
import { homedir } from "os"

const DATA_DIR = process.env.ECOMONO_DATA_DIR || join(homedir(), ".ecomono")
const DB_PATH = join(DATA_DIR, "memory.db")
// The Go engram stores its DB at ~/.engram/engram.db. Overridable for tests.
const ENGRAM_DB = process.env.ECOMONO_LEGACY_DB || join(homedir(), ".engram", "engram.db")

let db: Database | null = null
// Generation fence (engram #1646): identity of the file the cached handle opened.
// null = unknown (never ""): the fence does not fire, and each call tries to learn it.
let dbIdent: string | null = null
const SIDES = [DB_PATH + "-wal", DB_PATH + "-shm"]
// Latest identity seen at each sidecar path while the main file was unchanged —
// i.e. the sidecars THIS process's handle uses. "" = none seen.
let sideIdent: string[] = ["", ""]
// "" = file gone (ENOENT only); null = stat failed otherwise (EACCES, EIO...).
const fileIdent = (p: string): string | null => {
  try { const s = statSync(p); return `${s.dev}:${s.ino}` } catch (e: any) { return e?.code === "ENOENT" ? "" : null }
}
let identWarned = false
let renameWarned = false
const identOf = (): string | null => {
  const id = fileIdent(DB_PATH)
  if (id === null && !identWarned) { identWarned = true; console.error(`[ecomono-memory] stat ${DB_PATH} failed; keeping the open handle`) }
  return id
}
const recordSides = () => { sideIdent = SIDES.map((p, i) => fileIdent(p) ?? sideIdent[i]) }

export function getDb(): Database {
  if (db) {
    // One statSync per call. If the path now points at another inode (restore,
    // `mv` of a rebuilt file) or is gone, writes would land in the unlinked old
    // inode — drop the handle and reopen.
    // ecomono: checks only on getDb(); an in-flight statement keeps the old handle.
    // Upgrade path: also compare on a timer / SQLITE_READONLY_DBMOVED.
    const ident = identOf()
    if (dbIdent === null && ident) dbIdent = ident
    if (ident === null || dbIdent === null || ident === dbIdent) {
      if (ident !== null && ident === dbIdent) recordSides()
      return db
    }
    // The old handle cannot checkpoint into a replaced file, and memory.db-wal /
    // -shm are bound by PATH: reopening would replay the old WAL frames onto the
    // new file. Move them aside (never delete: a restore that shipped its own
    // uncheckpointed WAL stays recoverable by hand) — but only a sidecar whose
    // identity is still the one this handle used. A different one means another
    // process already handled the swap and owns those as LIVE sidecars: leave
    // them, and the reopen shares them. Renamed before close (POSIX allows it),
    // so a failed rename keeps the old handle and the next call retries.
    // ecomono: assumes restores are checkpointed (shipped without sidecars).
    // Ceiling: a microsecond TOCTOU window between the re-stat and the rename,
    // and a process that never saw a sidecar cannot tell stale from live, so it
    // never renames. Also uncovered: a peer that starts AFTER the swap finds the
    // stale sidecars at the path, cannot tell them from live ones, replays them
    // and then owns those inodes; a fenced process that recorded them earlier
    // would rename the peer's live sidecars. Safe for one process, or several
    // that all observed the swap; operators stop servers (or checkpoint and
    // remove sidecars) before restoring. Upgrade path: an exclusive lock file
    // around swap handling — serializes observers, still cannot age a stale file.
    const stale: string[] = []
    const ts = Date.now()
    try {
      SIDES.forEach((side, i) => {
        if (sideIdent[i] && fileIdent(side) === sideIdent[i]) { renameSync(side, `${side}.stale-${ts}`); stale.push(`${side}.stale-${ts}`) }
      })
    } catch (e: any) {
      if (!renameWarned) { renameWarned = true; console.error(`[ecomono-memory] moving stale sidecars of ${DB_PATH} aside failed (${e?.code ?? e}); keeping the open handle`) }
      return db
    }
    renameWarned = false
    try { db.close() } catch {} finally { db = null }
    console.error(`[ecomono-memory] ${DB_PATH} ${ident === "" ? "vanished; recreating an empty store" : "was replaced on disk; reopening"}` + (stale.length ? `, moved stale sidecars aside: ${stale.join(", ")}` : ""))
  }
  mkdirSync(DATA_DIR, { recursive: true })
  const d = new Database(DB_PATH)
  // Identity of the file THIS handle opened — captured before initSchema so a
  // swap during init cannot pin the wrong inode.
  dbIdent = identOf() || null
  sideIdent = ["", ""]
  // busy_timeout FIRST, before anything that takes a lock (engram #613).
  // `PRAGMA journal_mode=WAL` needs a brief exclusive lock on the db file, and
  // with no busy_timeout in force yet a contended cold start — two MCP server
  // processes for two parallel sessions opening the same store at once — fails
  // instantly with SQLITE_BUSY instead of waiting. Measured: WAL-then-timeout
  // throws "database is locked" at 0ms against a held lock, timeout-then-WAL
  // waits and succeeds. Every later statement (initSchema, the FTS migration's
  // BEGIN IMMEDIATE) was already covered; the switch itself was not.
  d.run("PRAGMA busy_timeout = 5000")
  d.run("PRAGMA journal_mode=WAL")
  // Cap the WAL file left on disk after a checkpoint (64 MiB); without it the file
  // never shrinks back from its peak size. Per-connection, and this is the only open.
  d.run("PRAGMA journal_size_limit = 67108864")
  d.run("PRAGMA foreign_keys=ON")
  initSchema(d)
  migrateFromEngram(d)
  // Cache only a fully initialized handle. Assigning before initSchema would
  // let a throw halfway through (disk fills mid CREATE TABLE) leave a
  // half-built db that every later caller gets back from the `if (db)` above,
  // turning the root cause into confusing "no such table" errors.
  db = d
  if (dbIdent !== null && identOf() === dbIdent) recordSides()
  return db
}

function initSchema(d: Database) {
  d.run(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)
  d.run(`
    CREATE TABLE IF NOT EXISTS observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL REFERENCES projects(id),
      title TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'manual',
      scope TEXT NOT NULL DEFAULT 'project',
      content TEXT NOT NULL,
      topic_key TEXT,
      state TEXT NOT NULL DEFAULT 'active',
      pinned INTEGER NOT NULL DEFAULT 0,
      review_after TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)
  d.run("CREATE INDEX IF NOT EXISTS idx_obs_project ON observations(project_id)")
  d.run("CREATE INDEX IF NOT EXISTS idx_obs_topic ON observations(project_id, topic_key)")
  d.run("CREATE INDEX IF NOT EXISTS idx_obs_created ON observations(project_id, created_at DESC)")
  d.run(`
    CREATE VIRTUAL TABLE IF NOT EXISTS observations_fts
    USING fts5(title, content, topic_key, content=observations, content_rowid=id)
  `)
  migrateFtsTopicKey(d)
  d.run(`
    CREATE TRIGGER IF NOT EXISTS obs_ai AFTER INSERT ON observations BEGIN
      INSERT INTO observations_fts(rowid, title, content, topic_key) VALUES (new.id, new.title, new.content, new.topic_key);
    END
  `)
  d.run(`
    CREATE TRIGGER IF NOT EXISTS obs_ad AFTER DELETE ON observations BEGIN
      INSERT INTO observations_fts(observations_fts, rowid, title, content, topic_key)
      VALUES('delete', old.id, old.title, old.content, old.topic_key);
    END
  `)
  d.run(`
    CREATE TRIGGER IF NOT EXISTS obs_au AFTER UPDATE ON observations BEGIN
      INSERT INTO observations_fts(observations_fts, rowid, title, content, topic_key)
      VALUES('delete', old.id, old.title, old.content, old.topic_key);
      INSERT INTO observations_fts(rowid, title, content, topic_key)
      VALUES (new.id, new.title, new.content, new.topic_key);
    END
  `)
  d.run(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      ended_at TEXT,
      summary TEXT
    )
  `)
  d.run("CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, started_at DESC)")
  d.run(`
    CREATE TABLE IF NOT EXISTS prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)
  d.run("CREATE INDEX IF NOT EXISTS idx_prompts_session ON prompts(session_id, created_at DESC)")

  // Conflict-resolution support (parity with engram's judgment flow).
  addColumn(d, "observations", "normalized_hash", "TEXT")
  addColumn(d, "observations", "superseded_by", "INTEGER")
  d.run("CREATE INDEX IF NOT EXISTS idx_obs_hash ON observations(project_id, normalized_hash)")
  d.run(`
    CREATE TABLE IF NOT EXISTS memory_relations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_id INTEGER NOT NULL,
      to_id INTEGER NOT NULL,
      relation TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(from_id, to_id, relation)
    )
  `)
  d.run(`
    CREATE TABLE IF NOT EXISTS judgments (
      id TEXT PRIMARY KEY,
      new_id INTEGER NOT NULL,
      candidate_id INTEGER NOT NULL,
      project_id TEXT NOT NULL,
      suggested_relation TEXT,
      confidence REAL,
      resolved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)
  // Done-markers for one-time work that must not repeat per handle (engram_migrated).
  d.run("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  sweepOrphanedLinks(d)
}

// One-time-effective sweep of judgments/memory_relations rows whose observation
// was hard-deleted before Obs.del() started cleaning them up (engram #1472).
// Idempotent: after the first run it matches nothing.
// ecomono: no real FOREIGN KEYs — adding them means a table rebuild plus a
// per-connection PRAGMA. Upgrade path: rebuild both tables with ON DELETE CASCADE.
function sweepOrphanedLinks(d: Database) {
  d.run("DELETE FROM judgments WHERE new_id NOT IN (SELECT id FROM observations) OR candidate_id NOT IN (SELECT id FROM observations)")
  d.run("DELETE FROM memory_relations WHERE from_id NOT IN (SELECT id FROM observations) OR to_id NOT IN (SELECT id FROM observations)")
}

// Add a column only if it isn't already present (idempotent migration for DBs
// created before conflict-resolution support existed).
function addColumn(d: Database, table: string, col: string, type: string) {
  const cols = (d.query(`PRAGMA table_info(${table})`).all() as any[]).map((r) => r.name)
  if (!cols.includes(col)) d.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`)
}

// Widen observations_fts from (title, content) to (title, content, topic_key)
// so search() and conflicts.ts can weight topic_key in bm25 (engram #526).
// FTS5 virtual tables can't ALTER-add a column, so this drops and recreates
// it — same idempotency pattern as addColumn(): detect the old shape via
// PRAGMA table_info (topic_key absent from the column list) before touching
// anything. A fresh DB's CREATE VIRTUAL TABLE above already made the 3-column
// shape, so table_info reports topic_key present and this is a no-op. The
// triggers are dropped and recreated by name (not IF NOT EXISTS) because
// they're on the observations table, not the fts table, so they'd otherwise
// survive stale — still inserting only (title, content) — even after the
// table itself is widened.
//
// The whole sequence runs inside one explicit transaction: a crash between
// DROP TABLE and the rebuild would otherwise leave the fts table gone, and
// the next startup's `CREATE VIRTUAL TABLE IF NOT EXISTS` (in initSchema)
// would silently recreate an EMPTY 3-column table that this guard then
// treats as already migrated forever. Wrapping in BEGIN/COMMIT with a
// ROLLBACK on failure means a crash mid-migration always leaves the
// pre-migration 2-column shape intact, so this function retries cleanly on
// the next start.
function migrateFtsTopicKey(d: Database) {
  const cols = (d.query("PRAGMA table_info(observations_fts)").all() as any[]).map((r) => r.name)
  if (cols.includes("topic_key")) return
  d.run("BEGIN IMMEDIATE")
  // Re-check post-lock: another host may have passed the pre-lock check above
  // and already committed the migration while we were waiting on BEGIN
  // IMMEDIATE. Without this, we'd re-drop and rebuild an already-migrated
  // table — wasteful, not lossy, but still unnecessary work under the lock.
  const colsLocked = (d.query("PRAGMA table_info(observations_fts)").all() as any[]).map((r) => r.name)
  if (colsLocked.includes("topic_key")) { d.run("ROLLBACK"); return }
  try {
    d.run("DROP TRIGGER IF EXISTS obs_ai")
    d.run("DROP TRIGGER IF EXISTS obs_ad")
    d.run("DROP TRIGGER IF EXISTS obs_au")
    d.run("DROP TABLE IF EXISTS observations_fts")
    d.run(`
      CREATE VIRTUAL TABLE observations_fts
      USING fts5(title, content, topic_key, content=observations, content_rowid=id)
    `)
    // Reindex every existing row into the widened table (external-content
    // FTS5 rebuild command — see https://sqlite.org/fts5.html#the_rebuild_command).
    d.run("INSERT INTO observations_fts(observations_fts) VALUES('rebuild')")
    d.run("COMMIT")
  } catch (e) {
    // SQLite may have already auto-rolled-back the transaction (SQLITE_FULL,
    // IOERR, NOMEM, BUSY, INTERRUPT); calling ROLLBACK on a dead transaction
    // throws "cannot rollback - no transaction is active", which would
    // replace the original error below. Swallow that so `throw e` always
    // surfaces the real cause.
    try { d.run("ROLLBACK") } catch {}
    throw e
  }
}

// One-time import from a legacy Go-engram DB. Engram denormalizes (a `project`
// TEXT column, no projects table; prompts live in `user_prompts`), so this maps
// its schema onto ours rather than copying columns blindly. Idempotent via
// INSERT OR IGNORE on primary keys; best-effort — a failure never blocks init,
// because a broken migration must not cost us the whole memory store.
// Once per store, not once per handle: the `engram_migrated` meta row stops the
// re-run. Without it every fresh handle — each opencode v2 location activation,
// each reopen after closeDb() — re-inserted engram-origin rows the user had
// deleted since. Written only when every step succeeded, so a partial run still
// retries on the next open, as before.
// ecomono: dead code with an expiry condition, not a ceiling to raise. Engram
// is a retired external product this port replaced, so the schema branch this
// once implied — "a future engram version needs a matching branch" — will never
// be needed. Delete this function, ENGRAM_DB, and test_migration.ts once every
// machine has run it. A machine has, if its memory.db holds the `engram_migrated`
// meta row (stores migrated before the marker: `~/.engram/engram.db.pre-ecomono.bak`
// exists beside the legacy db), or if `~/.engram/` was never there at all.
// Until then it stays: on an unmigrated machine, deleting it silently strands
// that machine's whole memory history. Cost of keeping it is one existsSync,
// plus one indexed lookup where the legacy db exists.
function migrateFromEngram(d: Database) {
  if (!existsSync(ENGRAM_DB)) return
  if (d.query("SELECT 1 FROM meta WHERE key = 'engram_migrated'").get()) return
  // Only engram DBs have this shape; bail quietly on anything else.
  try {
    d.run("ATTACH DATABASE ? AS old", [ENGRAM_DB])
    const hasEngramSchema = (d.query(
      "SELECT COUNT(*) c FROM old.sqlite_master WHERE type='table' AND name IN ('observations','sessions','user_prompts')"
    ).get() as any).c === 3
    if (!hasEngramSchema) { d.run("DETACH DATABASE old"); return }

    const backup = ENGRAM_DB + ".pre-ecomono.bak"
    if (!existsSync(backup)) copyFileSync(ENGRAM_DB, backup)

    let complete = true
    const step = (label: string, sql: string) => {
      try { d.run(sql) } catch (e) { complete = false; console.error(`engram migration: skipped ${label} (${(e as Error).message})`) }
    }
    // projects: derived from the denormalized `project` column everywhere.
    step("projects/obs", "INSERT OR IGNORE INTO projects (id, name) SELECT DISTINCT project, project FROM old.observations WHERE project IS NOT NULL")
    step("projects/sess", "INSERT OR IGNORE INTO projects (id, name) SELECT DISTINCT project, project FROM old.sessions WHERE project IS NOT NULL")
    // sessions: project -> project_id.
    step("sessions", "INSERT OR IGNORE INTO sessions (id, project_id, started_at, ended_at, summary) SELECT id, project, started_at, ended_at, summary FROM old.sessions WHERE project IS NOT NULL")
    // observations: non-deleted only; project -> project_id, defaults filled.
    step("observations", `INSERT OR IGNORE INTO observations (id, project_id, title, type, scope, content, topic_key, pinned, review_after, created_at, updated_at)
      SELECT id, project, title, COALESCE(type,'manual'), COALESCE(scope,'project'), content, topic_key, COALESCE(pinned,0), review_after, created_at, updated_at
      FROM old.observations WHERE deleted_at IS NULL AND project IS NOT NULL AND content IS NOT NULL`)
    // prompts: from user_prompts, only those whose session survived.
    step("prompts", "INSERT OR IGNORE INTO prompts (id, session_id, content, created_at) SELECT id, session_id, content, created_at FROM old.user_prompts WHERE session_id IN (SELECT id FROM sessions)")

    d.run("DETACH DATABASE old")
    if (complete) d.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('engram_migrated', datetime('now'))")
  } catch (e) {
    console.error(`engram migration: aborted (${(e as Error).message})`)
    try { d.run("DETACH DATABASE old") } catch {}
  }
}

export function dbPath(): string { return DB_PATH }

export function closeDb() {
  if (db) { db.close(); db = null }
}
