// The assistant's flight-log and app-log tools. They read files on this
// computer through `aiCore` (read-only shell commands: the log library,
// ai_log_digest / ai_log_query in src-tauri/src/ai_logs.rs, the app log's
// newest lines). Nothing here can reach a vehicle: downloading a log from a
// vehicle is the user's job, on the Logs page.
//
// A log is named by the model as "latest", "open" (the log open in Log
// review), a file name or a path from list_logs. Only logs in the library or
// the one open in Log review can be read, never any other file.
import { aiCore, type AiLogFile } from "../core";
import type { AiContext, ToolDef, ToolResult } from "./tools";
import { countArg } from "./args";

/** Where log data comes from: the app shell, or a fake in tests. */
export interface LogSource {
  library(): Promise<AiLogFile[]>;
  summary?(path: string): Promise<{ start_utc_us?: number | null; report?: string; worst?: string | null; flight_s?: number; firmware?: string; vehicle?: string; max_alt_m?: number; distance_m?: number } | null>;
  digest(path: string): Promise<unknown>;
  query(path: string, q: Record<string, unknown> & { what: "fields" | "stats" | "window" | "events" | "params" }): Promise<unknown>;
  appLog(limit: number): Promise<string[]>;
}

export const appLogSource: LogSource = {
  library: () => aiCore.logLibrary(),
  summary: async (path) => {
    // The Logs page's summary, without the track (positions stay home).
    const { track: _track, ...rest } = (await aiCore.logSummary(path)) as { track?: unknown } & Record<string, unknown>;
    return rest as Awaited<ReturnType<NonNullable<LogSource["summary"]>>>;
  },
  digest: (path) => aiCore.logDigest(path),
  query: (path, q) => aiCore.logQuery(path, q),
  appLog: (limit) => aiCore.appLog(limit),
};

const obj = (props: Record<string, unknown>, required: string[] = []): ToolDef["input_schema"] => ({ type: "object", properties: props, required, additionalProperties: false });
const LOG = { type: "string", description: 'Which log: "latest" (newest flight log), "open" (the one open in Log review), or a file name / path from list_logs.' };

