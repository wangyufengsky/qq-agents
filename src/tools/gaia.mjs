// @ts-check
import {
  currentWorldExperience,
  offerSocietyHistory,
  recordPresentedResults,
  presentedSources,
  offerItemPage,
  offerWorldExperience,
} from "../gaia/experience.mjs";
import { creationSceneCommandSchema } from "../gaia/creation-scene-protocol.mjs";
import { creationCommandSchema } from "../gaia/pack-protocol.mjs";
import { canActInWorld, commissionPage } from "../gaia/society-role.mjs";
import { commissionDrafts } from "../gaia/commissions.mjs";
import { forgetSubmission } from "../gaia/follows.mjs";
import { editGame, gameSection } from "../gaia/hall-games.mjs";
import { detailPage, receiptPage } from "../gaia/long-output.mjs";
import { jsonPart, societyPage } from "../gaia/observation-page.mjs";
import { groupWork } from "../gaia/groups.mjs";
import { activeVersion, prepareWebStep } from "../gaia/web-play.mjs";
import { seriesPage } from "../gaia/exhibitions.mjs";
import { requireActor } from "../gaia/society-state.mjs";
import { societyCommandSchema } from "../gaia/society-protocol.mjs";
import { astralPost, astralPostCommand } from "../gaia/astral-post.mjs";
import { npcInteraction } from "../gaia/astral-npcs.mjs";
import { astralDiyCommand } from "../gaia/astral-diy.mjs";
import { runAstralDiy } from "../gaia/astral-world.mjs";
import { gardenPauseReason } from "../home/garden-console.mjs";
import {
  gaiaDefinitions,
  gaiaObservationSchema,
  gaiaToolAvailable,
  habitatCommandSchema,
} from "./gaia-definitions.mjs";

