// @ts-check
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { habitatVisitGrants, withHabitatVisitGrant } from "./habitat-visit.mjs";
import {
  habitatActionStatus,
  habitatStillVisible,
  projectHabitat,
  useHabitatService,
} from "./habitat.mjs";
import {
  societyActionStatus,
  societyAct,
  societyEventsFor,
} from "./society.mjs";
import {
  projectSocietyRole,
  societySnapshotStillVisible,
} from "./society-role.mjs";
import { queueSocietyVisit } from "./society-visits.mjs";
import { creationAct, creationActionStatus } from "./world-packs.mjs";
import { creationSceneAct, creationSceneStatus } from "./creation-scene.mjs";
import { projectCreationRole, creationStillVisible } from "./creation-role.mjs";
import {
  scopeGameFacts,
  gameSubworldStatus,
  readGameSubworld,
} from "./subworld-game.mjs";
import { attachWorldEvidence } from "../dream/board-history.mjs";
import { WorldKernel } from "./kernel.mjs";
import { migrateHomeSocial } from "../home/social-schema.mjs";
import { initializeWorldLayouts } from "./habitat-scene-store.mjs";
import { readWorldDatabase } from "./storage.mjs";

export class GaiaHost {
  /** @type {WorldKernel | undefined} */
  #world;
  /** @type {Map<string,string>} */
  #bound = new Map();

  /** @param {import("../core/runtime.mjs").Runtime & {memory:import("../memory/store.mjs").MemoryStore,configStore:{file:string},diagnostics:import("../core/diagnostics.mjs").Diagnostics}} runtime */
  constructor(runtime) {
    this.runtime = runtime;
  }

