// Your position, follow-me and antenna trackers on the Fly map:
//   you:      a blue dot with its accuracy ring and a small course tick;
//   follow:   a dashed leash from you to the vehicle following you, and a
//             ring where it is meant to be;
//   trackers: an antenna icon with a soft beam the way it points.
// Driven by the follow store (a few times a second), not per frame.
import L from "leaflet";
import i18n from "../i18n";
import type { FollowOverview, TrackerView } from "../lib/core";
import { fleetLive, vehicleName } from "../lib/fleet";
import { beamBearing, followingSysid, trackerState, useFollow } from "../lib/follow";
import { destination } from "../lib/geo";
import { isolate } from "../lib/bidi";

const YOU = "#3d8bff";
const ORANGE = "#f97316";

const youIcon = (course: number | null) =>
  L.divIcon({
    className: "",
    html:
      `<div style="position:relative;width:18px;height:18px">` +
      (course !== null
        ? `<div style="position:absolute;left:8px;top:-7px;width:2px;height:9px;background:${YOU};transform-origin:1px 16px;transform:rotate(${course}deg);border-radius:1px"></div>`
        : "") +
      `<div style="position:absolute;inset:2px;border-radius:50%;background:${YOU};border:2.5px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,.45),0 1px 6px rgba(0,0,0,.5)"></div></div>`,
    iconSize: [18, 18],
    iconAnchor: [9, 9],
  });

const trackerIcon = (state: string) =>
  L.divIcon({
    className: "",
    html:
      `<div data-tracker-marker="${state}" style="width:22px;height:22px;border-radius:50%;background:#1c1c1c;border:1.5px solid ${state === "lost" ? "#ef4444" : ORANGE};display:grid;place-items:center;box-shadow:0 1px 6px rgba(0,0,0,.5)">` +
      `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="${ORANGE}" stroke-width="2.2" stroke-linecap="round"><path d="M7 21l5-10 5 10M12 11V8"/><path d="M15 4a5 5 0 0 1 3 3M16.5 1a9 9 0 0 1 5 5"/></svg></div>`,
    iconSize: [22, 22],
    iconAnchor: [11, 11],
  });

/** A thin wedge `half` degrees each side of `bearing`, `len` metres long. */
function wedge(lat: number, lon: number, bearing: number, len: number, half = 7): L.LatLngTuple[] {
  const pts: L.LatLngTuple[] = [[lat, lon]];
  for (let a = -half; a <= half; a += half / 3) {
    const p = destination(lat, lon, bearing + a, len);
    pts.push([p.lat, p.lon]);
  }
  return pts;
}

/** Add the layer to the Fly map; returns the cleanup function. */
export function groundLayer(map: L.Map): () => void {
  const group = L.layerGroup().addTo(map);
  const acc = L.circle([0, 0], { radius: 1, color: YOU, weight: 1, opacity: 0.5, fillColor: YOU, fillOpacity: 0.1, interactive: false });
  const you = L.marker([0, 0], { icon: youIcon(null), keyboard: false, zIndexOffset: 900 });
  const leash = L.polyline([], { color: "#ffffff", weight: 1.5, opacity: 0.85, dashArray: "5 4", interactive: false });
  const spot = L.circleMarker([0, 0], { radius: 9, color: ORANGE, weight: 1.5, dashArray: "3 3", fill: false, interactive: false });
  const trackers = new Map<number, { m: L.Marker; beam: L.Polygon; line: L.Polyline; state: string }>();
  let lastCourse: number | null | undefined;

  const draw = (o: FollowOverview) => {
    const fix = o.ground.fix;
    if (fix) {
      const ll: L.LatLngTuple = [fix.lat, fix.lon];
      you.setLatLng(ll);
      const course = fix.course === null ? null : Math.round(fix.course / 5) * 5;
      if (course !== lastCourse) {
        you.setIcon(youIcon(course));
        lastCourse = course;
      }
      you.options.title = i18n.t("follow.map.you");
      acc.setLatLng(ll).setRadius(Math.max(fix.accuracy ?? (fix.hdop ?? 1) * 2.5, 1));
      if (!group.hasLayer(you)) group.addLayer(acc).addLayer(you);
    } else if (group.hasLayer(you)) {
      group.removeLayer(you).removeLayer(acc);
    }

    // The leash: you, to where the vehicle should be, to the vehicle.
    const sys = followingSysid(o.follow);
    const v = sys === null ? undefined : fleetLive.vehicles.find((x) => x.sysid === sys);
    const tgt = o.follow.target;
    if (fix && v && v.has_position) {
      leash.setLatLngs([
        [fix.lat, fix.lon],
        [v.lat, v.lon],
      ]);
      if (!group.hasLayer(leash)) group.addLayer(leash);
      if (tgt) {
        spot.setLatLng([tgt.lat, tgt.lon]);
        if (!group.hasLayer(spot)) group.addLayer(spot);
      }
    } else {
      group.removeLayer(leash).removeLayer(spot);
    }

    // Trackers.
    const seen = new Set<number>();
    for (const t of o.trackers) {
      if (!t.hasPosition) continue;
      seen.add(t.sysid);
      let e = trackers.get(t.sysid);
      const state = trackerState(t);
      if (!e) {
        e = {
          m: L.marker([t.lat, t.lon], { icon: trackerIcon(state), keyboard: false, zIndexOffset: 800 }).addTo(group),
          beam: L.polygon([], { stroke: false, fillColor: ORANGE, fillOpacity: 0.16, interactive: false }).addTo(group),
          line: L.polyline([], { color: ORANGE, weight: 1.2, opacity: 0.9, dashArray: "2 5", interactive: false }).addTo(group),
          state,
        };
        e.m.on("click", (ev: L.LeafletMouseEvent) => {
          const p = ev.originalEvent;
          useFollow.getState().set({ trackerPop: { sysid: t.sysid, x: p.clientX, y: p.clientY } });
        });
        trackers.set(t.sysid, e);
      }
      e.m.setLatLng([t.lat, t.lon]);
      if (e.state !== state) {
        e.m.setIcon(trackerIcon(state));
        e.state = state;
      }
      e.m.options.title = tooltip(t);
      const target = t.target === null ? undefined : fleetLive.vehicles.find((x) => x.sysid === t.target && x.has_position);
      const b = beamBearing(t, target ?? null);
      const len = Math.min(Math.max(t.distance ?? 300, 150), 3000) * 1.15;
      e.beam.setLatLngs(b === null || state === "lost" ? [] : wedge(t.lat, t.lon, b, len));
      e.line.setLatLngs(target && state === "tracking" ? [[t.lat, t.lon], [target.lat, target.lon]] : []);
    }
    for (const [sys, e] of trackers) {
      if (!seen.has(sys)) {
        group.removeLayer(e.m).removeLayer(e.beam).removeLayer(e.line);
        trackers.delete(sys);
      }
    }
  };

  draw(useFollow.getState().o);
  const unsub = useFollow.subscribe((s, prev) => {
    if (s.o !== prev.o) draw(s.o);
  });
  return () => {
    unsub();
    group.remove();
  };
}

function tooltip(t: TrackerView): string {
  const target = t.target === null ? "—" : vehicleName(t.target);
  const az = t.yaw === null ? "—" : isolate(`${Math.round(t.yaw)}°`);
  const el = t.pitch === null ? "—" : isolate(`${Math.round(t.pitch)}°`);
  return i18n.t("follow.map.tracker", { id: t.sysid, target, az, el });
}
