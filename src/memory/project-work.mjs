export const PROJECT_WORK_TABLES = [
  "project_work_runs",
  "project_work_deliveries",
];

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
    CREATE INDEX IF NOT EXISTS project_work_origin
      ON project_work_runs(agent_id,project_id,origin_key);
    CREATE TABLE IF NOT EXISTS project_work_deliveries (
      agent_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY(agent_id,run_id,file_id),
      FOREIGN KEY(agent_id,run_id) REFERENCES project_work_runs(agent_id,id)
    );
    CREATE INDEX IF NOT EXISTS project_work_file
      ON project_work_deliveries(agent_id,file_id);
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

  latest(agentId, projectId, originKey) {
    const row = this.db
      .prepare(
        "SELECT value,occupied FROM project_work_runs WHERE agent_id=? AND project_id=? AND origin_key=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(agentId, projectId, originKey);
    return row && this.read(row);
  }

  read({ value, occupied }) {
    return { ...JSON.parse(value), occupied: !!occupied };
  }

  workspaceRuns(run) {
    return this.db
      .prepare(
        `SELECT value,occupied FROM project_work_runs
        WHERE agent_id=? AND project_id=? AND origin_key=? AND id<>?
        AND json_extract(value,'$.workspaceId')=?
        AND json_extract(value,'$.workspaceGeneration')=?
        ORDER BY rowid DESC`,
      )
      .all(
        run.agentId,
        run.projectId,
        run.originKey,
        run.workId,
        run.workspaceId,
        run.workspaceGeneration,
      )
      .map((row) => this.read(row));
  }

  projectRuns(agentId, projectId, limit = 12) {
    return this.db
      .prepare(
        `SELECT value,occupied FROM project_work_runs
      WHERE agent_id=? AND project_id=? ORDER BY rowid DESC LIMIT ?`,
      )
      .all(agentId, projectId, limit)
      .map((row) => this.read(row));
  }

  *artifactRuns(agentId, projectId, originKey) {
    const rows = this.db
      .prepare(
        `SELECT value,occupied FROM project_work_runs
      WHERE agent_id=? AND project_id=? AND origin_key=?
        AND json_extract(value,'$.deliveryState')='registered'
        AND json_array_length(value,'$.artifacts')>0
      ORDER BY rowid DESC`,
      )
      .iterate(agentId, projectId, originKey);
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

  autonomousRuns(agentId, projectId, since) {
    return this.db
      .prepare(
        `SELECT value,occupied FROM project_work_runs
      WHERE agent_id=? AND project_id=?
        AND json_extract(value,'$.origin.channel')='subject'
        AND COALESCE(json_extract(value,'$.finishedAt'),json_extract(value,'$.createdAt'))>?`,
      )
      .all(agentId, projectId, since)
      .map((row) => this.read(row));
  }

  admit(run, approve) {
    return this.memory.transaction(() => {
      const previous = this.db
        .prepare(
          "SELECT value FROM project_work_runs WHERE agent_id=? AND origin_key=? AND request_id=?",
        )
        .get(run.agentId, run.originKey, run.requestId);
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
      approve?.(run);
      this.db
        .prepare("INSERT INTO project_work_runs VALUES(?,?,?,?,?,?,1,?)")
        .run(
          run.agentId,
          run.workId,
          run.projectId,
          run.originKey,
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

  deliveries(agentId, fileId) {
    return this.db
      .prepare(
        "SELECT value FROM project_work_deliveries WHERE agent_id=? AND file_id=?",
      )
      .all(agentId, fileId)
      .map(({ value }) => JSON.parse(value));
  }

  addDelivery(delivery) {
    this.db
      .prepare("INSERT INTO project_work_deliveries VALUES(?,?,?,?)")
      .run(
        delivery.agentId,
        delivery.runId,
        delivery.fileId,
        JSON.stringify(delivery),
      );
  }
}