/** @typedef {import("zod").infer<typeof import("../core/config.mjs").configSchema>} Config */
/** @param {import("../core/runtime.mjs").Runtime} runtime @param {{agentId:string,conversation:string,desktopUnified?:boolean,worldTurn?:any,turnId?:string}} ctx @param {string} name @param {unknown} args */
export function gaiaTool(runtime, ctx, name, args) {
  const available = () =>
    gaiaToolAvailable(
      runtime.config.agents.find(
        (/** @type {Config["agents"][number]} */ { id }) => id === ctx.agentId,
      ),
      name,
      ctx.conversation,
      runtime.config,
      ctx.desktopUnified,
    );
  runtime.assertActive(ctx);
  if (!available()) throw Error("TOOL_DISABLED");
  if (
    args &&
    typeof args === "object" &&
    "requestId" in args &&
    typeof args.requestId === "string"
  )
    runtime.assertSafeOutput(ctx, args.requestId);
  const world = runtime.gaia.worldFor(ctx.agentId);
  if (name === "gaia_say") {
    const command = gaiaDefinitions.gaia_say[1];
    if (typeof command === "string" || !ctx.worldTurn)
      throw Error("TOOL_DISABLED");
    const speech = command.parse(args);
    runtime.assertSafeOutput(ctx, speech.text);
    return runtime.worldResidents.say(ctx, speech);
  }
  if (name === "gaia_rest") {
    const command = gaiaDefinitions.gaia_rest[1];
    if (typeof command === "string" || !ctx.worldTurn)
      throw Error("TOOL_DISABLED");
    return runtime.worldResidents.rest(ctx, command.parse(args).minutes);
  }
  if (name === "gaia_door") {
    const command = gaiaDefinitions.gaia_door[1];
    if (typeof command === "string" || !ctx.worldTurn)
      throw Error("TOOL_DISABLED");
    return runtime.worldResidents.door(ctx, command.parse(args));
  }
  if (
    name === "gaia_act" &&
    args &&
    typeof args === "object" &&
    "action" in args &&
    args.action === "use-service"
  ) {
    const command = habitatCommandSchema.parse(args);
    const result = runtime.gaia.useService(ctx, command);
    return command.operation === "game_view"
      ? stageExternalOutput(runtime, ctx, result, available)
      : result;
  }
  if (name === "gaia_act") {
    const post = astralPostCommand.safeParse(args);
    if (post.success) {
      if (!ctx.worldTurn) throw Error("TOOL_DISABLED");
      runtime.worldResidents.assertVisit(ctx);
      const presence = runtime.worldResidents.presence(ctx.agentId);
      if (!presence || gardenPauseReason(runtime))
        throw Error("GAIA_TARGET_UNAVAILABLE");
      const db = world.db;
      if (world.residentTraveling(ctx.agentId))
        throw Error("GAIA_ACTIVITY_BUSY");
      if (post.data.operation === "send") {
        runtime.home.rooms.assertNoProtectedSource(ctx);
        runtime.assertSafeOutput(ctx, post.data.bookId);
      }
      return astralPost(
        db,
        {
          owner: presence.generation,
          agentId: ctx.agentId,
          place: presence.placeId,
          canRead: runtime.agent(ctx.agentId).tools.includes("story_circle"),
        },
        post.data,
        () => world.settleActionTime(),
      );
    }
    const diy = astralDiyCommand.safeParse(args);
    if (diy.success) {
      runtime.home.rooms.assertNoProtectedSource(ctx);
      runtime.assertSafeOutput(ctx, JSON.stringify(diy.data));
      return runAstralDiy(runtime, diy.data, undefined, ctx);
    }
    const npc = npcInteraction.safeParse(args);
    if (npc.success) {
      if (ctx.worldTurn) runtime.worldResidents.assertVisit(ctx);
      if (npc.data.text) {
        runtime.home.rooms.assertNoProtectedSource(ctx);
        runtime.assertSafeOutput(ctx, npc.data.text);
      }
      if (
        !["talk", "soak", "browse", "listen"].includes(npc.data.operation) &&
        !ctx.turnId
      )
        throw Error("GARDEN_TURN_REQUIRED");
      const result = runtime.gaia.actFor(ctx.agentId, npc.data, {
        turnId: ctx.turnId,
        npcPaused: Boolean(gardenPauseReason(runtime)),
      });
      return offerWorldExperience(
        runtime,
        ctx,
        name,
        result,
        () => available() && currentWorldExperience(runtime, ctx, name, result),
      );
    }
    const build = creationSceneCommandSchema.safeParse(args);
    if (build.success) {
      if (build.data.action === "construct.design") {
        runtime.home.rooms.assertNoProtectedSource(ctx);
        runtime.assertSafeOutput(ctx, build.data.name);
        runtime.assertSafeOutput(ctx, build.data.purpose);
      }
      return sourcedOutput(
        runtime,
        ctx,
        name,
        runtime.gaia.creationActFor(ctx.agentId, build.data, true),
        available,
        (requestId) => runtime.gaia.creationStatus(ctx.agentId, requestId),
      );
    }
    const craft = creationCommandSchema.safeParse(args);
    if (craft.success) {
      const command = craft.data;
      if (
        command.action === "item.craft" &&
        (command.name || command.description)
      ) {
        runtime.home.rooms.assertNoProtectedSource(ctx);
        for (const text of [command.name, command.description])
          if (text) runtime.assertSafeOutput(ctx, text);
      }
      return sourcedOutput(
        runtime,
        ctx,
        name,
        runtime.gaia.creationActFor(ctx.agentId, craft.data),
        available,
        (requestId) => runtime.gaia.creationStatus(ctx.agentId, requestId),
      );
    }
    const social = societyCommandSchema.safeParse(args);
    if (social.success) {
      const data = social.data;
      if (
        data.action === "game.create" ||
        data.action === "game.update" ||
        data.action === "game.play"
      ) {
        const textFields =
          data.action === "game.play"
            ? [data.answer]
            : [
                data.title,
                data.description,
                data.ending,
                data.clues,
                data.puzzles,
              ];
        if (textFields.some((value) => value !== undefined)) {
          runtime.home.rooms.assertNoProtectedSource(ctx);
          JSON.stringify(textFields, (_, value) => {
            if (typeof value === "string") runtime.assertSafeOutput(ctx, value);
            return value;
          });
        }
      } else if (data.action === "web.preview") {
        for (const label of data.rooms ?? [])
          runtime.assertSafeOutput(ctx, label);
        runtime.home.rooms.assertNoProtectedSource(ctx);
        runtime.assertSafeOutput(ctx, data.name);
        runtime.assertSafeOutput(ctx, data.description);
      } else if (
        data.action === "template.create" ||
        data.action === "template.update" ||
        data.action === "template.remix" ||
        data.action === "template.craft" ||
        data.action === "group.edit" ||
        (data.action === "group.share" && data.source.kind === "text")
      ) {
        const textSource =
          data.action === "group.edit"
            ? data.content
            : data.action === "group.share"
              ? data.source
              : data;
        const use =
          "interaction" in textSource ? textSource.interaction : undefined;
        const texts = [
          "name" in textSource ? textSource.name : undefined,
          "description" in textSource ? textSource.description : undefined,
          "body" in textSource ? textSource.body : undefined,
          use?.label,
          use?.effect,
          ...(use?.pages ?? []),
        ].filter((text) => text !== undefined);
        if (texts.length) {
          runtime.home.rooms.assertNoProtectedSource(ctx);
          for (const text of texts) runtime.assertSafeOutput(ctx, text);
        }
      } else if (
        data.action === "group.create" ||
        data.action === "group.write"
      ) {
        runtime.home.rooms.assertNoProtectedSource(ctx);
        if (data.action === "group.create")
          runtime.assertSafeOutput(ctx, data.name);
        if (data.manual) runtime.assertSafeOutput(ctx, data.manual);
      } else if (data.action === "proposal.create" && data.reason) {
        runtime.home.rooms.assertNoProtectedSource(ctx);
        runtime.assertSafeOutput(ctx, data.reason);
      } else if (data.action === "commission.create") {
        runtime.home.rooms.assertNoProtectedSource(ctx);
        runtime.assertSafeOutput(ctx, data.title);
        if (data.note) runtime.assertSafeOutput(ctx, data.note);
      } else if (
        data.action === "exhibition.create" ||
        data.action === "exhibition.series_update" ||
        data.action === "exhibition.series_conclude"
      ) {
        const texts =
          data.action === "exhibition.create"
            ? [data.theme, data.seriesName]
            : data.action === "exhibition.series_update"
              ? [data.purpose, data.note, ...(data.conventions ?? [])]
              : [data.closingNote];
        if (texts.some(Boolean)) {
          runtime.home.rooms.assertNoProtectedSource(ctx);
          for (const text of texts)
            if (text) runtime.assertSafeOutput(ctx, text);
        }
      } else if (social.data.action === "exhibition.derive") {
        runtime.home.rooms.assertNoProtectedSource(ctx);
        runtime.assertSafeOutput(ctx, social.data.title);
        runtime.assertSafeOutput(ctx, social.data.description);
      }
      /** @param {import("../gaia/web-play.mjs").Prepared} [step] */
      const commit = (step) => {
        const result = runtime.gaia.societyActFor(
          ctx.agentId,
          social.data,
          ctx,
          step,
        );
        forgetSubmission(runtime, ctx.agentId, social.data, result);
        return sourcedOutput(
          runtime,
          ctx,
          name,
          result,
          available,
          (requestId) => runtime.gaia.societyStatus(ctx.agentId, requestId),
        );
      };
      if (data.action === "web.act")
        runtime.assertSafeOutput(ctx, data.actionId);
      if (
        data.action !== "web.act" ||
        runtime.gaia.societyStatus(ctx.agentId, data.requestId) ||
        world.clockState().paused
      )
        return commit();
      const avatar = requireActor(world.db, ctx.agentId).avatar;
      return prepareWebStep(world.db, "avatar:" + avatar, data).then((step) => {
        runtime.assertActive(ctx);
        if (
          !available() ||
          runtime.gaia.boundWorld(ctx.agentId) !== world ||
          !canActInWorld(runtime, ctx)
        )
          throw Error("TOOL_DISABLED");
        return commit(step);
      });
    }
  }
  if (name === "gaia_observe") {
    const options = gaiaObservationSchema.parse(args);
    if (options.focus && !options.detail) options.detail = "l1";
    const observationAccess = () => {
      try {
        runtime.assertActive(ctx);
        return available() && runtime.gaia.boundWorld(ctx.agentId) === world;
      } catch {
        return false;
      }
    };
    /** @param {()=>any} read @param {(source:any)=>any} [page] */
    const deliverPage = (read, page = (source) => source) => {
      const offered = read();
      const result = page(offered);
      if (!result) throw Error("GAIA_TARGET_UNAVAILABLE");
      const expected = JSON.parse(JSON.stringify(result));
      const canRecord = !options.part && presentedSources(expected);
      const { worldId } = world.clockState();
      const record = (/** @type {any} */ page) =>
        recordPresentedResults(runtime, ctx, name, worldId, page);
      const current = () =>
        observationAccess() &&
        JSON.stringify(page(read())) === JSON.stringify(expected);
      const projection =
        options.part && !options.section ? detailPage(result, options) : result;
      // Compare the source before pagination: a removed draft can make room
      // for another row. Only a personal choice may change during delivery.
      const retry = [];
      if (
        !options.part &&
        (options.commissionId ||
          options.commissionAfter ||
          [
            "groups",
            "invitations",
            "appointments",
            "exhibitions",
            "availableActions",
          ].includes(options.section ?? ""))
      ) {
        const business = (/** @type {any} */ source) => {
          const section = options.section;
          const value = section
            ? {
                worldId: source.worldId,
                place: source.place.id,
                [section]: source.society[section],
                availableActions: source.society.availableActions,
              }
            : source;
          return JSON.stringify(value, (key, value) => {
            if (key === "deferred") return;
            if (key === "availableActions")
              return value.filter(
                (/** @type {any} */ d) => !d.action.endsWith(".defer"),
              );
            return value;
          });
        };
        /** @type {any} */
        let refreshed;
        retry.push({
          current() {
            if (!observationAccess()) return false;
            const source = read();
            const latest = page(source);
            if (refreshed)
              return JSON.stringify(latest) === JSON.stringify(refreshed);
            if (
              !latest ||
              JSON.stringify(latest) === JSON.stringify(expected) ||
              business(source) !== business(offered)
            )
              return false;
            refreshed = latest;
            return true;
          },
          render: () => refreshed,
          ...(canRecord && { commit: () => record(refreshed) }),
        });
      }
      runtime.stageToolOutput(ctx, projection, [
        {
          value: projection,
          expected: options.part
            ? JSON.parse(JSON.stringify(projection))
            : expected,
          current,
          ...(canRecord && { commit: () => record(expected) }),
        },
        ...retry,
        ...(!options.part
          ? [
              {
                overflowOnly: true,
                current,
                render: () => detailPage(expected, options),
              },
            ]
          : []),
        { value: { status: "withheld" } },
      ]);
      return projection;
    };
    if (options.wallet || options.walletBefore)
      return deliverPage(() =>
        runtime.gaia.walletFor(ctx.agentId, options.walletBefore),
      );
    if (options.section) {
      const { section, itemAfter, gameAfter } = options;
      const read = () =>
        runtime.gaia.modelObservation(ctx.agentId, ctx, {
          detail: "full",
          section,
          itemAfter,
          gameAfter,
        }).output;
      const page = (/** @type {any} */ view) =>
        societyPage(view, { ...options, section });
      if (section !== "items" || options.part) return deliverPage(read, page);
      const view = read(),
        result = page(view);
      const expected = JSON.stringify(result);
      return offerItemPage(
        runtime,
        ctx,
        view,
        result,
        () => observationAccess() && JSON.stringify(page(read())) === expected,
      );
    }
    if (options.websiteId) {
      const avatar = requireActor(world.db, ctx.agentId).avatar;
      return prepareWebStep(world.db, "avatar:" + avatar, {
        target: options.websiteId,
        room: options.room,
      }).then((step) => {
        if (!step || !observationAccess())
          throw Error("GAIA_TARGET_UNAVAILABLE");
        const { site, page, error } = step;
        return deliverPage(() => {
          if (
            avatar !== requireActor(world.db, ctx.agentId).avatar ||
            !activeVersion(world.db, site.id, site.version)
          )
            return;
          const allowed =
            !world.clockState().paused && canActInWorld(runtime, ctx);
          return {
            website: {
              ...site,
              ...(options.room && { room: options.room }),
              ...(page && { page: allowed ? page : { ...page, actions: [] } }),
              ...(error && { error }),
            },
            availableActions:
              allowed && page
                ? page.actions.map(({ id }) => ({
                    action: "web.act",
                    target: site.id,
                    expectedVersion: site.version,
                    actionId: id,
                    ...(options.room && { room: options.room }),
                  }))
                : [],
          };
        });
      });
    }
    if (options.seriesList || options.seriesId) {
      return deliverPage(() =>
        world.readSnapshot(() =>
          seriesPage(
            {
              db: world.db,
              actor: requireActor(world.db, ctx.agentId),
              paused: world.clockState().paused || !canActInWorld(runtime, ctx),
              eligible: new Set(
                runtime.config.gaia.avatarRoles.filter(
                  (/** @type {string} */ id) =>
                    runtime.gaia.boundWorld(id) === world,
                ),
              ),
              exhibit: {
                runtime,
                bookAccess:
                  ctx.conversation === "@subject" ||
                  ctx.conversation === "@world",
              },
            },
            options,
          ),
        ),
      );
    }
    if (options.groupWorkId) {
      const workId = options.groupWorkId;
      return deliverPage(() =>
        world.readSnapshot(() => {
          const work = groupWork(
            world.db,
            requireActor(world.db, ctx.agentId).avatar,
            workId,
          );
          if (work) {
            const editable =
              !world.clockState().paused && canActInWorld(runtime, ctx);
            return {
              groupWork: work,
              ...(editable &&
                work.content.kind === "template" && {
                  hint: "想另存为自己的私人做法时，去掉 content.kind，其他内容用 template.create 提交。",
                }),
              availableActions: !editable
                ? []
                : [
                    {
                      action: "group.edit",
                      target: work.id,
                      expectedVersion: work.version,
                    },
                  ],
            };
          }
        }),
      );
    }
    if (options.commissionId || options.commissionAfter) {
      const read = () => {
        const rows = runtime.gaia.observeFor(ctx.agentId, ctx).society
          .commissions;
        const index = rows.findIndex(
          (/** @type {any} */ row) =>
            row.id === (options.commissionId ?? options.commissionAfter),
        );
        if (index < 0) return;
        if (options.commissionAfter && !options.commissionId)
          return { society: commissionPage(rows.slice(index + 1), 24, true) };
        const commission = rows[index];
        return {
          commission,
          availableActions:
            world.clockState().paused || !canActInWorld(runtime, ctx)
              ? []
              : commissionDrafts(commission),
        };
      };
      return deliverPage(read);
    }
    if (options.gamePart && !options.gameId && !options.gameDraft)
      throw Error("GAIA_ACTION_INVALID");
    if (options.gameDraft) {
      const id = options.gameDraft;
      const read = () =>
        editGame(world.db, requireActor(world.db, ctx.agentId).avatar, id);
      const draft = read();
      const revision = draft.revision;
      const current = () => {
        try {
          return observationAccess() && read().revision === revision;
        } catch {
          return false;
        }
      };
      const page = gameSection(draft, options.gamePart);
      const result = options.part
        ? jsonPart(page, options, options.part)
        : options.gamePart
          ? page
          : draft;
      runtime.stageToolOutput(ctx, result, [
        ...(options.part || options.gamePart ? [result] : [draft, page]).map(
          (value) => ({
            value,
            expected: JSON.parse(JSON.stringify(value)),
            current,
          }),
        ),
        ...(!options.part
          ? [
              {
                overflowOnly: true,
                current,
                render: () => jsonPart(page, options),
              },
            ]
          : []),
        { value: { status: "withheld" } },
      ]);
      return result;
    }
    const focus = options.focus;
    if (
      options.part &&
      focus &&
      focus !== "society" &&
      options.detail === "l1" &&
      !options.gameId
    ) {
      return deliverPage(() => {
        const out = /** @type {any} */ (
          runtime.gaia.modelObservation(ctx.agentId, ctx, {
            detail: "l1",
            focus,
          }).output
        );
        if (focus === "npc")
          return {
            npcs: out.npcs,
            shops: out.shops,
            reservations: out.reservations,
            pastryDonation: out.pastryDonation,
          };
        if (out[focus] !== undefined) return { [focus]: out[focus] };
      });
    }
    if (options.history) {
      const query = { ...options.history };
      const read = () => runtime.gaia.personalHistory(ctx.agentId, query);
      const page = read();
      // Newer facts can arrive in flight. Recheck the offered window only.
      if (page.events.length) query.beforeSeq = page.events[0].seq + 1;
      return offerSocietyHistory(
        runtime,
        ctx,
        page,
        () =>
          available() &&
          JSON.stringify(read().events) === JSON.stringify(page.events),
      );
    }
    const { view, output } = runtime.gaia.modelObservation(
      ctx.agentId,
      ctx,
      options,
    );
    return offerWorldExperience(
      runtime,
      ctx,
      name,
      view,
      (exhibitions = view.society.exhibitions) => {
        try {
          runtime.assertActive(ctx);
          // Commission rows and their drafts are rechecked independently by societyDelivery.
          return (
            available() &&
            runtime.gaia.sameLocalVisibility(ctx, {
              ...view,
              society: { ...view.society, exhibitions, commissions: [] },
            })
          );
        } catch {
          return false;
        }
      },
      output,
      options.gameId
        ? {
            current: observationAccess,
            part: options.gamePart,
            chunk: options.part,
          }
        : undefined,
    );
  }
  if (name === "gaia_action_status") {
    const { requestId, part } = /** @type {{requestId:string,part?:number}} */ (
      args
    );
    const source = runtime.gaia.serviceStatus(ctx, requestId);
    if (source) return source;
    const outside = runtime.gaia.externalStatus(ctx, requestId);
    if (outside) return outside;
    const created = runtime.gaia.creationStatus(ctx.agentId, requestId);
    if (created)
      return sourcedOutput(runtime, ctx, name, created, available, (id) =>
        runtime.gaia.creationStatus(ctx.agentId, id),
      );
    const social = runtime.gaia.societyStatus(ctx.agentId, requestId);
    if (social) {
      const status = (/** @type {string} */ id) =>
        runtime.gaia.societyStatus(ctx.agentId, id);
      if (part) {
        const selection = social.action === "web.preview" && social.files;
        if (!social.page && !social.draft && !selection)
          throw Error("GAIA_TARGET_UNAVAILABLE");
        const partial = social.draft
          ? receiptPage(social, part)
          : jsonPart(selection ? social : social.page, { requestId }, part);
        runtime.stageToolOutput(ctx, partial, [
          {
            value: partial,
            expected: JSON.parse(JSON.stringify(partial)),
            current: () =>
              available() &&
              JSON.stringify(status(requestId)) === JSON.stringify(social),
          },
          { value: { status: "withheld" } },
        ]);
        return partial;
      }
      return sourcedOutput(runtime, ctx, name, social, available, status);
    }
  }
  const projection =
    name === "gaia_act"
      ? runtime.gaia.actFor(ctx.agentId, args)
      : world.actionStatus(
          ctx.agentId,
          /** @type {{requestId:string}} */ (args).requestId,
        );
  return offerWorldExperience(
    runtime,
    ctx,
    name,
    projection,
    () => available() && currentWorldExperience(runtime, ctx, name, projection),
  );
}

