// MAVLink shell: PX4's NSH, or a passthrough to an ArduPilot serial port.
// Output scrolls above; commands go in the field below, with history,
// suggestions and one-click checks.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ClipboardCopy, Eraser, Plug, PlugZap, Square, TriangleAlert } from "lucide-react";
import { errorText } from "../../lib/actions";
import {
  BAUDS,
  deviceKey,
  deviceLabel,
  isPort,
  PX4_COMMANDS,
  PX4_QUICK,
  runs,
  screen,
  shell,
  suggest,
  useShell,
  type Device,
  type DeviceInfo,
  type Line,
} from "../../lib/shell";
import { useApp, useVehicle } from "../../lib/store";
import { Header, NeedVehicle, useHasVehicle } from "./common";
import { TcpBridgeBar } from "./TcpBridgeBar";
import { isolate } from "../../lib/bidi";

const COLOUR_CLASS: Record<string, string> = {
  bad: "text-bad",
  ok: "text-ok",
  warn: "text-warn",
  route: "text-route",
  primary: "text-primary",
  muted: "text-muted",
  dim: "text-dim",
};

const PROMPT = "nsh>";

const ShellLine = memo(
  function ShellLine({ line }: { line: Line; rev: number }) {
    const rs = runs(line);
    if (!rs.length) return <div className="h-[1.5em]" />;
    // NSH's prompt in the accent colour, so commands stand out from output.
    const first = rs[0];
    const prompt = first.colour === "" && first.text.startsWith(PROMPT);
    return (
      <div>
        {prompt && <span className="text-primary font-semibold">{PROMPT}</span>}
        {rs.map((r, i) => {
          const text = i === 0 && prompt ? r.text.slice(PROMPT.length) : r.text;
          const cls = `${COLOUR_CLASS[r.colour] ?? ""}${r.bold ? " font-semibold" : ""}`;
          return cls ? (
            <span key={i} className={cls}>
              {text}
            </span>
          ) : (
            text
          );
        })}
      </div>
    );
  },
  (a, b) => a.line === b.line && a.rev === b.rev,
);

