// @ts-check
import { selectedWebAssets } from "../core/project-work-preview.mjs";
import { requireActor } from "./society-state.mjs";
import { walletPage } from "./resident-wallet.mjs";
import { gameOffset } from "./hall-games.mjs";
import { publishedGatheringPhoto } from "../home/astral-gazette.mjs";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  habitatActionStatus,
  habitatStillVisible,
  projectHabitat,
  useHabitatService,
} from "./habitat.mjs";
import {
  personalHistory,
  societyActionStatus,
  societyAct,
  societyEventsFor,
} from "./society.mjs";
import {
  canActInWorld,
  projectSocietyRole,
  societySnapshotStillVisible,
} from "./society-role.mjs";
import { creationAct, creationActionStatus } from "./world-packs.mjs";
import { creationSceneAct, creationSceneStatus } from "./creation-scene.mjs";
import {
  projectCreationRole,
  creationStillVisible,
  shelfOpportunity,
} from "./creation-role.mjs";
import {
  scopeGameFacts,
  gameSubworldStatus,
  readGameSubworld,
} from "./subworld-game.mjs";
import {
  attachWorldEvidence,
  detachWorldEvidence,
} from "../dream/board-history.mjs";
import { WorldKernel } from "./kernel.mjs";
import { WORLD } from "../core/world-scope.mjs";
import { migrateHomeSocial } from "../home/social-schema.mjs";
import {
  initializeWorldLayouts,
  initializeWorldResidents,
} from "./habitat-scene-store.mjs";
import { readWorldDatabase } from "./storage.mjs";
import { registeredWorldId } from "./host-identity.mjs";
import { compactAstralObservation } from "./observe-compact.mjs";
import { resolveNpcModel } from "./astral-npc-model.mjs";
import { restoreAstralMarket, runAstralNpcTurn } from "./astral-npcs.mjs";

export class GaiaHost {
  /** @type {WorldKernel | undefined} */
  #world;
  /** @type {string | undefined} */
  #worldFileIdentity;
  /** @type {Map<string,string>} */
  #bound = new Map();
  #npcTurn = false;

  /** @param {import("../core/runtime.mjs").Runtime & {memory:import("../memory/store.mjs").MemoryStore,configStore:{file:string},diagnostics:import("../core/diagnostics.mjs").Diagnostics}} runtime */
  constructor(runtime) {
    this.runtime = runtime;
  }

