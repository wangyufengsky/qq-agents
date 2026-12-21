// @ts-check
import { teaGathering } from "./pavilion-tea.mjs";
import {
  deny,
  expected,
  fact,
  local,
  outputId,
  requireRecipient,
} from "./society-state.mjs";
import { createSocietyItem } from "./society-items.mjs";

/** @param {any} activity @param {number} now */
const live = (activity, now) =>
  ["open", "active"].includes(activity.status) && activity.due_ms > now;

/** @param {import("./society-state.mjs").State} ctx @param {string} place */
export function activityPlaceOccupied(ctx, place) {
  return Boolean(
    ctx.db
      .prepare(
        "SELECT 1 FROM society_activities WHERE place_id=? AND status IN ('open','active') AND due_ms>?",
      )
      .get(place, ctx.now),
  );
}

/** @param {any} db @param {string} id */
function activityRow(db, id) {
  return db.prepare("SELECT * FROM society_activities WHERE id=?").get(id);
}

/** @param {any} db @param {string} activity @param {string} avatar */
function member(db, activity, avatar) {
  return db
    .prepare(
      "SELECT status FROM society_activity_members WHERE activity=? AND avatar=?",
    )
    .get(activity, avatar)?.status;
}

/** @param {any} db @param {string} activity @returns {string[]} */
function joined(db, activity) {
  return db
    .prepare(
      `
    SELECT m.avatar FROM society_activity_members m JOIN avatars a ON a.entity_id=m.avatar
    WHERE activity=? AND status='joined' AND a.agent_id NOT LIKE 'retired:%'
    ORDER BY m.avatar
  `,
    )
    .all(activity)
    .map((/** @type {{avatar:string}} */ { avatar }) => avatar);
}

/** @param {any} db @param {string} activity @param {string} avatar */
function invitation(db, activity, avatar) {
  return db
    .prepare(
      "SELECT * FROM society_activity_invites WHERE activity=? AND recipient=?",
    )
    .get(activity, avatar);
}

/** @param {any} db @param {any} activity @param {string} avatar */
function maySee(db, activity, avatar) {
  return (
    activity.access === "public" ||
    activity.owner === avatar ||
    member(db, activity.id, avatar) === "joined" ||
    invitation(db, activity.id, avatar)?.status === "pending"
  );
}

/** @param {import("./society-state.mjs").State} ctx @param {any} activity @param {string} type @param {string[]} members @param {Record<string,unknown>} [payload] @param {boolean} [privateFact] */
function event(ctx, activity, type, members, payload, privateFact = false) {
  return fact(ctx, `society.activity.${type}`, {
    target: activity.id,
    root: activity.root_seq,
    members,
    payload,
    publicPlace:
      !privateFact && activity.access === "public" ? activity.place_id : null,
  });
}

/** @param {import("./society-state.mjs").Context} ctx @param {{id:string}} activity */
function seats(ctx, activity) {
  return joined(ctx.db, activity.id).length;
}

/** @param {import("./society-state.mjs").Context} ctx @param {any} activity */
function addMember(ctx, activity) {
  const actor = ctx.actor.avatar;
  if (member(ctx.db, activity.id, actor) === "joined")
    deny("GAIA_SOCIETY_CONFLICT");
  if (seats(ctx, activity) >= activity.capacity) deny("GAIA_SOCIETY_CAPACITY");
  ctx.db
    .prepare(
      `INSERT INTO society_activity_members VALUES(?,?,'joined')
    ON CONFLICT(activity,avatar) DO UPDATE SET status='joined'`,
    )
    .run(activity.id, actor);
  ctx.db
    .prepare("UPDATE society_activities SET version=version+1 WHERE id=?")
    .run(activity.id);
}

