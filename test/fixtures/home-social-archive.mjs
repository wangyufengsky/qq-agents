import { randomUUID } from "node:crypto";

// Archived rows are fixtures of the old storage format, with no live writer.
export function seedArchivedVisit(
  runtime,
  {
    hostId = "agent-0",
    guestId = "agent-1",
    at = runtime.now(),
    expires = at + 86_400_000,
  } = {},
) {
  const host = runtime.home.generation(hostId);
  const guest = runtime.home.generation(guestId);
  const db = runtime.gaia.layoutDatabase();
  const id = randomUUID();
  const invitation = randomUUID();
  const room = "room:" + host;
  const addInvitation = (key, status, end) => {
    db.prepare(
      `
      INSERT INTO habitat_social_invitations
        (id,host_agent_id,host_generation,guest_agent_id,guest_generation,initiator_generation,
         recipient_generation,room_id,purpose,audience,requested_scope,status,policy_revision,created_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?,'合成邀请','[]','{"scope":["layout"]}',?,1,?,?)
    `,
    ).run(
      key,
      hostId,
      host,
      guestId,
      guest,
      host,
      guest,
      room,
      status,
      at,
      end,
    );
  };
  addInvitation(invitation, "accepted", expires);
  db.prepare(
    `
    INSERT INTO habitat_social_visits
      (id,invitation_id,host_agent_id,host_generation,guest_agent_id,guest_generation,room_id,
       pair_key,status,policy_revision,started_at,expires_at)
    VALUES(?,?,?,?,?,?,?,?,'active',1,?,?)
  `,
  ).run(id, invitation, hostId, host, guestId, guest, room, id, at, expires);
  let sequence = 0;
  const append = (
    body,
    { hidden = null, retracted = null, cleared = null } = {},
  ) => {
    const message = randomUUID();
    db.prepare(
      `
      INSERT INTO habitat_social_messages
        (id,visit_id,author_agent_id,author_generation,sequence,body,source_labels,
         audience,created_at,hidden_at,retracted_at,body_cleared_at)
      VALUES(?,?,?,?,?,?,'[]','[]',?,?,?,?)
    `,
    ).run(
      message,
      id,
      hostId,
      host,
      ++sequence,
      body,
      at,
      hidden,
      retracted,
      cleared,
    );
    return message;
  };
  const seedWork = () => {
    const pending = randomUUID(),
      window = randomUUID(),
      turn = randomUUID();
    addInvitation(pending, "pending", expires);
    db.prepare(
      `
      INSERT INTO habitat_social_windows
        (id,visit_id,proposer_generation,status,terms_revision,terms,effective_limits,
         policy_revision,created_at,expires_at,deadline)
      VALUES(?,?,?,'active','1','{}','{}',1,?,?,?)
    `,
    ).run(window, id, host, at, expires, expires);
    db.prepare(
      `
      INSERT INTO habitat_social_turns
        (id,visit_id,window_id,target_kind,target_id,target_host_generation,target_guest_generation,
         actor_generation,mode,status,epoch,fence,policy_revision,config_revision,created_at)
      VALUES(?,?,?,'visit',?,?,?,?,'window','queued',0,0,1,'fixture',?)
    `,
    ).run(turn, id, window, id, host, guest, host, at);
    db.prepare(
      `
      INSERT INTO habitat_social_dispatches
        (id,dedupe_key,turn_id,visit_id,window_id,actor_generation,target_kind,target_id,
         target_host_generation,target_guest_generation,mode,status,epoch,fence,not_before,deadline,created_at)
      VALUES(?,?,?,?,?,?,'visit',?,?,?,'window','pending',0,0,?,?,?)
    `,
    ).run(
      randomUUID(),
      "fixture-dispatch",
      turn,
      id,
      window,
      host,
      id,
      host,
      guest,
      at,
      expires,
      at,
    );
    db.prepare(
      `
      INSERT INTO habitat_social_outbox
        (id,dedupe_key,entity_id,type,status,epoch,fence,created_at)
      VALUES(?,'fixture-outbox',?,'invitation','pending',0,0,?)
    `,
    ).run(randomUUID(), pending, at);
    return { pending, window };
  };
  return { id, invitation, db, host, guest, append, seedWork };
}