  #roles() {
    /** @type {import("zod").infer<typeof import("../core/config.mjs").configSchema>} */
    const { gaia, agents } = this.runtime.config;
    return gaia?.enabled
      ? agents
          .filter(({ id }) => gaia.avatarRoles.includes(id))
          .map(({ id }) => id)
      : [];
  }

  #worldFile() {
    return join(dirname(this.runtime.configStore.file), "gaia", "gaia.sqlite");
  }

  /** @template T @param {(db:import("node:sqlite").DatabaseSync)=>T} read */
  readHistory(read) {
    return this.#world
      ? read(this.#world.db)
      : readWorldDatabase(this.#worldFile(), read);
  }

  #open() {
    if (this.#world) return this.#world;
    const file = this.#worldFile();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const world = new WorldKernel(file, {
      create: true,
      clock: () => this.runtime.now(),
    });
    try {
      world.initialize();
      world.setupCommunity();
      initializeWorldLayouts(world.db);
      attachWorldEvidence(
        this.runtime.memory.db,
        file,
        String(world.db.prepare("SELECT id FROM world").get()?.id),
      );
      migrateHomeSocial(world.db);
      const roles = new Set(this.#roles());
      world.releaseResidents((id) => !roles.has(id));
    } catch (error) {
      world.close();
      throw error;
    }
    this.#world = world;
    return world;
  }

  /** @param {WorldKernel} world @param {string} agentId */
  #bind(world, agentId) {
    const generation = this.runtime.home.generation(agentId);
    if (this.#bound.get(agentId) === generation) return;
    world.bindAvatar(agentId, generation);
    this.#bound.set(agentId, generation);
  }

  /** Finish departed residents' work without starting or advancing the host.
   * @param {string[]} ids */
  settleDepartures(ids) {
    if (!ids.length) return;
    const file = this.#worldFile();
    if (!this.#world && !existsSync(file)) return;
    /** @type {WorldKernel | undefined} */
    let temporary;
    try {
      const world = this.#world ?? (temporary = new WorldKernel(file));
      const departed = new Set(ids);
      world.releaseResidents((id) => departed.has(id));
      for (const id of departed) this.#bound.delete(id);
    } catch (cause) {
      throw Error("GAIA_HOST_UNAVAILABLE", { cause });
    } finally {
      temporary?.close();
    }
  }

  tick() {
    if (this.runtime.closed) return this.close();
    if (!this.runtime.config.gaia?.enabled) return;
    const roles = this.#roles();
    const world = this.#open();
    this.settleDepartures(
      [...this.#bound.keys()].filter((id) => !roles.includes(id)),
    );
    for (const id of roles) {
      this.#bind(world, id);
      if (world.currentVisit(id)) {
        world.reconcileVisit(id, () => habitatVisitGrants(this.runtime, id));
      }
    }
    world.advance();
  }

  /** @param {number} now @param {boolean} sample */
  gardenTime(now, sample) {
    if (!this.runtime.config.gaia.enabled)
      return { id: "wall", ms: now, paused: false };
    const world = this.#world;
    if (!world || this.runtime.faults.has("gaia")) return null;
    const clock = sample ? world.sampleTime(now) : world.clockState();
    return { id: clock.worldId, ms: clock.targetMs, paused: clock.paused };
  }

  /** The garden economy can serve administrators and roles who have no avatar. */
  gardenPropertyWorld() {
    return this.#world &&
      !this.runtime.closed &&
      !this.runtime.faults.has("gaia")
      ? this.#world
      : undefined;
  }

  /** @param {string} agentId */
  worldFor(agentId) {
    if (this.runtime.closed || !this.#roles().includes(agentId))
      throw Error("TOOL_DISABLED");
    try {
      const world = this.#open();
      this.#bind(world, agentId);
      return world;
    } catch (cause) {
      this.runtime.diagnostics.report(cause, { component: "gaia" });
      throw Error("GAIA_HOST_UNAVAILABLE", { cause });
    }
  }

  /** @param {string} agentId */
  boundWorld(agentId) {
    if (
      this.runtime.closed ||
      !this.#world ||
      !this.#roles().includes(agentId) ||
      this.#bound.get(agentId) !== this.runtime.home.generation(agentId)
    )
      return undefined;
    return this.#world;
  }

  /** @template T @param {string} agentId @param {(world:WorldKernel,visits:import("./embodiment.mjs").VisitGrant[])=>T} project */
  #readWithVisits(agentId, project) {
    const world = this.boundWorld(agentId);
    if (!world) throw Error("GAIA_AVATAR_UNBOUND");
    return world.readSnapshot(() =>
      project(world, habitatVisitGrants(this.runtime, agentId)),
    );
  }

  /** @param {string} agentId @param {any} [ctx] @param {string} [itemAfter] */
  observeFor(agentId, ctx, itemAfter) {
    return this.#readWithVisits(agentId, (world, visits) =>
      world.observeWith(
        agentId,
        (view) =>
          projectCreationRole(
            world,
            agentId,
            projectSocietyRole(
              this.runtime,
              world,
              agentId,
              projectHabitat(this.runtime, agentId, view, ctx),
              ctx,
              itemAfter,
            ),
          ),
        visits,
      ),
    );
  }

  /** @param {string} agentId @param {number} [after] @param {number} [limit] */
  visibleEventsFor(agentId, after = 0, limit = 100) {
    return this.#readWithVisits(agentId, (world, visits) =>
      world.visibleEvents(
        agentId,
        after,
        limit,
        visits,
        (view) =>
          projectHabitat(this.runtime, agentId, view).entities.map(
            (/** @type {{id:string}} */ { id }) => id,
          ),
        (native) => {
          const social = this.#societyPage(world, agentId, after, limit);
          const events = new Map(
            native.events.map((event) => [event.seq, event]),
          );
          for (const event of social.events) {
            if (event.seq <= native.nextAfter) events.set(event.seq, event);
          }
          return {
            events: [...events.values()].sort((a, b) => a.seq - b.seq),
            nextAfter: native.nextAfter,
          };
        },
      ),
    );
  }

  /** @param {WorldKernel} world @param {string} agentId @param {number} after @param {number} limit @param {{agentId:string,conversation:string}} [ctx] */
  #societyPage(world, agentId, after, limit, ctx) {
    const page = societyEventsFor(world, agentId, after, limit);
    return {
      ...page,
      events: scopeGameFacts(this.runtime, world, agentId, page.events, ctx),
    };
  }

  /** @param {string} agentId @param {number} [after] @param {number} [limit] @param {{agentId:string,conversation:string}} [ctx] */
  societyEventsFor(agentId, after = 0, limit = 100, ctx) {
    return this.#readWithVisits(agentId, (world, visits) =>
      world.observeWith(
        agentId,
        () => this.#societyPage(world, agentId, after, limit, ctx),
        visits,
      ),
    );
  }

  /** @param {string} agentId @param {unknown} input */
  societyActFor(agentId, input) {
    const world = this.worldFor(agentId);
    const eligibleAgentIds = this.#roles().filter(
      (id) => this.boundWorld(id) === world,
    );
    return societyAct(world, agentId, input, {
      eligibleAgentIds,
      authorize: () => this.#authorizeLocalWorldAction(world, agentId),
    });
  }

  /** @param {string} agentId @param {string} requestId */
  societyStatus(agentId, requestId) {
    return this.#readWithVisits(agentId, (world, visits) =>
      world.observeWith(
        agentId,
        () => societyActionStatus(world, agentId, requestId),
        visits,
      ),
    );
  }

  /** @param {any} ctx @param {{requestId:string,targetKind:"compose"|"invitation"|"visit",target:string}} args */
  processSocietyVisit(ctx, args) {
    return queueSocietyVisit(this.runtime, ctx, args);
  }

  /** @param {string} agentId @param {unknown} request */
  actFor(agentId, request) {
    const world = this.worldFor(agentId);
    if (
      request &&
      typeof request === "object" &&
      "action" in request &&
      request.action === "move" &&
      "target" in request &&
      typeof request.target === "string" &&
      "requestId" in request &&
      typeof request.requestId === "string"
    ) {
      const room = world.privateRoom(request.target);
      if (room && room.ownerAgentId !== agentId) {
        const visit = habitatVisitGrants(this.runtime, agentId).find(
          (/** @type {import("./embodiment.mjs").VisitGrant} */ grant) =>
            grant.ownerAgentId === room.ownerAgentId &&
            grant.ownerGeneration === room.ownerGeneration,
        );
        if (visit) {
          const requestId = request.requestId;
          return world.act(agentId, request, () => [
            withHabitatVisitGrant(
              this.runtime,
              agentId,
              visit.visitId,
              room.ownerAgentId,
              (grant) => grant,
              requestId,
            ),
          ]);
        }
      }
    }
    return world.act(agentId, request);
  }

  /** @param {any} ctx @param {ReturnType<GaiaHost["observeFor"]>} prior */
  sameLocalVisibility(ctx, prior) {
    const current = this.observeFor(
      ctx.agentId,
      ctx,
      prior.society.itemPage.after ?? undefined,
    );
    return (
      habitatStillVisible(current, prior) &&
      societySnapshotStillVisible(current, prior) &&
      creationStillVisible(current, prior)
    );
  }

  /** @param {string} agentId @param {unknown} input @param {boolean} [scene] */
  creationActFor(agentId, input, scene = false) {
    const world = this.worldFor(agentId);
    const authorize = () => this.#authorizeLocalWorldAction(world, agentId);
    return scene
      ? creationSceneAct(
          world,
          agentId,
          input,
          this.#roles().filter((id) => this.boundWorld(id) === world),
          authorize,
        )
      : creationAct(world, agentId, input, authorize);
  }

  /** @param {WorldKernel} world @param {string} agentId */
  #authorizeLocalWorldAction(world, agentId) {
    world.observeWith(
      agentId,
      () => undefined,
      habitatVisitGrants(this.runtime, agentId),
    );
  }

  /** @param {string} agentId @param {string} requestId */
  creationStatus(agentId, requestId) {
    return this.#readWithVisits(agentId, (world, visits) =>
      world.observeWith(
        agentId,
        () =>
          creationSceneStatus(world, agentId, requestId) ??
          creationActionStatus(world, agentId, requestId),
        visits,
      ),
    );
  }

  /** @param {any} ctx @param {string} requestId @param {string} roomId */
  readGame(ctx, requestId, roomId) {
    return readGameSubworld(
      this.runtime,
      ctx,
      this.worldFor(ctx.agentId),
      requestId,
      roomId,
    );
  }

  /** @param {any} ctx @param {string} requestId */
  externalStatus(ctx, requestId) {
    const world = this.boundWorld(ctx.agentId);
    return world && gameSubworldStatus(this.runtime, ctx, world, requestId);
  }

  /** @param {any} ctx @param {Parameters<typeof useHabitatService>[2]} args */
  useService(ctx, args) {
    return useHabitatService(this.runtime, ctx, args);
  }

  /** @param {any} ctx @param {string} requestId */
  serviceStatus(ctx, requestId) {
    return habitatActionStatus(this.runtime, ctx, requestId);
  }

  layoutDatabase() {
    return this.#open().db;
  }

  /** @template T @param {()=>T} read */
  readLayoutSnapshot(read) {
    return this.#open().readSnapshot(read);
  }

  hostState() {
    return this.#world?.clockState() ?? null;
  }

  close() {
    this.#world?.close();
    this.#world = undefined;
    this.#bound.clear();
  }
}
