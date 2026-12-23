import { describe, expect, it } from "vitest";
import { ChunkedTrail, type TrailLine, type TrailPoint } from "./trailLine";

/** A stand-in for a Leaflet polyline that counts the full redraws it would do. */
function fakeLine() {
  const own: TrailPoint[] = [];
  const extended: TrailPoint[] = [];
  const line: TrailLine<TrailPoint> & { redraws: number; rebuilds: number; own: TrailPoint[]; extended: typeof extended } = {
    redraws: 0,
    rebuilds: 0,
    own,
    extended,
    getLatLngs: () => own,
    getBounds: () => ({ extend: (p: TrailPoint) => extended.push(p) }),
    setLatLngs: (pts) => {
      line.rebuilds++;
      own.splice(0, own.length, ...pts);
    },
    redraw: () => line.redraws++,
  };
  return line;
}

const pts = (n: number) => Array.from({ length: n }, (_, i) => [59 + i * 1e-5, 10] as TrailPoint);

describe("ChunkedTrail", () => {
  function host() {
    const made: ReturnType<typeof fakeLine>[] = [];
    const dropped: ReturnType<typeof fakeLine>[] = [];
    return {
      made,
      dropped,
      make: (p: TrailPoint[]) => {
        const l = fakeLine();
        l.own.push(...p);
        made.push(l);
        return l;
      },
      drop: (l: ReturnType<typeof fakeLine>) => dropped.push(l),
    };
  }
  /** The trail as drawn: the pieces joined, without their shared end points. */
  const joined = (lines: readonly ReturnType<typeof fakeLine>[]) => lines.flatMap((l, i) => (i ? l.own.slice(1) : l.own));

  it("draws a long trail as pieces that share their end points", () => {
    const h = host();
    const tr = new ChunkedTrail(h, (p: TrailPoint) => p, 100);
    const trail = pts(1000);
    expect(tr.sync(trail)).toBe(1000);
    expect(tr.pieces.length).toBe(11); // 100 + 10 x 99 covers 1090 >= 1000
    expect(tr.pieces.every((l) => l.own.length <= 100)).toBe(true);
    expect(joined(tr.pieces)).toEqual(trail);
  });

  it("redraws only the last piece for new points and starts a new piece when it is full", () => {
    const h = host();
    const tr = new ChunkedTrail(h, (p: TrailPoint) => p, 100);
    const trail = pts(1000);
    tr.sync(trail.slice(0, 150)); // pieces of 100 and 51
    const first = tr.pieces[0];
    expect(tr.sync(trail.slice(0, 160))).toBe(160);
    expect(first.redraws).toBe(0);
    expect(tr.pieces[1].redraws).toBe(1);
    expect(tr.sync(trail.slice(0, 260))).toBe(260);
    expect(first.redraws).toBe(0);
    expect(tr.pieces.every((l) => l.own.length <= 100)).toBe(true);
    expect(joined(tr.pieces)).toEqual(trail.slice(0, 260));
    for (let n = 261; n <= 1000; n++) tr.sync(trail.slice(0, n));
    expect(joined(tr.pieces)).toEqual(trail);
    expect(tr.pieces.every((l) => l.own.length <= 100)).toBe(true);
  });

  it("rebuilds after a trim or a clear and takes the old pieces off", () => {
    const h = host();
    const tr = new ChunkedTrail(h, (p: TrailPoint) => p, 100);
    const trail = pts(500);
    tr.sync(trail);
    const old = [...tr.pieces];
    expect(tr.sync(trail.slice(200))).toBe(300);
    expect(h.dropped).toEqual(old);
    expect(joined(tr.pieces)).toEqual(trail.slice(200));
    expect(tr.sync([])).toBe(0);
    expect(tr.pieces.length).toBe(0);
  });

  it("doesn't go on from another vehicle's trail that is as long or shorter", () => {
    const h = host();
    const tr = new ChunkedTrail(h, (p: TrailPoint) => p, 100);
    for (const n of [3, 5]) {
      tr.sync([[-35.3, 149.1], [-35.3, 149.2], [-35.3, 149.3]]);
      const next = pts(n);
      tr.sync(next);
      expect(joined(tr.pieces)).toEqual(next);
    }
  });
});
