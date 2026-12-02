// @ts-check
import { createHash } from "node:crypto";

/** @typedef {{kind:string,title:string,key:string,eventId?:string,body?:string,factId?:number}} Moment */

/** A tool needs an evidence reference before delivery. Concurrent visitors' reads
 * and a lost receipt must resolve to the same personal ID. Earlier IDs take priority.
 * @param {any} runtime @param {string} agentId @param {Moment} moment */
export function prepareGardenMoment(runtime, agentId, moment) {
  const generation = runtime.home.generation(agentId);
  const world = runtime.home.garden.native.world;
  const worldId = String(world.db.prepare("SELECT id FROM world").get().id);
  const dedupe = `garden-observation:${generation}:${moment.key}`;
  const previous = runtime.memory.db
    .prepare("SELECT id FROM events WHERE agent_id=? AND dedupe=?")
    .get(agentId, dedupe);
  const hash = createHash("sha256")
    .update(JSON.stringify([worldId, agentId, dedupe]))
    .digest("hex");
  const evidenceId = String(
    previous?.id ??
      `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`,
  );
  return {
    ...moment,
    body: moment.body ?? `你在小窝花园观察了${moment.title}。`,
    evidenceId,
    world,
    worldId,
    generation,
    dedupe,
    previous: Boolean(previous),
  };
}

/** @param {any} runtime @param {any} ctx @param {any} projection @param {ReturnType<typeof prepareGardenMoment>[]} proofs @param {()=>boolean} current */
export function stageGardenMoments(runtime, ctx, projection, proofs, current) {
  if (!proofs.length) return projection;
  const authorized = () => {
    try {
      runtime.assertActive(ctx);
      return (
        runtime.gaia.gardenPropertyWorld() === proofs[0].world &&
        runtime.home.generation(ctx.agentId) === proofs[0].generation &&
        current()
      );
    } catch {
      return false;
    }
  };
  runtime.stageToolOutput(ctx, projection, [
    {
      value: projection,
      expected: JSON.parse(JSON.stringify(projection)),
      current: authorized,
      commit() {
        if (!authorized()) return false;
        const memory = runtime.memory.bind(ctx.agentId);
        const observedAt = new Date(runtime.now()).toISOString();
        runtime.memory.transaction(() => {
          for (const proof of proofs)
            memory.append(
              {
                dedupe: proof.dedupe,
                kind: "garden.observation",
                direction: "internal",
                origin: "garden",
                conversation: "@garden",
                connectionId: runtime.agent(ctx.agentId).connectionId,
                occurredAt: observedAt,
                observedAt,
                body: proof.body,
                payload: {
                  worldId: proof.worldId,
                  generation: proof.generation,
                  observationKind: proof.kind,
                  observationKey: proof.key,
                  eventId: proof.eventId,
                  factId: proof.factId,
                },
              },
              proof.evidenceId,
            );
        });
        return true;
      },
    },
    { value: { status: "withheld" } },
  ]);
  return projection;
}

/** @param {any} runtime @param {any} ctx @param {any} receipt @param {()=>boolean} current */
export function offerGardenSurprises(runtime, ctx, receipt, current) {
  const world = runtime.home.garden.native.world;
  const native = world.db.prepare(
    "SELECT event_seq FROM history_garden_facts WHERE id=?",
  );
  /** @type {ReturnType<typeof prepareGardenMoment>[]} */
  const proofs = [];
  const surprises = [];
  for (const { evidenceId: _old, ...surprise } of receipt.surprises ?? [
    receipt.surprise,
  ]) {
    const proof = prepareGardenMoment(runtime, ctx.agentId, {
      ...surprise,
      body: surprise.detail,
      key: `surprise:${surprise.factId}`,
    });
    if (proof.previous || native.get(surprise.factId)?.event_seq != null) {
      proofs.push(proof);
      surprises.push({ ...surprise, evidenceId: proof.evidenceId });
    } else surprises.push(surprise);
  }
  const result = {
    ...receipt,
    surprise: surprises[0],
    ...(receipt.surprises && { surprises }),
  };
  return stageGardenMoments(
    runtime,
    ctx,
    result,
    proofs,
    () =>
      current() &&
      proofs.every(
        (proof) =>
          proof.previous || native.get(proof.factId)?.event_seq != null,
      ),
  );
}