/** @param {import("./society-state.mjs").Context} ctx @param {{kind:string,access:string,capacity:number,durationMs:number,teaBatch?:number}} params */
export function createActivity(
  ctx,
  { kind, access, capacity, durationMs, teaBatch },
) {
  local(ctx, ctx.actor.place);
  const { db } = ctx;
  if (activityPlaceOccupied(ctx, ctx.actor.place))
    deny("GAIA_SOCIETY_CONFLICT");
  // Clear a due activity at this place inside the same write before the unique
  // occupancy constraint arbitrates the new activity.
  const due = db
    .prepare(
      "SELECT * FROM society_activities WHERE place_id=? AND status IN ('open','active') AND due_ms<=?",
    )
    .get(ctx.actor.place, ctx.now);
  if (due) end(ctx, due, "expired");
  const target = outputId("activity");
  const eventSeq = fact(ctx, "society.activity.created", {
    target,
    members: [ctx.actor.avatar],
    publicPlace: access === "public" ? ctx.actor.place : null,
    payload: { kind, capacity, teaBatch },
  });
  db.prepare(
    `INSERT INTO society_activities(id,place_id,owner,kind,access,capacity,status,due_ms,root_seq)
    VALUES(?,?,?,?,?,?,'open',?,?)`,
  ).run(
    target,
    ctx.actor.place,
    ctx.actor.avatar,
    kind,
    access,
    capacity,
    ctx.now + durationMs,
    eventSeq,
  );
  db.prepare("INSERT INTO society_activity_members VALUES(?,?,'joined')").run(
    target,
    ctx.actor.avatar,
  );
  return { target, eventSeq, version: 1 };
}

/** @param {import("./society-state.mjs").Context} ctx @param {string} target */
export function pendingInvitation(ctx, target) {
  const { db, actor } = ctx;
  const invite = db
    .prepare(
      "SELECT * FROM society_activity_invites WHERE id=? AND recipient=?",
    )
    .get(target, actor.avatar);
  if (!invite) deny();
  const activity = activityRow(db, invite.activity);
  if (!activity || !live(activity, ctx.now) || invite.status !== "pending")
    deny();
  return { invite, activity };
}

/** @param {import("./society-state.mjs").Context} ctx @param {any} args */
function respond(ctx, args) {
  const { db, actor } = ctx;
  const { invite, activity } = pendingInvitation(ctx, args.target);
  expected(invite, args.expectedVersion);
  const accepting = args.decision === "accept";
  if (accepting) {
    local(ctx, activity.place_id);
    addMember(ctx, activity);
  }
  db.prepare(
    "UPDATE society_activity_invites SET status=?,version=version+1 WHERE id=?",
  ).run(accepting ? "accepted" : "declined", invite.id);
  const eventSeq = event(
    ctx,
    activity,
    accepting ? "accepted" : "declined",
    [activity.owner, actor.avatar],
    { invitationId: invite.id },
    true,
  );
  return {
    target: invite.id,
    eventSeq,
    version: invite.version + 1,
    activityId: activity.id,
  };
}

/** @param {import("./society-state.mjs").Context} ctx @param {any} activity @param {string} recipientId */
function invite(ctx, activity, recipientId) {
  const { db, actor } = ctx;
  if (activity.owner !== actor.avatar) deny();
  const recipient = requireRecipient(ctx, recipientId);
  if (
    invitation(db, activity.id, recipient.avatar) ||
    member(db, activity.id, recipient.avatar) === "joined"
  )
    deny("GAIA_SOCIETY_CONFLICT");
  const id = outputId("invitation");
  const eventSeq = event(
    ctx,
    activity,
    "invited",
    [actor.avatar, recipient.avatar],
    { invitationId: id },
    true,
  );
  db.prepare(
    "INSERT INTO society_activity_invites(id,activity,recipient,status,root_seq) VALUES(?,?,?,'pending',?)",
  ).run(id, activity.id, recipient.avatar, eventSeq);
  db.prepare("UPDATE society_activities SET version=version+1 WHERE id=?").run(
    activity.id,
  );
  return {
    target: id,
    eventSeq,
    version: 1,
    activityId: activity.id,
    activityVersion: activity.version + 1,
  };
}

