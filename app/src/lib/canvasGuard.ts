/**
 * Leaflet's canvas renderer deletes its drawing context when it leaves a map
 * (a page switch unmounts the Fly or Plan map), but a redraw can still reach
 * it afterwards and throw "Cannot read properties of undefined (reading
 * 'clearRect')". It also keeps the id of the frame it cancelled, so a renderer
 * that is added to a map again never schedules another redraw.
 *
 * `guardCanvas(L.Canvas.prototype)` makes a redraw without a context a no-op
 * and forgets the cancelled frame. Safe to call more than once.
 */
interface CanvasProto {
  _redraw: (this: CanvasLike) => void;
  _destroyContainer: (this: CanvasLike) => void;
  __mvxGuarded?: boolean;
}
interface CanvasLike {
  _ctx?: unknown;
  _redrawRequest?: number | null;
  _redrawBounds?: unknown;
}

export function guardCanvas(target: object) {
  const proto = target as CanvasProto;
  if (proto.__mvxGuarded) return;
  proto.__mvxGuarded = true;
  const redraw = proto._redraw;
  const destroy = proto._destroyContainer;
  proto._redraw = function () {
    if (!this._ctx) {
      this._redrawRequest = null;
      this._redrawBounds = null;
      return;
    }
    redraw.call(this);
  };
  proto._destroyContainer = function () {
    destroy.call(this);
    this._redrawRequest = null;
  };
}