  #roles() {
    /** @type {import("zod").infer<typeof import("../core/config.mjs").configSchema>} */
    const { gaia, agents } = this.runtime.config;
    return agents
      .filter(({ id }) => gaia.avatarRoles.includes(id))
      .map(({ id }) => id);
  }

  #worldFile() {
    return join(dirname(this.runtime.configStore.file), "gaia", "gaia.sqlite");
  }

  /** @template T @param {(db:import("node:sqlite").DatabaseSync)=>T} read */
  readHistory(read) {
    const file = this.#worldFile();
    if (this.#world && this.#sameFile()) return read(this.#world.db);
    const expected = registeredWorldId(this.runtime.memory.db);
    return readWorldDatabase(file, (db) => {
      this.#assertWorldPair(db, expected);
      return read(db);
    });
  }

  /** @param {unknown} id @param {unknown} expected */
  #assertWorldId(id, expected) {
    if (!id || (expected && id !== expected))
      throw Error("GAIA_DATABASE_INCOMPATIBLE");
  }

  /** @param {import("node:sqlite").DatabaseSync} db @param {unknown} expected */
  #assertWorldPair(db, expected) {
    const id = db.prepare("SELECT id FROM world").get()?.id;
    this.#assertWorldId(id, expected);
    return String(id);
  }

  #fileIdentity() {
    const stat = statSync(this.#worldFile(), { throwIfNoEntry: false });
    return stat ? [stat.dev, stat.ino].join(":") : undefined;
  }

  #sameFile() {
    return (
      this.#worldFileIdentity !== undefined &&
      this.#worldFileIdentity === this.#fileIdentity()
    );
  }

  #open() {
    if (this.#world && this.#sameFile()) return this.#world;
    const file = this.#worldFile();
    this.close();
    const memory = this.runtime.memory.db;
    const expected = registeredWorldId(memory);
    const existing = existsSync(file);
    let initialize = !existing;
    let validatedWorldId;
    if (existing) {
      initialize = readWorldDatabase(file, (db) => {
        // Schema creation commits before the first world transaction.
        const interruptedFirstStart =
          !expected &&
          !db
            .prepare(
              "SELECT 1 FROM world UNION ALL SELECT 1 FROM places UNION ALL SELECT 1 FROM events LIMIT 1",
            )
            .get();
        if (!interruptedFirstStart)
          validatedWorldId = this.#assertWorldPair(db, expected);
        return interruptedFirstStart;
      });
    } else {
      if (expected) throw Error("GAIA_NOT_INITIALIZED");
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    }
    const world = new WorldKernel(file, {
      create: !existing,
      clock: () => this.runtime.now(),
      personalHistory: memory,
      expectedWorldId: validatedWorldId,
    });
    try {
      world.exhibitionRuntime = this.runtime;
      if (initialize) world.initialize();
      const { worldId } = world.clockState();
      this.#assertWorldPair(world.db, expected);
      if (!expected) {
        memory.exec(`CREATE TABLE IF NOT EXISTS gaia_host_identity(
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),world_id TEXT NOT NULL)`);
        memory
          .prepare("INSERT INTO gaia_host_identity VALUES(1,?)")
          .run(worldId);
      }
      world.configureAdminSpeechBudget(() => this.runtime.config.desktopHome);
      world.setupCommunity();
      world.recoverResidentSignalSubmissions();
      initializeWorldResidents(world.db);
      initializeWorldLayouts(world.db);
      restoreAstralMarket(world.db);
      attachWorldEvidence(
        this.runtime.memory.db,
        file,
        String(world.db.prepare("SELECT id FROM world").get()?.id),
      );
      migrateHomeSocial(world.db);
      const roles = new Set(this.#roles());
      world.releaseResidents((id) => !roles.has(id));
    } catch (error) {
      detachWorldEvidence(this.runtime.memory.db);
      world.close();
      throw error;
    }
    this.#worldFileIdentity = this.#fileIdentity();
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
    const expected = registeredWorldId(this.runtime.memory.db);
    /** @type {WorldKernel | undefined} */
    let temporary;
    try {
      if (!existsSync(file)) {
        if (expected) throw Error("GAIA_NOT_INITIALIZED");
        return;
      }
      let world = this.#world;
      if (!world || !this.#sameFile()) {
        const expectedWorldId = readWorldDatabase(file, (db) =>
          this.#assertWorldPair(db, expected),
        );
        world = temporary = new WorldKernel(file, {
          personalHistory: this.runtime.memory.db,
          expectedWorldId,
        });
      }
      this.#assertWorldId(world.clockState().worldId, expected);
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
    const roles = this.#roles();
    const world = this.#open();
    this.settleDepartures(
      [...this.#bound.keys()].filter((id) => !roles.includes(id)),
    );
    for (const id of roles) this.#bind(world, id);
    world.advance();
  }

  tickNpc() {
    const world = this.gardenPropertyWorld();
    if (!world || this.#npcTurn || !resolveNpcModel(this.runtime)) return;
    this.#npcTurn = true;
    this.runtime.trackWork(runAstralNpcTurn(this.runtime, world)).then(
      () => {
        this.#npcTurn = false;
      },
      (cause) => {
        this.#npcTurn = false;
        this.runtime.diagnostics.report(cause, { component: "gaia" });
      },
    );
  }

  /** The garden economy can serve administrators and roles who have no avatar. */
  gardenPropertyWorld() {
    return this.#world &&
      this.#sameFile() &&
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
      this.#bound.get(agentId) !== this.runtime.home.generation(agentId) ||
      !this.#sameFile()
    )
      return undefined;
    return this.#world;
  }

  /** @template T @param {string} agentId @param {(world:WorldKernel)=>T} project */
  #readBound(agentId, project) {
    const world = this.boundWorld(agentId);
    if (!world) throw Error("GAIA_AVATAR_UNBOUND");
    return world.readSnapshot(() => project(world));
  }

  /** @param {string} agentId @param {number} [before] */
  walletFor(agentId, before) {
    return this.#readBound(agentId, (world) =>
      walletPage(world.db, requireActor(world.db, agentId).avatar, before),
    );
  }

  /** @param {string} agentId @param {any} [ctx] @param {string} [itemAfter] */
  observeFor(agentId, ctx, itemAfter, paged = false) {
    return this.#readBound(agentId, (world) =>
      world.observeWith(agentId, (view) =>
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
            paged,
          ),
        ),
      ),
    );
  }

  /** @param {string} agentId @param {any} ctx @param {import("zod").infer<typeof import("../tools/gaia-definitions.mjs").gaiaObservationSchema>} options */
  modelObservation(agentId, ctx, options) {
    return this.#readBound(agentId, (world) => {
      const view = this.observeFor(
        agentId,
        ctx,
        options.itemAfter,
        !!options.section,
      );
      const all = view.society.games;
      const offset = gameOffset(
        world.db,
        view.place.id,
        all,
        options.gameAfter,
      );
      const games = options.gameId
        ? all.filter((g) => g.id === options.gameId)
        : all.slice(offset, offset + 16);
      const gamePage =
        !options.gameId && offset + games.length < all.length
          ? { nextAfter: games.at(-1).id }
          : undefined;
      const canAct = canActInWorld(this.runtime, ctx);
      const active = canAct && !world.clockState().paused;
      const shelfConstruction = shelfOpportunity(
        view.creation,
        view.logicalMs,
        active,
      );
      const selected = {
        ...view,
        ...(shelfConstruction && { shelfConstruction }),
        services: view.services.map((service) => ({
          ...service,
          operations: service.operations.map((op) =>
            active && op.tool === "garden_read"
              ? {
                  ...op,
                  draft: {
                    action: "use-service",
                    target: service.id,
                    expectedVersion: service.version,
                    operation: op.tool,
                    parameters: {},
                  },
                }
              : op,
          ),
        })),
        astral: view.astral.postOffice
          ? {
              ...view.astral,
              post: !ctx.worldTurn
                ? { hint: "邮务仅在世界回合到灯塔邮局办理。" }
                : active && !world.residentTraveling(agentId)
                  ? {
                      draft: { action: "astral.post", operation: "read" },
                      hint: "直接用 gaia_act 读取，不带 requestId。",
                    }
                  : { hint: "现在只能观察邮局。" },
            }
          : view.astral,
        society: { ...view.society, games, ...(gamePage && { gamePage }) },
      };
      if (!canAct) {
        selected.availableActions = [];
        selected.creation.availableActions = [];
        selected.creation.scenes.availableActions = [];
      }
      const summary =
        !options.gameId &&
        options.detail !== "full" &&
        !options.itemAfter &&
        (options.detail || view.astral.pixel);
      const events =
        summary && options.sinceSeq !== undefined
          ? this.visibleEventsFor(agentId, options.sinceSeq, 100)
          : undefined;
      return {
        view,
        output: summary
          ? compactAstralObservation(world.db, selected, events, options)
          : selected,
      };
    });
  }

  /** @param {string} agentId @param {number} [after] @param {number} [limit] */
  visibleEventsFor(agentId, after = 0, limit = 100) {
    return this.#readBound(agentId, (world) =>
      world.visibleEvents(
        agentId,
        after,
        limit,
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
    return this.#readBound(agentId, (world) =>
      world.observeWith(agentId, () =>
        this.#societyPage(world, agentId, after, limit, ctx),
      ),
    );
  }

  /** @param {string} agentId @param {import("./society.mjs").HistoryQuery} query */
  personalHistory(agentId, query) {
    return this.#readBound(agentId, (world) =>
      world.observeWith(agentId, () => {
        if (query.withResident && this.boundWorld(query.withResident) !== world)
          return {
            worldId: world.clockState().worldId,
            logicalMs: world.clockState().logicalMs,
            events: [],
            nextBefore: null,
          };
        return personalHistory(world, agentId, query);
      }),
    );
  }

  // Keep media integrations out of standalone clock and recovery processes.
  /** @param {import("node:sqlite").DatabaseSync} db @param {string} id */
  exhibitionPhoto(db, id) {
    return publishedGatheringPhoto(this.runtime, db, id);
  }

  /** @param {string} agentId @param {unknown} input @param {any} [ctx] @param {import("./web-play.mjs").Prepared} [webStep] */
  societyActFor(agentId, input, ctx, webStep) {
    const world = this.worldFor(agentId);
    const eligibleAgentIds = this.#roles().filter(
      (id) => this.boundWorld(id) === world,
    );
    return societyAct(world, agentId, input, {
      webStep,
      readAssets: (selection) =>
        selectedWebAssets(this.runtime, ctx, selection),
      eligibleAgentIds,
      exhibit: {
        runtime: this.runtime,
        bookAccess:
          ctx?.conversation === "@subject" || ctx?.conversation === "@world",
      },
      authorize: () => this.#authorizeLocalWorldAction(world, agentId),
    });
  }

  /** @param {string} agentId @param {string} requestId */
  societyStatus(agentId, requestId) {
    return this.#readBound(agentId, (world) =>
      world.observeWith(agentId, () =>
        societyActionStatus(world, agentId, requestId),
      ),
    );
  }

  /** @param {string} agentId @param {unknown} request @param {Pick<import("./embodiment.mjs").RoomPolicy,"turnId"|"npcPaused"|"npcTalk">} [context] */
  actFor(agentId, request, context) {
    const world = this.worldFor(agentId);
    if (
      request &&
      typeof request === "object" &&
      "action" in request &&
      (request.action === "set-moisture" || request.action === "start-care") &&
      this.runtime.home.garden.initialized() &&
      !(
        "target" in request &&
        typeof request.target === "string" &&
        world.db
          .prepare("SELECT 1 FROM entities WHERE id=? AND kind='potted-plant'")
          .get(request.target)
      )
    )
      throw Error("GAIA_TARGET_UNAVAILABLE");
    return world.act(agentId, request, {
      ...context,
      npcModel: Boolean(resolveNpcModel(this.runtime)),
      npcPaused: context?.npcPaused || this.runtime.agent(agentId).paused,
      current: (id, generation) =>
        this.boundWorld(id) === world && generation === this.#bound.get(id),
      canAnswer: (id) => {
        const agent = this.runtime.agent(id);
        const status = this.runtime.worldResidents.status(agent);
        return (
          (status === "available" || status === "busy") &&
          !this.runtime.worldResidents.resting(id) &&
          this.runtime.toolsFor(agent, WORLD).includes("gaia_act")
        );
      },
    });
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
      (prior.astral.diy?.surfaces.every(
        ({ id, text, author, notes }) =>
          !author ||
          current.astral.diy?.surfaces.some(
            (surface) =>
              surface.id === id &&
              surface.author === author &&
              surface.text === text &&
              JSON.stringify(surface.notes) === JSON.stringify(notes),
          ),
      ) ??
        true) &&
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
    world.observe(agentId);
  }

  /** @param {string} agentId @param {string} requestId */
  creationStatus(agentId, requestId) {
    return this.#readBound(agentId, (world) =>
      world.observeWith(
        agentId,
        () =>
          creationSceneStatus(world, agentId, requestId) ??
          creationActionStatus(world, agentId, requestId),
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

  publicWorld() {
    if (this.runtime.closed) {
      if (this.#world) return this.#world;
      throw Error("GAIA_HOST_UNAVAILABLE");
    }
    return this.#open();
  }

  layoutDatabase() {
    return this.#open().db;
  }

  /** @template T @param {()=>T} read */
  readLayoutSnapshot(read) {
    return this.#open().readSnapshot(read);
  }

  hostState() {
    return this.#sameFile() ? (this.#world?.clockState() ?? null) : null;
  }

  close() {
    detachWorldEvidence(this.runtime.memory.db);
    this.#world?.close();
    this.#world = undefined;
    this.#worldFileIdentity = undefined;
    this.#bound.clear();
  }
}