/** @param {import("./society-state.mjs").State} ctx @param {any} activity @param {"completed"|"expired"} status */
function end(ctx, activity, status, canceled = false) {
  const { db } = ctx;
  const contributors =
    /** @type {{avatar:string,agentId:string,room:string}[]} */ (
      db
        .prepare(
          `SELECT DISTINCT c.avatar,a.agent_id AS agentId,a.room_id AS room
    FROM society_contributions c JOIN avatars a ON a.entity_id=c.avatar
    WHERE activity=? ORDER BY c.avatar`,
        )
        .all(activity.id)
    );
  const members = [
    activity.owner,
    ...joined(db, activity.id),
    ...contributors.map(({ avatar }) => avatar),
  ];
  const completed = status === "completed";
  const productive = completed && !canceled && contributors.length >= 2;
  const memorialId =
    productive && activity.access === "public" ? outputId("item") : null;
  const eventSeq = event(
    ctx,
    activity,
    canceled ? "canceled" : status,
    members,
    {
      contributorCount: contributors.length,
      ...(memorialId && { memorialId }),
    },
  );
  if (productive) {
    for (const owner of contributors.filter(
      ({ agentId }) => !agentId.startsWith("retired:"),
    )) {
      createSocietyItem(ctx, {
        itemType: "memento",
        owner,
        originSeq: eventSeq,
      });
    }
    if (memorialId)
      createSocietyItem(ctx, {
        id: memorialId,
        itemType: "memorial",
        place: activity.place_id,
        portable: false,
        originSeq: eventSeq,
      });
  }
  db.prepare(
    "UPDATE society_activities SET status=?,version=version+1,result_seq=? WHERE id=?",
  ).run(status, eventSeq, activity.id);
  const expiredInvites = db
    .prepare(
      `UPDATE society_activity_invites SET status='expired',version=version+1
    WHERE activity=? AND status='pending' RETURNING id,recipient`,
    )
    .all(activity.id);
  for (const { id, recipient } of expiredInvites)
    event(
      ctx,
      activity,
      "invitation-expired",
      [activity.owner, recipient],
      { invitationId: id },
      true,
    );
  return {
    target: activity.id,
    eventSeq,
    version: activity.version + 1,
    ...(memorialId && { outputId: memorialId }),
  };
}

/** @param {import("./society-state.mjs").State} ctx @param {string} id */
export function expireActivity(ctx, id) {
  const row = ctx.db
    .prepare("SELECT * FROM society_activities WHERE id=?")
    .get(id);
  end(ctx, row, "expired");
}

