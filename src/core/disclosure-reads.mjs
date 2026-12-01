// @ts-check

/** Every source stays in the set. A direct read always takes precedence over
 * an ID that was only cited by a cognition shown to this session.
 * @extends {Set<string>}
 */
export class DisclosureReads extends Set {
  /** @type {Map<string,string[]>} */
  cognitionCitations = new Map();

  /** @param {Iterable<string>} [ids] @param {[string,string[]][]} [citations] */
  constructor(ids = [], citations = []) {
    super();
    for (const id of ids) super.add(id);
    for (const [id, owners] of citations) {
      if (
        this.has(id) &&
        Array.isArray(owners) &&
        owners.length &&
        owners.every((owner) => typeof owner === "string")
      )
        this.cognitionCitations.set(id, [...owners]);
    }
  }

  /** @param {string} id */
  add(id) {
    this.cognitionCitations.delete(id);
    return super.add(id);
  }

  /** @param {string} id @param {string} owner */
  addCitation(id, owner) {
    if (!this.has(id)) {
      super.add(id);
      this.cognitionCitations.set(id, [owner]);
    } else {
      const owners = this.cognitionCitations.get(id);
      if (owners && !owners.includes(owner)) owners.push(owner);
    }
  }

  /** A second context may have opened the actual record since this one read
   * the citation. Saving an older citation must preserve that direct read.
   * @param {string[]} ids @param {[string,string[]][]} citations
   */
  preserveDirectReads(ids, citations) {
    if (!this.cognitionCitations.size) return;
    const stored = new Map(citations);
    for (const id of ids) {
      const owners = stored.get(id);
      if (owners?.length) {
        for (const owner of owners) this.addCitation(id, owner);
      } else this.add(id);
    }
  }

  /** @param {string} id */
  delete(id) {
    this.cognitionCitations.delete(id);
    return super.delete(id);
  }

  clear() {
    this.cognitionCitations.clear();
    super.clear();
  }
}

/** @param {Set<string>} reads @param {string} id @param {string} owner */
export function recordCognitionCitation(reads, id, owner) {
  if (owner.startsWith("cognition:") && reads instanceof DisclosureReads)
    reads.addCitation(id, owner);
  else reads.add(id);
}
