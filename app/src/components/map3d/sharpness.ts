// Keeps the 3D view smooth on slower computers: when frames come too slowly
// the ground is drawn with fewer pixels and coarser tiles, in two steps down
// to what costs least, and sharp again later when there is room for it.

/** How sharp the ground is drawn, best first: Cesium's screen space error (px; more is coarser). */
const TILE_ERROR = [1.1, 1.35, 1.6];
export const WORST = TILE_ERROR.length - 1;
/** The most device pixels drawn per CSS pixel: more can't be seen and costs four times as much or worse. */
const MAX_RATIO = 2;

/** Frames are judged together over this long (ms), and at least this many of them. */
const LOOK_MS = 2000;
const LOOK_FRAMES = 5;
/** This share of slow frames is too many; a single hitch, as when tiles come in, is not. */
const TOO_MANY = 1 / 3;
/** Smooth this long (ms) before a sharper step is tried again. Doubles each time that turned out too much. */
const RETRY_MS = 20_000;
const RETRY_MAX_MS = 640_000;
/** A step up that is taken back within this long (ms) was too much. */
const TRIAL_MS = 10_000;

export class Sharpness {
  /** 0: the sharpest, up to WORST. */
  level = 0;
  private spent = 0;
  private frames = 0;
  private slow = 0;
  private smoothFor = 0;
  private retry = RETRY_MS;
  private trial = 0;

  /** `slowMs`: a frame that takes longer than this is slow. */
  constructor(private slowMs: number) {}

  /** A frame was drawn, and the next one could start `ms` after it did. */
  frame(ms: number) {
    // The app was in the background, or the computer asleep: one slow frame, no more.
    this.spent += Math.min(ms, 1000);
    this.frames++;
    if (ms > this.slowMs) this.slow++;
    if (this.spent < LOOK_MS || this.frames < LOOK_FRAMES) return;
    const smooth = this.slow < this.frames * TOO_MANY;
    const spent = this.spent;
    this.spent = this.frames = this.slow = 0;
    if (!smooth) {
      this.smoothFor = 0;
      if (this.trial > 0) this.retry = Math.min(RETRY_MAX_MS, this.retry * 2);
      this.trial = 0;
      this.level = Math.min(WORST, this.level + 1);
      return;
    }
    this.trial = Math.max(0, this.trial - spent);
    this.smoothFor += spent;
    if (this.level > 0 && this.smoothFor >= this.retry) {
      this.level--;
      this.smoothFor = 0;
      this.trial = TRIAL_MS;
    }
  }

  get tileError() {
    return TILE_ERROR[this.level];
  }

  /** Part of the screen's own resolution (`ratio` device pixels per CSS pixel) to draw at: all of it at
   *  best, one pixel per CSS pixel at worst. */
  scale(ratio: number): number {
    const best = Math.min(ratio, MAX_RATIO);
    const worst = Math.min(ratio, 1);
    return (best + ((worst - best) * this.level) / WORST) / ratio;
  }
}