/** @param {import("./society-state.mjs").Context} ctx @param {any} args */
export function activityAction(ctx, args) {
  const { db, actor } = ctx;
  if (args.action === "activity.create") return createActivity(ctx, args);
  if (args.action === "activity.respond") return respond(ctx, args);
  const activity = activityRow(db, args.target);
  if (
    !activity ||
    !live(activity, ctx.now) ||
    !maySee(db, activity, actor.avatar)
  )
    deny();
  if (args.action !== "activity.leave") local(ctx, activity.place_id);
  expected(activity, args.expectedVersion);
  switch (args.action) {
    case "activity.invite":
      return invite(ctx, activity, args.recipient);
    case "activity.join": {
      // An outstanding invitation always requires an explicit response.
      if (
        activity.access !== "public" ||
        invitation(db, activity.id, actor.avatar)?.status === "pending"
      )
        deny();
      addMember(ctx, activity);
      const eventSeq = event(ctx, activity, "joined", [
        activity.owner,
        actor.avatar,
      ]);
      return { target: activity.id, eventSeq, version: activity.version + 1 };
    }
    case "activity.start":
      if (activity.owner !== actor.avatar || activity.status !== "open") deny();
      db.prepare(
        "UPDATE society_activities SET status='active',version=version+1 WHERE id=?",
      ).run(activity.id);
      break;
    case "activity.leave":
      if (
        member(db, activity.id, actor.avatar) !== "joined" ||
        activity.owner === actor.avatar
      )
        deny();
      db.prepare(
        "UPDATE society_activity_members SET status='left' WHERE activity=? AND avatar=?",
      ).run(activity.id, actor.avatar);
      db.prepare(
        "UPDATE society_activities SET version=version+1 WHERE id=?",
      ).run(activity.id);
      break;
    case "activity.contribute": {
      if (
        member(db, activity.id, actor.avatar) !== "joined" ||
        activity.status !== "active"
      )
        deny();
      if (
        db
          .prepare(
            "SELECT 1 FROM society_contributions WHERE activity=? AND avatar=? AND contribution=?",
          )
          .get(activity.id, actor.avatar, args.contribution)
      )
        deny("GAIA_SOCIETY_CONFLICT");
      const eventSeq = event(
        ctx,
        activity,
        "contributed",
        joined(db, activity.id),
        { contribution: args.contribution },
      );
      db.prepare("INSERT INTO society_contributions VALUES(?,?,?,?)").run(
        activity.id,
        actor.avatar,
        args.contribution,
        eventSeq,
      );
      db.prepare(
        "UPDATE society_activities SET version=version+1 WHERE id=?",
      ).run(activity.id);
      return { target: activity.id, eventSeq, version: activity.version + 1 };
    }
    case "construct.cancelTea":
      if (!teaGathering(ctx)?.canCancel) return deny();
      return { ...end(ctx, activity, "completed", true), canceled: true };
    case "activity.end":
      if (activity.owner !== actor.avatar || activity.status !== "active")
        deny();
      return end(ctx, activity, "completed");
  }
  const type = args.action === "activity.start" ? "started" : "left";
  const eventSeq = event(ctx, activity, type, [
    actor.avatar,
    activity.owner,
    ...joined(db, activity.id),
  ]);
  return { target: activity.id, eventSeq, version: activity.version + 1 };
}

/** @param {import("./society-state.mjs").Context} ctx @param {string} id */
export function openingView(ctx, id) {
  const row = activityRow(ctx.db, id);
  if (row?.place_id === ctx.actor.place && row.access === "public")
    return {
      id,
      status: row.status,
      resultSeq: row.result_seq,
      capacity: row.capacity,
      joined: seats(ctx, row),
    };
}

/** @param {import("./society-state.mjs").Context} ctx */
export function activityView(ctx) {
  const { db, actor, now } = ctx;
  const activities = db
    .prepare(
      "SELECT * FROM society_activities WHERE place_id=? AND due_ms>? AND status IN ('open','active')",
    )
    .all(actor.place, now)
    .filter(
      (/** @type {any} */ entry) =>
        actor.publicPlace && maySee(db, entry, actor.avatar),
    )
    .map(
      (
        /** @type {{id:string,kind:string,access:string,capacity:number,version:number,status:string,due_ms:number,owner:string}} */ {
          id,
          kind,
          access,
          capacity,
          version,
          status,
          due_ms,
          owner,
        },
      ) => ({
        id,
        kind,
        access,
        capacity,
        version,
        status,
        dueMs: due_ms,
        occupied: seats(ctx, { id }),
        owner: owner === actor.avatar,
        joined: member(db, id, actor.avatar) === "joined",
      }),
    );
  const invitations = db
    .prepare(
      `SELECT i.id,i.version,a.id AS activityId,a.kind,a.place_id AS placeId,a.due_ms AS dueMs
    FROM society_activity_invites i JOIN society_activities a ON a.id=i.activity
    WHERE recipient=? AND i.status='pending' AND a.due_ms>? ORDER BY a.due_ms,i.id LIMIT 20`,
    )
    .all(actor.avatar, now)
    .map(
      (
        /** @type {{id:string,version:number,activityId:string,kind:string,placeId:string,dueMs:number}} */ entry,
      ) => {
        const here = activities.find(
          (/** @type {{id:string}} */ a) => a.id === entry.activityId,
        );
        const full = here && here.occupied >= here.capacity;
        return {
          ...entry,
          canAccept: !!here && !full,
          ...(full && { full: true }),
          ...(ctx.deferred?.get(entry.id) === entry.version && {
            deferred: true,
          }),
        };
      },
    );
  return { activities, invitations };
}
