// @ts-check
import {
  assertSocialSend,
  trackSocial,
  socialSources,
  socialContextAllowed,
  assertRoomItemShareable,
} from "../core/social-protection.mjs";
import { HomeSocialService } from "./social-service.mjs";
import { HomeRooms } from "./rooms.mjs";
import { randomUUID, createHash } from "node:crypto";
import { worldLayoutCommitOptions } from "../gaia/habitat-scene-store.mjs";
import { assertHabitatVisitGrant } from "../gaia/habitat-visit.mjs";
import { StoryCircle } from "./story-circle.mjs";
import { createCultivatedGardenService } from "../gaia/ecology-garden-runtime.mjs";
import { GardenDelegations } from "./garden-delegations.mjs";
import { HomeStore } from "./store.mjs";
import { areaKind } from "../../public/home-space/area-kinds.mjs";
import {
  defaultLayout,
  describeHomeScene,
  validateLayout,
  homeTemplate,
} from "./layout.mjs";

const writableSharedScenes = new Set(["living", "hall"]);

export class HomeService {
  /** @param {any} runtime */
  constructor(runtime) {
    this.runtime = runtime;
    this.stories = new StoryCircle(() => runtime.gaia.layoutDatabase());
    this.gardenDelegations = new GardenDelegations(runtime, this);
    this.identityReady = false;
    this.social = new HomeSocialService(runtime, this, {
      assertSend: assertSocialSend,
      sources: socialSources,
      allowed: socialContextAllowed,
      assertRoomItem: assertRoomItemShareable,
      trackSource: (/** @type {any} */ ctx, /** @type {any} */ record) => {
        trackSocial(ctx, record);
        ctx.persistTaint?.();
      },
    });
    this.rooms = new HomeRooms(this);
  }
  /** @type {ReturnType<typeof createCultivatedGardenService>|undefined} */
  #garden;
  get garden() {
    const world = this.runtime.gaia.publicWorld();
    if (this.#garden?.native?.world !== world)
      this.#garden = createCultivatedGardenService(world);
    return /** @type {ReturnType<typeof createCultivatedGardenService>} */ (
      this.#garden
    );
  }
  gardenAvailable() {
    // Tool discovery cannot open a world or block unrelated tools during recovery.
    const world = this.runtime.gaia.gardenPropertyWorld();
    return Boolean(
      world?.db.prepare("SELECT 1 FROM ecology_garden WHERE id=1").get(),
    );
  }
  finishGardenClock() {
    // A bridge stopped before opening its garden has no online interval to close.
    this.#garden?.syncClock(this.runtime.now(), false);
  }
  syncAgents() {
    this.identityReady = false;
    const db = this.social.db,
      ids = new Set(this.ids());
    this.social.store.transaction((now) => {
      for (const row of db
        .prepare("SELECT agent_id,generation,active FROM habitat_residents")
        .all())
        if (!ids.has(row.agent_id)) {
          if (row.active)
            this.social.store.invalidateIdentityInTransaction(
              { agentId: row.agent_id, generation: row.generation },
              "identity_invalidated",
              now,
            );
          db.prepare(
            "UPDATE habitat_residents SET active=0 WHERE agent_id=?",
          ).run(row.agent_id);
        }
      for (const id of ids) {
        const prior = db
          .prepare("SELECT active FROM habitat_residents WHERE agent_id=?")
          .get(id);
        if (!prior?.active)
          db.prepare(
            "INSERT OR REPLACE INTO habitat_residents(agent_id,generation,active) VALUES(?,?,1)",
          ).run(id, randomUUID());
      }
      this.social.syncPolicyInTransaction(now);
    });
    this.identityReady = true;
  }
  ids() {
    return this.runtime.config.agents.map((/** @type {any} */ a) => a.id);
  }
  /** @param {string} id */
  generation(id) {
    if (!this.identityReady) this.syncAgents();
    if (!this.ids().includes(id)) throw Error("HOME_ROOM_NOT_FOUND");
    const row = this.social.db
      .prepare(
        "SELECT generation FROM habitat_residents WHERE agent_id=? AND active=1",
      )
      .get(id);
    if (!row) throw Error("HOME_UNAVAILABLE");
    return row.generation;
  }
  rosterRevision() {
    return createHash("sha256")
      .update(
        JSON.stringify(
          this.ids().map((/** @type {string} */ id) => [
            id,
            this.generation(id),
          ]),
        ),
      )
      .digest("hex");
  }
  /** @param {{paused:boolean,connectionId:string}} agent */
  residentState(agent) {
    if (agent.paused || this.runtime.config.globalPaused) return "paused";
    return this.runtime.transports.get(agent.connectionId)?.connected
      ? "online"
      : "offline";
  }
  /** @param {string} [viewerAgentId] */
  overview(viewerAgentId) {
    const r = this.runtime;
    return {
      rosterRevision: this.rosterRevision(),
      boardEnabled: r.config.board.enabled,
      residents: r.config.agents.map((/** @type {any} */ a) => ({
        id: a.id,
        name: a.name,
        ...(viewerAgentId === undefined || viewerAgentId === a.id
          ? (() => {
              const item = this.rooms
                .display(a.id)
                .items.find((i) => i.slot === "tagline");
              return item?.visible ? { tagline: item.body } : {};
            })()
          : {}),
        state: this.residentState(a),
      })),
    };
  }
  /** @param {string} type @param {string} [agentId] */
  target(type, agentId) {
    const { route } = areaKind(type);
    if (!route.layout || (route.ownedRoom && type !== "room"))
      throw Error("HOME_SCENE_INVALID");
    if (type === "room") return "room:" + this.generation(agentId || "");
    if (agentId !== undefined) throw Error("HOME_SCENE_INVALID");
    return "shared:" + type;
  }
  /** @param {string} type @param {string} [agentId] */
  read(type, agentId) {
    const key = this.target(type, agentId);
    const writable = writableSharedScenes.has(type);
    const result =
      type === "room"
        ? this.rooms.store.layouts.read(key, defaultLayout(type))
        : this.withSharedLayout((store) => {
            // Additional layout templates can display an existing public place.
            // The living and hall layouts also serve existing standalone readers.
            if (
              !writable &&
              !store.db
                .prepare("SELECT 1 FROM places WHERE id=? AND access='public'")
                .get(type)
            )
              throw Error("HOME_SOURCE_DENIED");
            return store.read(key, defaultLayout(type));
          });
    result.layout = this.visibleLayout(result.layout, type);
    return {
      ...result,
      ownerAgentId: agentId || null,
      identityGeneration:
        type === "room" ? this.generation(agentId || "") : null,
      contentRevision:
        type === "room"
          ? this.rooms.store.revision(this.generation(agentId || ""))
          : 0,
      rosterRevision: this.rosterRevision(),
      capabilities: {
        read: true,
        write: writable,
        publish: false,
      },
    };
  }
  /** @template T @param {(store:HomeStore,options?:Parameters<HomeStore["commit"]>[5])=>T} use */
  withSharedLayout(use) {
    const db = this.runtime.gaia.layoutDatabase();
    return use(new HomeStore(db), worldLayoutCommitOptions(db));
  }
  /**
   * Callers derive the viewer from a trusted role context. An absent viewer
   * denotes the administrator. A different resident requires a live layout grant.
   * @param {string} type
   * @param {{ownerAgentId?:string,viewerAgentId?:string,visitId?:string}} [audience]
   */
  habitatScene(type, audience = {}) {
    if (
      type === "room" &&
      audience.viewerAgentId !== undefined &&
      audience.viewerAgentId !== audience.ownerAgentId
    )
      return this.runtime.gaia.readLayoutSnapshot(() =>
        this.#habitatScene(type, audience),
      );
    return this.#habitatScene(type, audience);
  }

  /** @param {string} type @param {{ownerAgentId?:string,viewerAgentId?:string,visitId?:string}} audience */
  #habitatScene(type, { ownerAgentId, viewerAgentId, visitId }) {
    if (
      type === "room" &&
      viewerAgentId !== undefined &&
      viewerAgentId !== ownerAgentId
    ) {
      if (!ownerAgentId || !visitId) throw Error("AUDIENCE_DENIED");
      assertHabitatVisitGrant(
        this.runtime,
        viewerAgentId,
        visitId,
        ownerAgentId,
      );
    }
    const view = this.read(type, ownerAgentId);
    const sceneId = "home:" + this.target(type, ownerAgentId);
    const template = homeTemplate(type, type === "hall" ? this.ids() : []);
    const objects = describeHomeScene(view.layout, template).objects.map(
      ({ id, ...object }) => ({
        ...object,
        id: sceneId + ":object:" + id,
        instanceId: id,
      }),
    );
    return {
      ...view,
      capabilities: {
        ...view.capabilities,
        write: viewerAgentId === undefined && view.capabilities.write,
      },
      sceneId,
      kind: type,
      template,
      objects,
    };
  }
  /** Removed residents must not block restoration of the remaining public space.
   * @param {any} layout @param {string} type */
  visibleLayout(layout, type) {
    if (type !== "hall") return layout;
    const allowed = new Set(homeTemplate(type, this.ids()).allInstanceIds);
    return {
      ...layout,
      objects: Object.fromEntries(
        Object.entries(layout.objects).filter(([id]) => allowed.has(id)),
      ),
    };
  }
  /** @param {string} type @param {any} data */
  saveShared(type, data) {
    if (!writableSharedScenes.has(type)) throw Error("HOME_WRITE_DENIED");
    if (
      this.runtime.closed ||
      this.runtime.updateMaintenance ||
      this.runtime.maintenance.snapshot().active
    )
      throw Error("UPDATE_IN_PROGRESS");
    if (data.rosterRevision !== this.rosterRevision())
      throw Error("HOME_ROSTER_CONFLICT");
    const key = this.target(type);
    return {
      ...this.withSharedLayout((store, options) =>
        store.commit(
          key,
          data,
          defaultLayout(type),
          (v) =>
            validateLayout(
              data.undoRevision === undefined ? v : this.visibleLayout(v, type),
              type,
              this.ids(),
            ),
          this.runtime.now(),
          options,
        ),
      ),
      rosterRevision: this.rosterRevision(),
    };
  }
}
