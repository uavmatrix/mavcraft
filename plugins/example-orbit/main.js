// Orbit here (example): orbit the shown drone around where it is now, 30 m
// out, for a minute, then hold. Everything goes through mavcraft.flight: the
// gate checks the drone, the pilot's grant and limits, the supervisor flies
// it, and the pilot can take over at any time.
const mc = window.mavcraft;
const S = {
  en: { go: "Orbit here", stop: "Stop", none: "No drone", read: "{name}: not allowed (grant it on the plugin's page)", ready: "{name}: ready", cannot: "{name}: can't orbit now", job: "Job {id}: {status}", refused: "Refused: {why}" },
  nb: { go: "Sirkle her", stop: "Stopp", none: "Ingen drone", read: "{name}: ikke tillatt (gi tilgang på tilleggets side)", ready: "{name}: klar", cannot: "{name}: kan ikke sirkle nå", job: "Jobb {id}: {status}", refused: "Avvist: {why}" },
  de: { go: "Hier kreisen", stop: "Stopp", none: "Keine Drohne", read: "{name}: nicht erlaubt (auf der Plugin-Seite freigeben)", ready: "{name}: bereit", cannot: "{name}: kann jetzt nicht kreisen", job: "Auftrag {id}: {status}", refused: "Abgelehnt: {why}" },
};
const $ = (id) => document.getElementById(id);
let shown = null;
let job = null;

function say(key, vars) {
  return mc.t(S, key, vars);
}

async function refresh() {
  $("go").textContent = say("go");
  $("stop").textContent = say("stop");
  if (!shown) {
    $("who").textContent = say("none");
    $("go").disabled = true;
    return;
  }
  const fleet = await mc.flight.vehicles().catch(() => null);
  const v = fleet && fleet.vehicles.find((x) => x.sysid === shown.sysid);
  const name = shown.name;
  const may = !!v && v.level !== "read";
  // Not on the ground, and never on an ArduPilot copter, which has no orbit command.
  const can = may && v.intents_now.includes("orbit");
  $("who").textContent = say(can ? "ready" : may ? "cannot" : "read", { name });
  $("go").disabled = !can || !!(job && (job.status === "running" || job.status === "awaiting_approval"));
}

mc.ready.then(() => {
  mc.telemetry.subscribe(["lat", "lon", "alt_rel"], (u) => {
    const changed = (u.vehicle && u.vehicle.sysid) !== (shown && shown.sysid);
    shown = u.vehicle ? { sysid: u.vehicle.sysid, name: u.vehicle.name, lat: u.values.lat, lon: u.values.lon, alt: u.values.alt_rel } : null;
    if (changed) refresh();
  });
  mc.on("job", (j) => {
    if (!job || j.id !== job.id) return;
    job = j;
    $("status").textContent = say("job", { id: j.id, status: j.status });
    $("stop").disabled = !(j.status === "running" || j.status === "awaiting_approval");
    refresh();
  });
  mc.on("lang", refresh);
  setInterval(refresh, 5000);
  refresh();
});

$("go").addEventListener("click", async () => {
  if (!shown || typeof shown.lat !== "number") return;
  const alt = Math.max(10, Math.round(shown.alt || 0));
  const r = await mc.flight.run({
    purpose: "Orbit here",
    vehicles: [shown.sysid],
    steps: [
      { do: { intent: "orbit", lat: shown.lat, lon: shown.lon, radius_m: 30, alt_m: alt }, then_wait_s: 60 },
      { do: { intent: "hold" } },
    ],
  });
  if (r.ok) {
    job = r.job;
    $("status").textContent = say("job", { id: job.id, status: job.status });
    $("stop").disabled = false;
  } else {
    $("status").textContent = say("refused", { why: r.refused.refusals.map((x) => x.message).join("; ") });
  }
  refresh();
});

$("stop").addEventListener("click", () => {
  if (job) mc.flight.abort(job.id);
});