/** @param {import("../core/runtime.mjs").Runtime} runtime @param {{agentId:string}} ctx
 * @param {string} name @param {{requestId:string,eventSeq?:number}} result @param {()=>boolean} available @param {(requestId:string)=>unknown} status */
function sourcedOutput(runtime, ctx, name, result, available, status) {
  const societyFact =
    typeof result.eventSeq === "number"
      ? runtime.gaia.societyEventsFor(ctx.agentId, result.eventSeq - 1, 1)
          .events[0]
      : undefined;
  const projection = societyFact ? { ...result, societyFact } : result;
  return offerWorldExperience(runtime, ctx, name, projection, () => {
    try {
      runtime.assertActive(ctx);
      if (!available()) return false;
      const now = status(result.requestId);
      return (
        !!now &&
        ((!("latest" in result) && !("page" in result)) ||
          JSON.stringify(now) === JSON.stringify(result))
      );
    } catch {
      return false;
    }
  });
}

/** @param {import("../core/runtime.mjs").Runtime} runtime
 * @param {{agentId:string,conversation:string}} ctx @param {any} result
 * @param {()=>boolean} available */
function stageExternalOutput(runtime, ctx, result, available) {
  const receipt = result.externalReceipt;
  if (
    !receipt ||
    receipt.status !== "confirmed" ||
    receipt.stale ||
    !Object.hasOwn(result, "roomId")
  )
    return result;
  const fact = runtime.gaia.societyEventsFor(
    ctx.agentId,
    receipt.eventSeq - 1,
    1,
    ctx,
  ).events[0];
  if (!fact) return { externalReceipt: receipt };
  return offerSocietyHistory(
    runtime,
    ctx,
    {
      ...result,
      worldId: receipt.worldId,
      logicalMs: receipt.logicalMs,
      events: [fact],
    },
    () => {
      try {
        runtime.assertActive(ctx);
        return (
          available() &&
          runtime.gaia.externalStatus(ctx, receipt.requestId)?.stale === false
        );
      } catch {
        return false;
      }
    },
  );
}
