// Balloon and rocket flights on the Fly map:
//   path:     the predicted path from the vehicle to the ground, dashed cyan;
//   landing:  a target where it should land, with a ring for how sure that is;
//   events:   small markers at the launch, burst or apogee, float and landing;
//   recovery: a dotted line from you to where to go;
//   forecast: the flight from forecast winds, dotted violet, with its landing.
// After the link drops, or after a restart, the last known flight is shown
// from what the app remembered. Driven by the flight store (once a second).
import L from "leaflet";
import type { FlightEvent } from "../lib/core";
import { flightDrawing, useFlight, useFlightPrefs, useLastFlight } from "../lib/flight";
import { useFollow } from "../lib/follow";

const CYAN = "#22d3ee";
const VIOLET = "#a78bfa";

const forecastIcon = () =>
  L.divIcon({
    className: "",
    html: `<div data-flight-forecast-landing style="width:16px;height:16px;display:grid;place-items:center"><svg width="16" height="16" viewBox="0 0 16 16" fill="rgba(10,10,10,.55)" stroke="${VIOLET}" stroke-width="2"><path d="M8 2l6 6-6 6-6-6z"/></svg></div>`,
    iconSize: [16, 16],
    iconAnchor: [8, 8],
  });

const targetIcon = (what: string) =>
  L.divIcon({
    className: "",
    html:
      `<div data-flight-target="${what}" style="width:26px;height:26px;display:grid;place-items:center">` +
      `<svg width="26" height="26" viewBox="0 0 26 26" fill="none" stroke="${what === "landed" ? "#22c55e" : CYAN}" stroke-width="2"><circle cx="13" cy="13" r="10" fill="rgba(10,10,10,.55)"/><circle cx="13" cy="13" r="5"/><path d="M13 1v5M13 20v5M1 13h5M20 13h5"/></svg></div>`,
    iconSize: [26, 26],
    iconAnchor: [13, 13],
  });

const EVENT_GLYPH: Record<FlightEvent["kind"], string> = { launch: "▲", burst: "✶", apogee: "⌃", float: "≈", landing: "▼" };

const eventIcon = (kind: FlightEvent["kind"]) =>
  L.divIcon({
    className: "",
    html: `<div data-flight-event="${kind}" style="width:18px;height:18px;border-radius:50%;background:#1c1c1c;border:1.5px solid #fff;color:#fff;font:600 10px/15px system-ui;text-align:center;box-shadow:0 1px 4px rgba(0,0,0,.5)">${EVENT_GLYPH[kind]}</div>`,
    iconSize: [18, 18],
    iconAnchor: [9, 9],
  });

/** Add the layer to the Fly map; returns the cleanup function. */
export function flightLayer(map: L.Map): () => void {
  const group = L.layerGroup().addTo(map);
  const path = L.polyline([], { color: CYAN, weight: 2, opacity: 0.9, dashArray: "6 5", interactive: false }).addTo(group);
  const ring = L.circle([0, 0], { radius: 1, color: CYAN, weight: 1, opacity: 0.7, fillColor: CYAN, fillOpacity: 0.08, interactive: false });
  const target = L.marker([0, 0], { icon: targetIcon("predicted"), keyboard: false, zIndexOffset: 850 });
  const leash = L.polyline([], { color: "#3d8bff", weight: 1.5, opacity: 0.85, dashArray: "2 6", interactive: false }).addTo(group);
  const events = new Map<string, L.Marker>();
  const fcPath = L.polyline([], { color: VIOLET, weight: 2, opacity: 0.85, dashArray: "1 6", lineCap: "round", interactive: false }).addTo(group);
  const fcLanding = L.marker([0, 0], { icon: forecastIcon(), keyboard: false, zIndexOffset: 800 });
  let what = "";

  const draw = () => {
    const d = flightDrawing(useFlight.getState().view, useLastFlight.getState().flight, useFlightPrefs.getState().showPrediction);
    path.setLatLngs(d.path);
    fcPath.setLatLngs(d.forecast?.path ?? []);
    if (d.forecast) {
      fcLanding.setLatLng([d.forecast.landing.lat, d.forecast.landing.lon]);
      fcLanding.options.title = d.forecast.landing.title;
      fcLanding.getElement()?.setAttribute("title", d.forecast.landing.title);
      if (!group.hasLayer(fcLanding)) group.addLayer(fcLanding);
    } else group.removeLayer(fcLanding);
    if (d.target) {
      target.setLatLng([d.target.lat, d.target.lon]);
      if (what !== d.target.what) {
        target.setIcon(targetIcon(d.target.what));
        what = d.target.what;
      }
      target.options.title = d.target.title;
      target.getElement()?.setAttribute("title", d.target.title);
      if (!group.hasLayer(target)) group.addLayer(target);
      if (d.target.radius > 0) {
        ring.setLatLng([d.target.lat, d.target.lon]).setRadius(d.target.radius);
        if (!group.hasLayer(ring)) group.addLayer(ring);
      } else group.removeLayer(ring);
      const you = useFollow.getState().o.ground.fix;
      leash.setLatLngs(you ? [[you.lat, you.lon], [d.target.lat, d.target.lon]] : []);
    } else {
      group.removeLayer(target).removeLayer(ring);
      leash.setLatLngs([]);
    }
    const seen = new Set<string>();
    for (const e of d.events) {
      seen.add(e.kind);
      let m = events.get(e.kind);
      if (!m) {
        m = L.marker([e.lat, e.lon], { icon: eventIcon(e.kind), keyboard: false, zIndexOffset: 700 }).addTo(group);
        events.set(e.kind, m);
      }
      m.setLatLng([e.lat, e.lon]);
      m.getElement()?.setAttribute("title", e.title);
    }
    for (const [k, m] of events) {
      if (!seen.has(k)) {
        group.removeLayer(m);
        events.delete(k);
      }
    }
  };

  draw();
  const unsubs = [
    useFlight.subscribe((s, p) => s.view !== p.view && draw()),
    useLastFlight.subscribe((s, p) => s.flight !== p.flight && draw()),
    useFlightPrefs.subscribe((s, p) => s.showPrediction !== p.showPrediction && draw()),
  ];
  return () => {
    unsubs.forEach((u) => u());
    group.remove();
  };
}
