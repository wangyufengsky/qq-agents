// @ts-check
import { createHash } from "node:crypto";
import { z } from "zod";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
const request = z
  .strictObject({
    expectedRevision: z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER - 1),
    requestId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
    rosterRevision: z.string().max(64).optional(),
    layout: z.unknown().optional(),
    undoRevision: z.number().int().min(0).optional(),
  })
  .refine((v) => (v.layout !== undefined) !== (v.undoRevision !== undefined));
/** @param {any} value @returns {any} */
const canonical = (value) =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, canonical(value[k])]),
        )
      : value;
/** Internal storage only; callers must authorize owner and scope before invoking it. */
export class HomeStore {
  /** @param {any} db */
  constructor(db) {
    this.db = db;
    this.layoutTable = "habitat_scene_layouts";
    this.operationTable = "habitat_scene_operations";
  }
  /** @param {string} key @param {any} fallback */
  read(key, fallback) {
    const row = this.db
      .prepare(
        `SELECT revision,layout FROM ${this.layoutTable} WHERE scene_key=? ORDER BY revision DESC LIMIT 1`,
      )
      .get(key);
    return row
      ? { layoutRevision: row.revision, layout: JSON.parse(row.layout) }
      : { layoutRevision: 0, layout: structuredClone(fallback) };
  }
  /** @param {string} key @param {string} requestId @param {string} scope */
  hasRequestOutside(key, requestId, scope) {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM ${this.operationTable}
       WHERE request_id=? AND scene_key!=? AND scene_key GLOB ? LIMIT 1`,
        )
        .get(requestId, key, scope),
    );
  }
  /** @param {string} key @param {any} input @param {any} fallback @param {(layout:any)=>any} validate @param {number} now
   * @param {{beforeWrite?:()=>void,afterWrite?:(key:string,data:z.infer<typeof request>,result:{layoutRevision:number,layout:any})=>void}} [options] */
  commit(key, input, fallback, validate, now, options) {
    const data = request.parse(input),
      digest = createHash("sha256")
        .update(JSON.stringify(canonical(data)))
        .digest("hex");
    const write = () => {
      options?.beforeWrite?.();
      const prior = this.db
        .prepare(
          `SELECT digest,result FROM ${this.operationTable} WHERE scene_key=? AND request_id=?`,
        )
        .get(key, data.requestId);
      if (prior) {
        if (prior.digest !== digest) throw Error("HOME_REQUEST_CONFLICT");
        return { ...JSON.parse(prior.result), replayed: true };
      }
      const current = this.read(key, fallback);
      if (current.layoutRevision !== data.expectedRevision)
        throw Error("HOME_REVISION_CONFLICT");
      let layout = data.layout;
      if (data.undoRevision !== undefined) {
        if (data.undoRevision >= current.layoutRevision)
          throw Error("HOME_REVISION_NOT_FOUND");
        const old =
          data.undoRevision === 0
            ? { layout: JSON.stringify(fallback) }
            : this.db
                .prepare(
                  `SELECT layout FROM ${this.layoutTable} WHERE scene_key=? AND revision=?`,
                )
                .get(key, data.undoRevision);
        if (!old) throw Error("HOME_REVISION_NOT_FOUND");
        layout = JSON.parse(old.layout);
      }
      layout = validate(layout);
      const revision = current.layoutRevision + 1;
      this.db
        .prepare(
          `INSERT INTO ${this.layoutTable}(scene_key,revision,layout,created_at) VALUES(?,?,?,?)`,
        )
        .run(
          key,
          revision,
          JSON.stringify(layout),
          new Date(now).toISOString(),
        );
      const result = { layoutRevision: revision, layout };
      this.db
        .prepare(
          `INSERT INTO ${this.operationTable}(scene_key,request_id,digest,result) VALUES(?,?,?,?)`,
        )
        .run(key, data.requestId, digest, JSON.stringify(result));
      options?.afterWrite?.(key, data, result);
      return result;
    };
    // Publishing an initial blueprint shares the island and route transaction.
    return this.db.isTransaction
      ? write()
      : withImmediateTransaction(this.db, write);
  }
}
