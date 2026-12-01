// @ts-check

export const creationExtensionSchema = `
CREATE TABLE creation_space_proposals(
 id TEXT PRIMARY KEY, pack_id TEXT NOT NULL, pack_version INTEGER NOT NULL,
 space_key TEXT NOT NULL, pack_digest TEXT NOT NULL,
 place_id TEXT NOT NULL REFERENCES places, proposer TEXT NOT NULL REFERENCES avatars(entity_id),
 status TEXT NOT NULL CHECK(status IN ('open','adopted','rejected','withdrawn','expired','conflicted')),
 due_ms INTEGER NOT NULL, version INTEGER NOT NULL, root_seq INTEGER NOT NULL REFERENCES events
);
CREATE INDEX creation_proposals_due ON creation_space_proposals(status,due_ms,id);
CREATE TABLE creation_space_electors(
 proposal TEXT NOT NULL REFERENCES creation_space_proposals,
 avatar TEXT NOT NULL REFERENCES avatars(entity_id),
 vote TEXT CHECK(vote IN ('yes','no')), PRIMARY KEY(proposal,avatar)
);
CREATE TABLE creation_spaces(
 place_id TEXT PRIMARY KEY REFERENCES places, pack_id TEXT NOT NULL,
 pack_version INTEGER NOT NULL, space_key TEXT NOT NULL, pack_digest TEXT NOT NULL,
 label TEXT NOT NULL, entry_place_id TEXT NOT NULL REFERENCES places,
 event_seq INTEGER NOT NULL REFERENCES events, UNIQUE(pack_id,pack_version,space_key)
);
CREATE TABLE creation_activity_origins(
 activity_id TEXT PRIMARY KEY REFERENCES society_activities(id),
 pack_id TEXT NOT NULL, pack_version INTEGER NOT NULL, activity_key TEXT NOT NULL,
 pack_digest TEXT NOT NULL
);
CREATE TABLE creation_external_facts(
 source_hash TEXT PRIMARY KEY, event_seq INTEGER NOT NULL UNIQUE REFERENCES events,
 room_id TEXT NOT NULL
);
`;