export const LOG_TOOLS: ToolDef[] = [
  {
    name: "list_logs",
    description:
      "List the flight logs on this computer, newest first: telemetry logs MavCraft recorded (.tlog) and onboard logs downloaded from vehicles (.bin ArduPilot, .ulg PX4), with date, length and, for the newest ones, the automatic report's verdict. Use it when the user asks about a flight, a crash, a failsafe, vibration, tuning or anything that happened in the air.",
    kind: "read",
    needs: "logs",
    input_schema: obj({
      query: { type: "string", description: "Part of the file name, optional." },
      kind: { type: "string", enum: ["any", "tlog", "bin", "ulg"] },
      limit: { type: "integer" },
    }),
  },
  {
    name: "read_log",
    description:
      "Read a whole flight log for a diagnosis: firmware, vehicle, flight time, flight modes over time, every error/failsafe/warning with its meaning (ArduPilot ERR and EV codes decoded), the automatic report (vibration, compass, power, battery, GPS, EKF, motors, errors, logging), vital signs as numbers (height, attitude, throttle, vibration, battery, GPS, EKF test ratios, CPU, RC), how well attitude followed its target, motor outputs, and how the log ended (normal landing, crash, power loss). Always start a log question here; then dig deeper with log_moment, log_values, log_events, log_params.",
    kind: "read",
    needs: "logs",
    input_schema: obj({ log: LOG }, ["log"]),
  },
  {
    name: "log_moment",
    description: "What happened around a moment of a flight (seconds from the log start, as read_log gives them): the mode, armed state, events, and the vital signs sampled across the window. Use it for 'what happened before the crash / the RTL / the failsafe'.",
    kind: "read",
    needs: "logs",
    input_schema: obj({ log: LOG, t: { type: "number" }, before: { type: "number", description: "Seconds before t (default 10)." }, after: { type: "number", description: "Seconds after t (default 5)." } }, ["log", "t"]),
  },
  {
    name: "log_values",
    description:
      "Any logged field between two times: min/max (with times), mean, percentiles and its shape over time. For ArduPilot e.g. VIBE.VibeZ, RCOU.C1, BAT.Volt, ATT.Roll, RATE.R, PIDR.P, XKF4.SV, MAG.MagX, GPS.NSats, CTUN.ThO, ESC.RPM; for PX4 e.g. battery_status.voltage_v, actuator_outputs.output[0]; for .tlog the MAVLink message fields. Use log_fields to find names.",
    kind: "read",
    needs: "logs",
    input_schema: obj(
      {
        log: LOG,
        message: { type: "string", description: "Message name or key, e.g. VIBE, GPS[0], battery_status." },
        field: { type: "string" },
        from: { type: "number", description: "Start time (s), optional." },
        to: { type: "number", description: "End time (s), optional." },
        armed_only: { type: "boolean" },
        points: { type: "integer", description: "Time buckets in the shape (default 24, at most 120)." },
      },
      ["log", "message", "field"],
    ),
  },
  {
    name: "log_fields",
    description: "Find logged messages and fields by part of their name (e.g. 'vibe', 'pid', 'esc', 'rcin', 'mag', 'temp'), with their rate.",
    kind: "read",
    needs: "logs",
    input_schema: obj({ log: LOG, query: { type: "string" } }, ["log", "query"]),
  },
  {
    name: "log_events",
    description: "Every event and text message in a stretch of a log (or the whole log), optionally only those containing some words. read_log leaves out plain INFO texts after the first 40; this has them all.",
    kind: "read",
    needs: "logs",
    input_schema: obj({ log: LOG, from: { type: "number" }, to: { type: "number" }, query: { type: "string" } }, ["log"]),
  },
  {
    name: "log_params",
    description: "Parameters as they were when the log was written (e.g. 'FS_' for failsafes, 'ATC_RAT' for tuning, 'BATT' for battery, 'INS_' for filters).",
    kind: "read",
    needs: "logs",
    input_schema: obj({ log: LOG, query: { type: "string" } }, ["log", "query"]),
  },
  {
    name: "app_log",
    description:
      "MavCraft's own log (this app, not the vehicle): connection attempts and errors, link drops, video decoder errors, parameter and mission transfers, crashes. Use it for 'why won't it connect', 'video froze', 'the app did something odd'. Lines carry the local time.",
    kind: "read",
    needs: "logs",
    input_schema: obj({
      query: { type: "string", description: "Only lines containing this (any case), e.g. 'video', 'link', 'udp', 'param'." },
      problems_only: { type: "boolean", description: "Only WARN and ERROR lines." },
      limit: { type: "integer" },
    }),
  },
];

export const LOG_TOOL_NAMES = new Set(LOG_TOOLS.map((t) => t.name));

const isFlightLog = (f: AiLogFile) => f.kind === "bin" || f.kind === "ulg";

function iso(us: number): string | null {
  if (!us || !Number.isFinite(us)) return null;
  return new Date(us / 1000).toISOString().replace(/\.\d+Z$/, "Z");
}

function row(f: AiLogFile) {
  return {
    name: f.name,
    path: f.path,
    type: f.kind === "tlog" ? "telemetry recorded by MavCraft (.tlog)" : f.kind === "bin" ? "onboard ArduPilot log (.bin)" : "onboard PX4 log (.ulg)",
    // A .tlog's start is when recording began; for a downloaded onboard log the library only knows the
    // file date (download or copy time). The flight's own clock comes from its summary below.
    started: f.kind === "tlog" ? iso(f.start_us || f.modified_us) : null,
    fileDate: iso(f.modified_us),
    lengthS: Math.round(f.duration_s),
    sizeMb: Math.round((f.size / 1e6) * 10) / 10,
  };
}

