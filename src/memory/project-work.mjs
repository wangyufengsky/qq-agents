export function initializeProjectWork(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_work_runs (
      agent_id TEXT NOT NULL,
      id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      origin_key TEXT NOT NULL,
      request_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','running','done','failed','stopped','interrupted')),
      occupied INTEGER NOT NULL CHECK(occupied IN (0,1)),
      value TEXT NOT NULL,
      PRIMARY KEY(agent_id,id),
      UNIQUE(agent_id,origin_key,request_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS project_work_role_writer
      ON project_work_runs(agent_id) WHERE occupied=1;
    CREATE UNIQUE INDEX IF NOT EXISTS project_work_project_writer
      ON project_work_runs(project_id) WHERE occupied=1;
    CREATE INDEX IF NOT EXISTS project_work_project
      ON project_work_runs(agent_id,project_id);
  `);
}

export class ProjectWorkStore {
  constructor(memory) {
    this.memory = memory;
    this.db = memory.db;
  }

  get(agentId, id) {
    const row = this.db
      .prepare(
        "SELECT value,occupied FROM project_work_runs WHERE agent_id=? AND id=?",
      )
      .get(agentId, id);
    return row && this.read(row);
  }

  latest(agentId, projectId) {
    const row = this.db
      .prepare(
        "SELECT value,occupied FROM project_work_runs WHERE agent_id=? AND project_id=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(agentId, projectId);
    return row && this.read(row);
  }

  read({ value, occupied }) {
    return { ...JSON.parse(value), occupied: !!occupied };
  }

  workspaceRuns(run) {
    return this.db
      .prepare(
        `SELECT value,occupied FROM project_work_runs
        WHERE agent_id=? AND project_id=? AND id<>?
        ORDER BY rowid DESC`,
      )
      .all(run.agentId, run.projectId, run.workId)
      .map((row) => this.read(row));
  }

  projectRuns(agentId, projectId) {
    return this.db
      .prepare(
        `SELECT value,occupied FROM project_work_runs
      WHERE agent_id=? AND project_id=? ORDER BY rowid DESC`,
      )
      .all(agentId, projectId)
      .map((row) => this.read(row));
  }

  *artifactRuns(agentId, projectId) {
    const rows = this.db
      .prepare(
        `SELECT value,occupied FROM project_work_runs
      WHERE agent_id=? AND project_id=?
        AND json_extract(value,'$.deliveryState')='registered'
        AND json_array_length(value,'$.artifacts')>0
      ORDER BY rowid DESC`,
      )
      .iterate(agentId, projectId);
    for (const row of rows) yield this.read(row);
  }

  occupied(agentId, projectId, except) {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM project_work_runs
      WHERE occupied=1 AND (agent_id=? OR project_id=?) AND id<>?`,
        )
        .get(agentId, projectId, except ?? ""),
    );
  }

  admit(run) {
    return this.memory.transaction(() => {
      const previous = this.db
        .prepare(
          "SELECT value FROM project_work_runs WHERE agent_id=? AND project_id=? AND request_id=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(run.agentId, run.projectId, run.requestId);
      if (previous) {
        const prior = JSON.parse(previous.value);
        if (prior.requestHash !== run.requestHash)
          throw Error("PROJECT_WORK_REQUEST_CONFLICT");
        return { run: prior, repeat: true };
      }
      if (
        this.db
          .prepare(
            "SELECT 1 FROM project_work_runs WHERE occupied=1 AND (agent_id=? OR project_id=?)",
          )
          .get(run.agentId, run.projectId)
      ) {
        throw Error("PROJECT_WORK_BUSY");
      }
      // Keep the legacy column populated for existing databases and exports.
      this.db
        .prepare("INSERT INTO project_work_runs VALUES(?,?,?,?,?,?,1,?)")
        .run(
          run.agentId,
          run.workId,
          run.projectId,
          run.projectId,
          run.requestId,
          run.state,
          JSON.stringify(run),
        );
      return { run, repeat: false };
    });
  }

  update(run, { from, occupied }) {
    return (
      this.db
        .prepare(
          `UPDATE project_work_runs SET state=?,occupied=?,value=?
      WHERE agent_id=? AND id=? AND state=? AND json_extract(value,'$.attempt')=?`,
        )
        .run(
          run.state,
          Number(occupied),
          JSON.stringify(run),
          run.agentId,
          run.workId,
          from,
          run.attempt,
        ).changes === 1
    );
  }

  pending() {
    return this.db
      .prepare(
        "SELECT value,occupied FROM project_work_runs WHERE occupied=1 OR json_extract(value,'$.deliveryState')='pending' OR json_extract(value,'$.nativeSession') IS NOT NULL",
      )
      .all()
      .map((row) => this.read(row));
  }
}