export function ShellPage() {
  const { t } = useTranslation();
  const has = useHasVehicle();
  const sysid = useVehicle((v) => v.sysid, 0);
  const firmware = useVehicle((v) => v.firmware, null);
  const armed = useVehicle((v) => v.armed, false);
  const { devices, device, baud, status, ended, history, rx, tx } = useShell();
  useShell((s) => s.rev); // re-render on output
  const set = useShell((s) => s.set);
  const [error, setError] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [sel, setSel] = useState(-1);
  const [popup, setPopup] = useState(true);
  const [histIdx, setHistIdx] = useState<number | null>(null);
  const pane = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const stuck = useRef(true);

  const px4 = devices.some((i) => i.device.kind === "shell");
  const port = device ? isPort(device) : false;
  const open = status === "open";

  const start = async (d: Device, b: number) => {
    setError(null);
    try {
      await shell.open(d, b);
      field.current?.focus();
    } catch (e) {
      setError(errorText(e));
    }
  };

  // Which ports carry MAVLink comes from SERIALn_PROTOCOL: ask again when those change.
  const protocols = useApp((st) => [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => st.params[`SERIAL${n}_PROTOCOL`]?.value ?? "").join());
  const opened = useRef(0);

  // Find what the vehicle offers; PX4's shell opens by itself (once per
  // vehicle), a port waits for Open because it takes the port from the autopilot.
  useEffect(() => {
    if (!has || !sysid) return;
    let gone = false;
    void shell
      .devices()
      .then((list) => {
        if (gone) return;
        const usable = list.filter((i) => !i.blocked).map((i) => i.device);
        const cur = useShell.getState().device;
        const keep = cur && usable.some((d) => deviceKey(d) === deviceKey(cur));
        const next = keep ? cur : (usable[0] ?? null);
        set({ devices: list, device: next });
        if (next && next.kind === "shell" && opened.current !== sysid && useShell.getState().status === "closed") {
          opened.current = sysid;
          void start(next, 0);
        }
      })
      .catch((e) => setError(errorText(e)));
    return () => {
      gone = true;
    };
  }, [has, sysid, firmware, protocols]); // eslint-disable-line react-hooks/exhaustive-deps

  // Leaving the page or the vehicle closes the session and frees the port.
  useEffect(
    () => () => {
      opened.current = 0;
      void shell.close();
    },
    [has, sysid, firmware],
  );

  // Follow new output unless the operator scrolled up to read.
  useLayoutEffect(() => {
    const el = pane.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  });

  const suggestions = useMemo(() => (px4 && popup ? suggest(input, history, PX4_COMMANDS) : port && popup ? suggest(input, history, []) : []), [input, history, px4, port, popup]);

  if (!has) return <NeedVehicle />;

  const run = async (line: string) => {
    setInput("");
    setSel(-1);
    setHistIdx(null);
    setPopup(true);
    stuck.current = true;
    try {
      await shell.run(line);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const pick = (d: Device) => {
    set({ device: d });
    if (open) void start(d, baud);
  };

  const setBaud = (b: number) => {
    set({ baud: b });
    if (open && device) void start(device, b);
  };

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const k = e.key;
    if (k === "Enter") {
      e.preventDefault();
      if (!open) return;
      void run(sel >= 0 && suggestions[sel] ? suggestions[sel].text : input);
    } else if (k === "Tab") {
      const s = suggestions[Math.max(0, sel)];
      if (s) {
        e.preventDefault();
        setInput(s.from === "command" ? `${s.text} ` : s.text);
        setSel(-1);
      }
    } else if (k === "Escape") {
      setPopup(false);
      setSel(-1);
    } else if ((k === "ArrowUp" || k === "ArrowDown") && suggestions.length) {
      e.preventDefault();
      const n = suggestions.length;
      setSel((s) => (k === "ArrowDown" ? (s + 1) % n : s <= 0 ? n - 1 : s - 1));
    } else if (k === "ArrowUp" || k === "ArrowDown") {
      e.preventDefault();
      if (!history.length) return;
      const i = histIdx ?? history.length;
      const next = k === "ArrowUp" ? Math.max(0, i - 1) : i + 1;
      if (next >= history.length) {
        setHistIdx(null);
        setInput("");
      } else {
        setHistIdx(next);
        setInput(history[next]);
      }
      setPopup(false);
    } else if (e.ctrlKey && (k === "c" || k === "C")) {
      const f = e.currentTarget;
      if (f.selectionStart !== f.selectionEnd) return; // copy the selection
      e.preventDefault();
      setInput("");
      if (open) void shell.interrupt();
    } else if (e.ctrlKey && (k === "l" || k === "L")) {
      e.preventDefault();
      shell.clear();
    }
  };

  const portDevices = devices.filter((i) => i.device.kind !== "serial");
  const serials = devices.filter((i) => i.device.kind === "serial");
  const why = (i: DeviceInfo) => (i.blocked ? t(`tools.shell.blocked.${i.blocked}`) : undefined);
  const prompt = device ? (port ? `${deviceLabel(device)} ›` : `${PROMPT}`) : "›";
  const empty = screen.lines.length <= 1 && !screen.lines[0]?.chars.length;
  const endedText = ended ? t(`tools.shell.ended.${ended}`, { defaultValue: ended }) : null;

  return (
    <div className="rail-full absolute inset-0 flex flex-col">
      <Header title={t("tools.pages.shell")}>
        {px4 ? (
          <span className="inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border border-line bg-raised text-[11.5px]">
            <i className={`w-1.5 h-1.5 rounded-full ${open ? "bg-ok" : status === "opening" ? "bg-warn animate-pulse" : "bg-dim"}`} />
            {t("tools.shell.nsh")}
          </span>
        ) : devices.length > 0 ? (
          <>
            <div className="seg" role="radiogroup" aria-label={t("tools.shell.port")}>
              {portDevices.map((i) => (
                <button
                  key={deviceKey(i.device)}
                  data-on={device && deviceKey(i.device) === deviceKey(device)}
                  disabled={!!i.blocked}
                  title={why(i)}
                  className="disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                  onClick={() => pick(i.device)}
                >
                  {deviceLabel(i.device)}
                </button>
              ))}
            </div>
            <select
              className={`input h-6 text-[11px] ${device?.kind === "serial" ? "border-primary text-fg" : "text-muted"}`}
              value={device?.kind === "serial" ? deviceKey(device) : ""}
              aria-label={t("tools.shell.serialPort")}
              onChange={(e) => {
                const i = serials.find((x) => deviceKey(x.device) === e.target.value);
                if (i && !i.blocked) pick(i.device);
              }}
            >
              <option value="" disabled>
                {t("tools.shell.serialPort")}
              </option>
              {serials.map((i) => (
                <option key={deviceKey(i.device)} value={deviceKey(i.device)} disabled={!!i.blocked}>
                  {deviceLabel(i.device)}
                  {i.blocked ? ` · ${t(`tools.shell.blockedShort.${i.blocked}`)}` : ""}
                </option>
              ))}
            </select>
            <select className="input h-6 text-[11px]" value={baud} aria-label={t("tools.shell.baud")} onChange={(e) => setBaud(Number(e.target.value))}>
              {BAUDS.map((b) => (
                <option key={b} value={b}>
                  {b ? `${b}` : t("tools.shell.baudKeep")}
                </option>
              ))}
            </select>
            {open ? (
              <button className="btn" onClick={() => void shell.close()}>
                <Plug size={13} />
                {t("tools.shell.close")}
              </button>
            ) : (
              <button className="btn btn-primary" disabled={!device || armed || status === "opening"} title={armed ? t("tools.shell.armedPort") : undefined} onClick={() => device && void start(device, baud)}>
                <PlugZap size={13} />
                {t("tools.shell.open")}
              </button>
            )}
          </>
        ) : null}
        <span className="w-px h-4 bg-line mx-0.5" />
        <button className="btn btn-ghost" title={`${t("tools.shell.clear")} (Ctrl+L)`} onClick={() => shell.clear()}>
          <Eraser size={13} />
          {t("tools.shell.clear")}
        </button>
        <button className="btn btn-ghost" onClick={() => void navigator.clipboard?.writeText(screen.plain())}>
          <ClipboardCopy size={13} />
          {t("tools.shell.copyAll")}
        </button>
      </Header>

      {!devices.length && firmware && !error && <p className="p-4 text-sm text-dim">{t("tools.shell.none")}</p>}

      {(armed && px4) || error || endedText ? (
        <div className={`flex items-center gap-2 px-3 rail-pad-3 py-1.5 text-[11.5px] border-b border-line ${error ? "text-bad bg-bad/10" : "text-warn bg-warn/10"}`}>
          <TriangleAlert size={13} className="shrink-0" />
          <span className="flex-1">{error ?? endedText ?? t("tools.shell.armedShell")}</span>
          {!open && device && !port && (
            <button className="btn h-6" onClick={() => void start(device, 0)}>
              {t("tools.shell.reconnect")}
            </button>
          )}
        </div>
      ) : null}

      {port && device && <TcpBridgeBar device={device} baud={baud} armed={armed} />}

      <div
        ref={pane}
        className="flex-1 min-h-0 overflow-auto px-3.5 pe-[calc(var(--under-rail)+0.875rem)] py-3 num text-[12.5px] leading-[1.5] whitespace-pre-wrap break-all select-text bg-[oklch(0.12_0_0)] text-[oklch(0.88_0_0)] cursor-text"
        style={{ fontFamily: "var(--font-mono)" }}
        onScroll={(e) => {
          const el = e.currentTarget;
          stuck.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
        }}
        onMouseUp={() => {
          if (!window.getSelection()?.toString()) field.current?.focus();
        }}
      >
        {empty && device && (
          <div className="text-dim">
            {port ? t("tools.shell.hintPort", { port: deviceLabel(device) }) : t("tools.shell.hintNsh")}
          </div>
        )}
        {screen.lines.map((l) => (
          <ShellLine key={l.id} line={l} rev={l.rev} />
        ))}
      </div>

      <div className="relative border-t border-line bg-panel px-3 rail-pad-3 py-2 flex flex-col gap-1.5">
        {suggestions.length > 0 && (
          <div className="absolute bottom-full start-3 mb-1 w-[min(420px,calc(100%-24px))] bg-panel border border-line rounded-lg shadow-xl p-1 z-20" role="listbox">
            {suggestions.map((s, i) => (
              <button
                key={s.text}
                role="option"
                aria-selected={i === sel}
                className={`w-full flex items-center justify-between gap-3 px-2 py-1 rounded text-start text-[12px] ${i === sel ? "bg-raised" : "hover:bg-raised"}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  void run(s.text);
                }}
              >
                <span className="num truncate">{s.text}</span>
                <span className="text-dim text-[11px] shrink-0">{s.from === "history" ? t("tools.shell.fromHistory") : t(`tools.shell.cmd.${s.text}`)}</span>
              </button>
            ))}
          </div>
        )}
        <label
          className={`flex items-center gap-2 h-[34px] rounded-lg border px-2.5 bg-bg transition-shadow ${
            open ? "border-primary shadow-[0_0_0_3px_var(--primary-soft)]" : "border-line opacity-60"
          }`}
        >
          <span className="num text-primary font-semibold text-[12.5px] shrink-0">{prompt}</span>
          <input
            ref={field}
            className="flex-1 min-w-0 bg-transparent outline-none num text-[12.5px] text-fg"
            value={input}
            disabled={!open}
            spellCheck={false}
            autoComplete="off"
            aria-label={t("tools.shell.command")}
            placeholder={open ? t("tools.shell.placeholder") : t("tools.shell.notOpen")}
            onChange={(e) => {
              setInput(e.target.value);
              setSel(-1);
              setHistIdx(null);
              setPopup(true);
            }}
            onKeyDown={onKey}
            onBlur={() => setSel(-1)}
          />
          {px4 && open && (
            <button type="button" className="btn btn-ghost h-6 px-1.5 text-[11px]" title={t("tools.shell.interrupt")} onClick={() => void shell.interrupt()}>
              <Square size={10} fill="currentColor" />
              <span className="kbd">Ctrl+C</span>
            </button>
          )}
          <span className="kbd">Enter</span>
        </label>
        <div className="flex items-center gap-1.5 flex-wrap min-h-[22px]">
          {px4 &&
            PX4_QUICK.map((q) => (
              <button key={q} disabled={!open} className="num text-[11px] px-2 py-0.5 rounded-[5px] bg-raised border border-line text-muted hover:text-fg hover:border-primary/60 disabled:opacity-40" onClick={() => void run(q)}>
                {q}
              </button>
            ))}
          {port && <span className="text-[11px] text-dim">{t("tools.shell.portNote")}</span>}
          <span className="ms-auto text-[11px] text-dim whitespace-nowrap">
            {t("tools.shell.keys")}
            <span className="num ms-3">
              {t("tools.shell.traffic", { rx: fmtK(rx), tx: fmtK(tx) })}
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}

function fmtK(n: number) {
  return n < 1024 ? isolate(`${n} B`) : isolate(`${(n / 1024).toFixed(1)} kB`);
}
