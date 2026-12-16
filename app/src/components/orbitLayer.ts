// Orbit circles on the Fly map: the one being set up in the Orbit here card,
// and each orbit a vehicle is flying. Both have a handle on the circle that
// drags the radius; on a flying orbit the new radius is asked about, then
// sent. Driven from the map's animation loop, so telemetry never renders React.
import L from "leaflet";
import i18n from "../i18n";
import { fleetLive, useFleet, vehicleColor, type ActiveOrbit } from "../lib/fleet";
import { fmtDist } from "../lib/fleetPlan";
import { adjustOrbit, clampRadius, destination, distBearing, useMapTools } from "../lib/mapTools";

const DRAFT = "#f97316";
/** Where the radius handle sits on the circle (degrees from north). */
const HANDLE_BRG = 90;

const handleIcon = (color: string) =>
  L.divIcon({
    className: "",
    html: `<div class="mvx-orbit-handle" style="--c:${color}"></div>`,
    iconSize: [16, 16],
    iconAnchor: [8, 8],
  });

/** A chevron on top of the circle that shows the direction of flight. */
const arrowIcon = (color: string, cw: boolean) =>
  L.divIcon({
    className: "",
    html: `<svg class="mvx-orbit-arrow" viewBox="0 0 16 16" width="16" height="16" style="transform:rotate(${cw ? 90 : -90}deg)"><path d="M3 12 L8 3 L13 12 L8 9.5 Z" fill="${color}" stroke="#0a0a0a" stroke-width="1"/></svg>`,
    iconSize: [16, 16],
    iconAnchor: [8, 8],
  });

/** One circle with its centre, direction arrow and radius handle. */
class Ring {
  circle: L.Circle;
  centre: L.CircleMarker;
  arrow: L.Marker;
  handle: L.Marker;
  dragging = false;
  private key = "";

  constructor(
    private group: L.LayerGroup,
    private color: string,
    dashed: boolean,
    onDrag: (r: number) => void,
    onDrop: (r: number) => void,
  ) {
    this.circle = L.circle([0, 0], { radius: 1, color, weight: 2, opacity: 0.95, dashArray: dashed ? "7 6" : undefined, fillColor: color, fillOpacity: 0.06, interactive: false });
    this.centre = L.circleMarker([0, 0], { radius: 3, color: "#0a0a0a", weight: 1, fillColor: color, fillOpacity: 1, interactive: false });
    this.arrow = L.marker([0, 0], { icon: arrowIcon(color, true), interactive: false, keyboard: false });
    this.handle = L.marker([0, 0], { icon: handleIcon(color), draggable: true, keyboard: false, zIndexOffset: 600, autoPan: false });
    this.handle.bindTooltip("", { direction: "right", offset: [10, 0], className: "mvx-measure mvx-orbit-tip" });
    const radiusAt = () => {
      const c = this.circle.getLatLng();
      const h = this.handle.getLatLng();
      return clampRadius(distBearing([c.lat, c.lng], [h.lat, h.lng]).dist);
    };
    this.handle.on("dragstart", () => {
      this.dragging = true;
    });
    this.handle.on("drag", () => {
      const r = radiusAt();
      this.circle.setRadius(r);
      this.tip(r, true);
      onDrag(r);
    });
    this.handle.on("dragend", () => {
      this.dragging = false;
      this.key = "";
      onDrop(radiusAt());
    });
  }

  private tip(r: number, dragging: boolean) {
    const t = i18n.t.bind(i18n);
    this.handle.setTooltipContent(`<b>${t("mapMenu.orbitCard.label", { r: fmtDist(r) })}</b>${dragging ? "" : `<br><span>${t("mapMenu.orbitCard.dragRunning")}</span>`}`);
  }

  show(lat: number, lon: number, radius: number, cw: boolean) {
    if (this.dragging) return;
    const key = `${lat},${lon},${radius},${cw}`;
    if (key === this.key) return;
    this.key = key;
    this.circle.setLatLng([lat, lon]).setRadius(radius);
    this.centre.setLatLng([lat, lon]);
    this.arrow.setLatLng(destination(lat, lon, radius, 0)).setIcon(arrowIcon(this.color, cw));
    this.handle.setLatLng(destination(lat, lon, radius, HANDLE_BRG));
    this.tip(radius, false);
    for (const l of [this.circle, this.centre, this.arrow, this.handle]) if (!this.group.hasLayer(l)) this.group.addLayer(l);
  }

  hide() {
    this.key = "";
    for (const l of [this.circle, this.centre, this.arrow, this.handle]) this.group.removeLayer(l);
  }
}

export function orbitLayer(map: L.Map) {
  const group = L.layerGroup().addTo(map);

  // The orbit being set up: dragging sets the card's radius.
  const draft = new Ring(
    group,
    DRAFT,
    true,
    (r) => useMapTools.getState().set({ orbitRadius: r }),
    (r) => useMapTools.getState().set({ orbitRadius: r }),
  );

  // Orbits being flown, by sysid.
  const rings = new Map<number, Ring>();
  const ringFor = (sysid: number) => {
    let ring = rings.get(sysid);
    if (!ring) {
      ring = new Ring(
        group,
        vehicleColor(sysid),
        false,
        () => {},
        (r) => {
          const o = useFleet.getState().orbits[sysid];
          if (!o || r === o.radius) return;
          void adjustOrbit(sysid, r).then((sent) => {
            // Said no (or nothing to send): back to the radius it flies.
            if (!sent) rings.get(sysid)?.show(o.lat, o.lon, o.radius, o.clockwise);
          });
        },
      );
      rings.set(sysid, ring);
    }
    return ring;
  };

  /** Whether an orbit job for this vehicle is still running (the copter flies to the centre first). */
  const running = (sysid: number) =>
    Object.values(useFleet.getState().jobs).some((j) => j.kind === "orbit" && j.rows[sysid] && !["done", "failed", "skipped"].includes(j.rows[sysid].state));

  const frame = () => {
    const s = useMapTools.getState();
    if (s.orbitAt) draft.show(s.orbitAt.lat, s.orbitAt.lon, clampRadius(s.orbitRadius), s.orbitCw);
    else draft.hide();

    const f = useFleet.getState();
    let ended: number[] | null = null;
    for (const [key, o] of Object.entries(f.orbits) as [string, ActiveOrbit][]) {
      const sysid = Number(key);
      const v = fleetLive.vehicles.find((x) => x.sysid === sysid) ?? f.vehicles.find((x) => x.sysid === sysid);
      const flying = v && v.armed && v.mode === o.mode;
      if (flying || running(sysid)) ringFor(sysid).show(o.lat, o.lon, o.radius, o.clockwise);
      else (ended ??= []).push(sysid);
    }
    for (const [sysid, ring] of rings) {
      if (!f.orbits[sysid]) {
        ring.hide();
        rings.delete(sysid);
      }
    }
    // Left its orbit mode (pilot, failsafe, another command): the orbit is over.
    if (ended) {
      const orbits = { ...f.orbits };
      for (const s2 of ended) delete orbits[s2];
      f.set({ orbits });
    }
  };

  return {
    frame,
    remove: () => {
      group.remove();
      rings.clear();
    },
  };
}
