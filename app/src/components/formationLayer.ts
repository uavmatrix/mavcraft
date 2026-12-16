// Formation flight on the Fly map: thin lines from each leader to its
// wingmen's slots (the shape), and a dashed ring on each slot, in the
// leader's colour so several formations can be told apart. Drawn from the
// slots the core last sent, a couple of times a second, not per frame.
import L from "leaflet";
import type { FormationStatus } from "../lib/core";
import { fleetLive, vehicleColor } from "../lib/fleet";
import { useFormation } from "../lib/formation";

/** Add the layer to the Fly map; returns the cleanup function. */
export function formationLayer(map: L.Map): () => void {
  const group = L.layerGroup().addTo(map);
  const slots = new Map<number, { ring: L.CircleMarker; line: L.Polyline }>();

  const draw = (list: FormationStatus[]) => {
    const keep = new Set<number>();
    for (const s of list) {
      const leader = s.state === "running" ? fleetLive.vehicles.find((v) => v.sysid === s.leader && v.has_position) : undefined;
      if (!leader) continue;
      const color = vehicleColor(leader.sysid);
      for (const w of s.wingmen) {
        if (w.state === "dropped" || !w.target) continue;
        keep.add(w.sysid);
        const at: L.LatLngTuple = [w.target.lat, w.target.lon];
        let m = slots.get(w.sysid);
        if (!m) {
          m = {
            ring: L.circleMarker(at, { radius: 8, color, weight: 1.5, dashArray: "3 3", fill: false, interactive: false }),
            line: L.polyline([], { color, weight: 1, opacity: 0.55, dashArray: "2 5", interactive: false }),
          };
          group.addLayer(m.line).addLayer(m.ring);
          slots.set(w.sysid, m);
        } else {
          // A wingman can move to another formation.
          m.ring.setStyle({ color });
          m.line.setStyle({ color });
        }
        m.ring.setLatLng(at);
        m.line.setLatLngs([[leader.lat, leader.lon], at]);
      }
    }
    for (const [sys, m] of slots) {
      if (keep.has(sys)) continue;
      group.removeLayer(m.ring).removeLayer(m.line);
      slots.delete(sys);
    }
  };

  draw(useFormation.getState().list);
  const unsub = useFormation.subscribe((st, prev) => {
    if (st.list !== prev.list) draw(st.list);
  });
  return () => {
    unsub();
    map.removeLayer(group);
  };
}
