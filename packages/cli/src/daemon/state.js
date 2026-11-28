import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  name TEXT PRIMARY KEY,
  spec_json TEXT NOT NULL,
  spec_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  stopped_at TEXT
);

CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  image_digests_json TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  error TEXT
);

CREATE INDEX IF NOT EXISTS deployments_project_created
  ON deployments(project, created_at DESC);

CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  hash TEXT NOT NULL,
  scopes TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  actor TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT
);

CREATE INDEX IF NOT EXISTS audit_created
  ON audit(created_at DESC);
`;

const SCHEMA_VERSION = 2;

function hashSpec(spec) {
  return createHash("sha256").update(JSON.stringify(spec)).digest("hex");
}

function hasColumn(db, table, column) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((entry) => entry.name === column);
}

function migrate(db) {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  const current = row ? Number(row.value) : 0;

  if (!Number.isInteger(current) || current < 0) {
    throw new Error("state database has an invalid schema version");
  }
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `state database schema ${current} is newer than this release (${SCHEMA_VERSION})`,
    );
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    if (current < 2) {
      if (!hasColumn(db, "deployments", "image_digests_json")) {
        db.exec("ALTER TABLE deployments ADD COLUMN image_digests_json TEXT");
      }
      if (!hasColumn(db, "projects", "stopped_at")) {
        db.exec("ALTER TABLE projects ADD COLUMN stopped_at TEXT");
      }
    }

    db.prepare(
      `INSERT INTO meta (key, value) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(String(SCHEMA_VERSION));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export class StateStore {
  constructor(path) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);

    try {
      migrate(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  applyProject(project, spec) {
    const now = new Date().toISOString();
    const specJson = JSON.stringify(spec);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO projects (name, spec_json, spec_hash, updated_at, stopped_at)
           VALUES (?, ?, ?, ?, NULL)
           ON CONFLICT(name) DO UPDATE SET
             spec_json = excluded.spec_json,
             spec_hash = excluded.spec_hash,
             updated_at = excluded.updated_at`,
        )
        .run(project, specJson, hashSpec(spec), now);

      const deployment = this.createDeployment(project, spec);
      this.db.exec("COMMIT");
      return deployment;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createDeployment(project, spec) {
    const now = new Date().toISOString();
    const id = randomUUID();
    const specJson = JSON.stringify(spec);

    this.db
      .prepare(
        `INSERT INTO deployments (id, project, spec_json, status, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, project, specJson, "pending", now);

    return { id, project, status: "pending", created_at: now };
  }

  getProject(project) {
    const row = this.db
      .prepare(
        "SELECT name, spec_json, spec_hash, updated_at, stopped_at FROM projects WHERE name = ?",
      )
      .get(project);
    if (!row) return null;
    return {
      project: row.name,
      spec: JSON.parse(row.spec_json),
      spec_hash: row.spec_hash,
      updated_at: row.updated_at,
      stopped_at: row.stopped_at,
    };
  }

  listProjects() {
    return this.db
      .prepare(
        "SELECT name, spec_json, spec_hash, updated_at, stopped_at FROM projects ORDER BY name",
      )
      .all()
      .map((row) => ({
        project: row.name,
        spec: JSON.parse(row.spec_json),
        spec_hash: row.spec_hash,
        updated_at: row.updated_at,
        stopped_at: row.stopped_at,
      }));
  }

  markProjectStopped(project) {
    this.db
      .prepare("UPDATE projects SET stopped_at = ? WHERE name = ?")
      .run(new Date().toISOString(), project);
  }

  markProjectStarted(project) {
    this.db.prepare("UPDATE projects SET stopped_at = NULL WHERE name = ?").run(project);
  }

  getDeployment(id) {
    const row = this.db
      .prepare(
        `SELECT id, project, spec_json, image_digests_json, status, created_at, finished_at, error
         FROM deployments WHERE id = ?`,
      )
      .get(id);
    if (!row) return null;
    return {
      id: row.id,
      project: row.project,
      spec: JSON.parse(row.spec_json),
      image_digests: row.image_digests_json ? JSON.parse(row.image_digests_json) : null,
      status: row.status,
      created_at: row.created_at,
      finished_at: row.finished_at,
      error: row.error,
    };
  }

  latestSucceededDeployment(project) {
    const row = this.db
      .prepare(
        `SELECT id, project, spec_json, image_digests_json, status, created_at, finished_at, error
         FROM deployments
         WHERE project = ? AND status = 'succeeded'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(project);
    if (!row) return null;
    return {
      id: row.id,
      project: row.project,
      spec: JSON.parse(row.spec_json),
      image_digests: row.image_digests_json ? JSON.parse(row.image_digests_json) : null,
      status: row.status,
      created_at: row.created_at,
      finished_at: row.finished_at,
      error: row.error,
    };
  }

  listDeployments(project) {
    return this.db
      .prepare(
        `SELECT id, project, image_digests_json, status, created_at, finished_at, error
         FROM deployments WHERE project = ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(project)
      .map((row) => ({
        id: row.id,
        project: row.project,
        image_digests: row.image_digests_json ? JSON.parse(row.image_digests_json) : null,
        status: row.status,
        created_at: row.created_at,
        finished_at: row.finished_at,
        error: row.error,
      }));
  }

  updateDeployment(id, status, error = null) {
    const finishedAt = status === "succeeded" || status === "failed"
      ? new Date().toISOString()
      : null;
    this.db
      .prepare("UPDATE deployments SET status = ?, error = ?, finished_at = ? WHERE id = ?")
      .run(status, error, finishedAt, id);
  }

  setDeploymentDigests(id, digests) {
    this.db
      .prepare("UPDATE deployments SET image_digests_json = ? WHERE id = ?")
      .run(JSON.stringify(digests), id);
  }

  pruneDeployments(project, { keep = 10, maxAgeDays = 30, now = Date.now() } = {}) {
    const rows = this.db
      .prepare(
        `SELECT id, created_at FROM deployments
         WHERE project = ? ORDER BY created_at DESC, rowid DESC`,
      )
      .all(project);

    if (rows.length <= keep) return 0;

    const cutoff = new Date(now - maxAgeDays * 86_400_000).toISOString();
    const stale = rows.slice(Math.max(0, keep)).filter((row) => row.created_at < cutoff);
    if (stale.length === 0) return 0;

    const remove = this.db.prepare(
      `DELETE FROM deployments
       WHERE id = ? AND status IN ('succeeded', 'failed')`,
    );

    let removed = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of stale) removed += remove.run(row.id).changes;
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return removed;
  }

  markInterruptedDeployments() {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE deployments
         SET status = 'failed', error = ?, finished_at = ?
         WHERE status IN ('pending', 'running')`,
      )
      .run("daemon restarted before the deployment finished", now);
  }

  createToken(record) {
    this.db
      .prepare(
        `INSERT INTO tokens (id, name, hash, scopes, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.name,
        record.hash,
        JSON.stringify(record.scopes),
        record.createdAt,
        record.expiresAt,
      );
  }

  findToken(id) {
    const row = this.db.prepare("SELECT * FROM tokens WHERE id = ?").get(id);
    return row ?? null;
  }

  touchToken(id) {
    this.db
      .prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
  }

  listTokens() {
    return this.db
      .prepare(
        `SELECT id, name, scopes, created_at, last_used_at, expires_at, revoked_at
         FROM tokens ORDER BY created_at DESC`,
      )
      .all()
      .map((row) => ({
        id: row.id,
        name: row.name,
        scopes: JSON.parse(row.scopes),
        created_at: row.created_at,
        last_used_at: row.last_used_at,
        expires_at: row.expires_at,
        revoked_at: row.revoked_at,
      }));
  }

  revokeToken(id) {
    this.db
      .prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(new Date().toISOString(), id);
  }

  recordAudit({ actor = null, action, target = null, detail = null }) {
    this.db
      .prepare(
        `INSERT INTO audit (created_at, actor, action, target, detail)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(new Date().toISOString(), actor, action, target, detail);
  }

  listAudit(limit = 100) {
    const count = Math.max(1, Math.min(Number(limit) || 100, 1000));
    return this.db
      .prepare(
        `SELECT id, created_at, actor, action, target, detail
         FROM audit ORDER BY id DESC LIMIT ?`,
      )
      .all(count);
  }

  pruneAudit({ keep = 10_000, maxAgeDays = 90, now = Date.now() } = {}) {
    const cutoff = new Date(now - maxAgeDays * 86_400_000).toISOString();
    this.db.prepare("DELETE FROM audit WHERE created_at < ?").run(cutoff);

    const { count } = this.db.prepare("SELECT COUNT(*) AS count FROM audit").get();
    const excess = count - keep;
    if (excess <= 0) return;

    this.db
      .prepare(
        `DELETE FROM audit WHERE id IN (
           SELECT id FROM audit ORDER BY id ASC LIMIT ?
         )`,
      )
      .run(excess);
  }
}
