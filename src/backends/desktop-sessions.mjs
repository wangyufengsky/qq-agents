// @ts-check

/** Own ephemeral turns and standalone desktop room sessions. */
class DesktopSessionPool {
  /** @param {(session: any, conversation: string) => Promise<void>} dispose */
  constructor(dispose) {
    this.dispose = dispose;
    /** @type {Map<string, any>} */
    this.turns = new Map();
    /** @type {Set<string>} */
    this.retiredRooms = new Set();
  }
  /** @param {{runId:string,roomSessionId?:string}} binding @param {string} toolSignature */
  async acquire({ runId, roomSessionId }, toolSignature) {
    const key = roomSessionId ? "room:" + roomSessionId : "turn:" + runId;
    if (roomSessionId && this.retiredRooms.has(roomSessionId))
      throw Error("SOCIAL_TURN_CLOSED");
    let turn = this.turns.get(key);
    if (turn?.controller || turn?.closing) throw Error("SOCIAL_TURN_CLOSED");
    if (turn && turn.toolSignature !== toolSignature) {
      await this.closeTurn(turn);
      throw Error("SOCIAL_TURN_CLOSED");
    }
    if (!turn) {
      turn = {
        key,
        roomSessionId,
        toolSignature,
        session: null,
        conversation: "@desktop:" + key,
      };
      this.turns.set(key, turn);
    }
    turn.controller = new AbortController();
    turn.done = new Promise((resolve) => {
      turn.finish = resolve;
    });
    return turn;
  }

  /** @param {any} turn @param {boolean} keep */
  async release(turn, keep) {
    turn.controller.abort();
    turn.finish();
    turn.controller = null;
    if (!keep || !turn.roomSessionId || turn.closing)
      await this.closeTurn(turn);
  }

  /** @param {any} turn */
  closeTurn(turn) {
    if (turn.closing) return turn.closing;
    if (turn.roomSessionId) this.retiredRooms.add(turn.roomSessionId);
    turn.controller?.abort();
    turn.closing = (async () => {
      try {
        await turn.done;
        await this.dispose(turn.session, turn.conversation);
      } finally {
        this.turns.delete(turn.key);
      }
    })();
    return turn.closing;
  }

  /** @param {string} [roomSessionId] */
  async close(roomSessionId) {
    if (roomSessionId) this.retiredRooms.add(roomSessionId);
    const results = await Promise.allSettled(
      [...this.turns.values()]
        .filter(
          (turn) => !roomSessionId || turn.roomSessionId === roomSessionId,
        )
        .map((turn) => this.closeTurn(turn)),
    );
    const failure = results.find(({ status }) => status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }
}

/** @param {any} backend @param {(session: any, conversation: string) => Promise<void>} dispose */
export function desktopSessionPool(backend, dispose) {
  return (backend.desktopSessionPool ||= new DesktopSessionPool(dispose));
}

/** @param {any} backend @param {string} [roomSessionId] */
export async function closeDesktopSessions(backend, roomSessionId) {
  await backend.desktopSessionPool?.close(roomSessionId);
}
