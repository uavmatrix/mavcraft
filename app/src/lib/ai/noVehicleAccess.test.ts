// The assistant's code may only reach the app shell through `aiCore` (one
// request to the language model provider, the model list and the API key).
// It must never import the vehicle bridge (`core`) or anything that sends to
// the vehicle. This reads the source, so a future edit that wires a tool to
// the vehicle fails here before it can ship.
import { describe, expect, it } from "vitest";

const sources = import.meta.glob(["./*.ts", "!./*.test.ts", "../../components/AssistantDrawer.tsx", "../../components/settings/AiSection.tsx"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;
const shell = import.meta.glob("../../../src-tauri/src/ai.rs", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const files = Object.keys(sources);
const src = (f: string) => sources[f];

/** Modules that send to the vehicle or wrap something that does. */
const FORBIDDEN = ["agentControl", "pluginFlight", "pluginHost", "safety", "actions", "fleet", "fleetMission", "joystick", "missionSync", "calibration", "buttonSend", "vehicleCommands", "flight", "follow", "formation", "simLinks", "shell", "scripts", "dronecan", "tauri-apps"];

describe("the assistant can't reach the flight controller", () => {
  it("checks the assistant's files", () => expect(files.length).toBeGreaterThanOrEqual(10));

  it("imports only aiCore (and types) from the core bridge", () => {
    for (const f of files) {
      const s = src(f);
      for (const m of s.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)"/g)) {
        const [, typeOnly, names, from] = m;
        if (!/\/core$/.test(from)) continue;
        const values = names
          .split(",")
          .map((n) => n.trim())
          .filter((n) => n && !n.startsWith("type ") && !typeOnly);
        for (const v of values) expect([`aiCore`, `inTauri`], `${f} imports ${v} from ${from}`).toContain(v);
      }
      expect(s, `${f} uses core.`).not.toMatch(/\bcore\.[a-zA-Z]/);
      expect(s, `${f} calls invoke`).not.toMatch(/\binvoke\s*[<(]/);
    }
  });

  it("imports nothing that sends to the vehicle", () => {
    for (const f of files) {
      for (const m of src(f).matchAll(/from\s+"([^"]+)"/g)) {
        const mod = m[1].split("/").pop()!;
        expect(FORBIDDEN, `${f} imports ${m[1]}`).not.toContain(mod);
        expect(m[1], `${f} imports ${m[1]}`).not.toMatch(/@tauri-apps/);
      }
    }
  });

  it("lib/mission.ts, which the assistant uses to build rows, is plain helpers", () => {
    const m = Object.values(import.meta.glob("../mission.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0];
    const from = [...m.matchAll(/from\s+"([^"]+)"/g)].map((x) => x[1]);
    expect(from.sort()).toEqual(["./core", "./geo", "./missionCommands"]);
    expect(m).toMatch(/import type \{ MissionItem \} from "\.\/core"/);
    expect(m).not.toMatch(/\bcore\.|invoke\s*[<(]/);
  });

  it("the button rules and output tables the assistant checks buttons with are plain helpers, not senders", () => {
    const raw = import.meta.glob(["../outputs.ts", "../actionButtons.ts", "../panelRequest.ts"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    expect(Object.keys(raw)).toHaveLength(3);
    for (const [f, m] of Object.entries(raw)) {
      expect(m, `${f} talks to the core`).not.toMatch(/\bcore\.[a-zA-Z]|invoke\s*[<(]|@tauri-apps/);
      for (const x of m.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)"/g)) {
        const mod = x[3].split("/").pop()!;
        // safety.ts is imported for its mode lists only (DANGER_MODES, SAFE_MODES), never guard().
        if (mod === "safety") expect(x[2], `${f} imports from safety`).not.toMatch(/\bguard\b/);
        else expect(FORBIDDEN, `${f} imports ${x[3]}`).not.toContain(mod);
      }
    }
  });

  it("the drone directory (names for the assistant) imports nothing, and fleet.ts only lets it show a vehicle", () => {
    const dir = Object.values(import.meta.glob("../fleetDirectory.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0];
    expect(dir).not.toMatch(/^\s*import\s/m);
    expect(dir).not.toMatch(/\bcore\.|invoke\s*[<(]/);
    const fleet = Object.values(import.meta.glob("../fleet.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0];
    // Showing a vehicle is MavCraft's own choice of drone (no MAVLink to a flight controller).
    expect([...fleet.matchAll(/setVehicleShower\(([^)]*)\)/g)].map((m) => m[1])).toEqual(["makeActive"]);
  });

  it("aiCore only calls the provider, the key, and read-only log commands", () => {
    const core = Object.values(import.meta.glob("../core.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0];
    const block = core.slice(core.indexOf("export const aiCore = {"), core.indexOf("};", core.indexOf("export const aiCore = {")));
    const cmds = [...block.matchAll(/invoke<[^>]*>\("([a-z_]+)"/g)].map((m) => m[1]).sort();
    // ai_log_* are in src-tauri/src/ai_logs.rs (log files only); logs_library lists the log folders, review_summary reads one log, diag_recent is the app log.
    expect(cmds).toEqual(["ai_chat", "ai_key_saved", "ai_key_set", "ai_log_digest", "ai_log_query", "ai_models", "diag_recent", "logs_library", "review_summary"]);
  });

  it("the shell side has no vehicle access either", () => {
    const rs = Object.values(shell)[0].split("#[cfg(test)]")[0];
    for (const w of ["mavcraft_core", "mavlink", "Gcs", "AppState", "tauri::State", "set_param", "mavcraft_agent", "mavcraft_mcp", "agent::"]) expect(rs).not.toContain(w);
  });

  it("flying plugins' controls (the Agent MCP's included) are not reachable from the assistant", () => {
    // Flying plugins can fly simulators; the assistant must not be able to
    // change their limits, approve their jobs or call their commands.
    for (const f of files) {
      expect(src(f), f).not.toMatch(/agentControl|plugin_flight_limits|plugin_flight_approve|plugin_flight_stop|useAgentPrefs/);
    }
  });
});
