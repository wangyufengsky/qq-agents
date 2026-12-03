// @ts-check

/** @typedef {{id:string,ms:number,paused:boolean}} GardenTime */
/** @typedef {(now:number,sample:boolean)=>GardenTime|null} GardenTimeSource */

/** @type {GardenTimeSource} */
const wallTime = (now) => ({ id: "wall", ms: now, paused: false });

export class GardenClock {
  /** @param {number} elapsed @param {number} speed @param {GardenTimeSource} [source] */
  constructor(elapsed, speed, source = wallTime) {
    this.elapsed = elapsed;
    this.speed = speed;
    this.source = source;
    /** @type {GardenTime | null} */
    this.last = null;
    this.active = false;
  }

  /** @param {number} now @param {GardenTime|null} [point] */
  running(now, point = this.source(now, false)) {
    return Boolean(
      this.active &&
      point &&
      !point.paused &&
      (this.last?.id !== point.id || point.ms >= this.last.ms),
    );
  }

  /** @param {number} now @param {GardenTime|null} [point] */
  elapsedAt(now, point = this.source(now, false)) {
    return this.last && point && this.last.id === point.id
      ? this.elapsed + Math.max(0, point.ms - this.last.ms) * this.speed
      : this.elapsed;
  }

  /** @param {number} now @param {GardenTime|null} [point] */
  advance(now, point = this.source(now, false)) {
    if (!this.active || !point) {
      this.last = null;
      return;
    }
    if (this.last?.id === point.id && point.ms < this.last.ms) return;
    // Gaia already removes paused wall time. Settle any eligible tail before
    // the pause without treating the whole interval as inactive.
    this.elapsed = this.elapsedAt(now, point);
    this.last = point;
  }

  /** @param {number} now @param {boolean} active @param {GardenTime|null} [point] */
  setRunning(now, active, point = this.source(now, false)) {
    this.advance(now, point);
    this.active = active;
    if (!active) this.last = null;
    else if (!this.last) this.last = point;
  }
}