/** The log the model means, among the ones it may read. */
export function pickLog(raw: unknown, files: AiLogFile[], open: string | null): { path: string; name: string } | { error: string } {
  const q = String(raw ?? "").trim();
  if (!q || q === "latest" || q === "newest" || q === "last") {
    // A downloaded onboard log has the most detail; else the newest telemetry log.
    const f = files.find(isFlightLog) ?? files[0];
    if (!f) return { error: "there are no logs on this computer yet: telemetry is recorded while a vehicle is connected (Logs page > Recording), and onboard logs are downloaded on the Logs page > On the vehicle" };
    return { path: f.path, name: f.name };
  }
  if (q === "open" || q === "review") {
    if (!open) return { error: "no log is open in Log review" };
    return { path: open, name: open.split(/[\\/]/).pop() ?? open };
  }
  if (open && (open === q || open.split(/[\\/]/).pop()?.toLowerCase() === q.toLowerCase())) return { path: open, name: open.split(/[\\/]/).pop() ?? open };
  const lq = q.toLowerCase();
  const f = files.find((x) => x.path === q) ?? files.find((x) => x.name.toLowerCase() === lq) ?? files.find((x) => x.name.toLowerCase().includes(lq));
  if (!f) return { error: `no log called "${q}" in the library; call list_logs` };
  return { path: f.path, name: f.name };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** Run one log tool. Errors become tool errors the model reads, never exceptions. */
export async function runLogTool(name: string, input: Record<string, unknown>, ctx: { share: Pick<AiContext["share"], "logs"> } & Pick<AiContext, "reviewLog">, src: LogSource): Promise<ToolResult> {
  if (!ctx.share.logs) return { content: { error: "the user has not shared logs with the assistant (Assistant > Settings > What it may read)" }, isError: true };
  try {
    if (name === "app_log") {
      const lines = await src.appLog(countArg(input.limit, 400, 2000, 50));
      const q = String(input.query ?? "").trim().toLowerCase();
      const bad = /\b(WARN|ERROR)\b/;
      const hits = lines.filter((l) => (!q || l.toLowerCase().includes(q)) && (!input.problems_only || bad.test(l)));
      return { content: { lines: hits.slice(-120), shown: Math.min(hits.length, 120), matched: hits.length, of: lines.length } };
    }
    const files = await src.library();
    if (name === "list_logs") {
      const q = String(input.query ?? "").trim().toLowerCase();
      const kind = String(input.kind ?? "any");
      const list = files.filter((f) => (kind === "any" || f.kind === kind) && (!q || f.name.toLowerCase().includes(q)));
      const limit = countArg(input.limit, 20, 60);
      const rows: Record<string, unknown>[] = list.slice(0, limit).map(row);
      // The report's verdict for the newest few (cached by the shell).
      if (src.summary) {
        await Promise.all(
          rows.slice(0, 8).map(async (r) => {
            const s = await src.summary!(String(r.path)).catch(() => null);
            if (s?.start_utc_us) r.started = iso(s.start_utc_us);
            if (s) Object.assign(r, { firmware: s.firmware, vehicle: s.vehicle, flightS: s.flight_s !== undefined ? Math.round(s.flight_s) : undefined, report: s.report, worstCheck: s.worst ?? undefined });
          }),
        );
      }
      return {
        content: {
          total: list.length,
          openInLogReview: ctx.reviewLog ?? null,
          logs: rows,
          note: files.length ? "started = when the flight began (null when the log has no GPS clock); fileDate = when the file was written here, for an onboard log the download date. Onboard logs (.bin/.ulg) have far more detail than telemetry logs. A log still on the vehicle must be downloaded first: Logs page > On the vehicle (offer open_page logs)." : "No logs on this computer yet. Onboard logs are downloaded on the Logs page > On the vehicle; telemetry is recorded while connected.",
        },
      };
    }
    const pick = pickLog(input.log, files, ctx.reviewLog ?? null);
    if ("error" in pick) return { content: { error: pick.error }, isError: true };
    const { path } = pick;
    let out: unknown;
    switch (name) {
      case "read_log":
        out = await src.digest(path);
        break;
      case "log_moment":
        out = await src.query(path, { what: "window", t: num(input.t) ?? 0, before: num(input.before), after: num(input.after) });
        break;
      case "log_values":
        out = await src.query(path, { what: "stats", message: String(input.message ?? ""), field: String(input.field ?? ""), t0: num(input.from), t1: num(input.to), armed: !!input.armed_only, points: num(input.points) });
        break;
      case "log_fields":
        out = await src.query(path, { what: "fields", query: String(input.query ?? "") });
        break;
      case "log_events":
        out = await src.query(path, { what: "events", t0: num(input.from), t1: num(input.to), query: String(input.query ?? "") });
        break;
      case "log_params":
        out = await src.query(path, { what: "params", query: String(input.query ?? "") });
        break;
      default:
        return { content: { error: `no tool named ${name}` }, isError: true };
    }
    const err = (out as { error?: string } | null)?.error;
    return { content: { log: pick.name, ...(out as object) }, ...(err ? { isError: true } : {}) };
  } catch (e) {
    const o = (e ?? {}) as { detail?: string; message?: string };
    return { content: { error: `could not read it: ${o.detail ?? o.message ?? String(e)}` }, isError: true };
  }
}
