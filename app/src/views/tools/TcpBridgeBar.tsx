// Shell page: serve the chosen ArduPilot port on a local TCP port, so
// u-center (or a radio's configurator) can talk to the GPS behind the
// autopilot. The passthrough opens only while a client is connected.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Network, Square } from "lucide-react";
import { errorText } from "../../lib/actions";
import { deviceKey, deviceLabel, shell, shellTcp, type BridgeStatus, type Device } from "../../lib/shell";
import { definePrefs } from "../../lib/prefs";
import { isolate } from "../../lib/bidi";

const usePrefs = definePrefs("shellTcp", { port: 5500 });

export function TcpBridgeBar({ device, baud, armed }: { device: Device; baud: number; armed: boolean }) {
  const { t } = useTranslation();
  const port = usePrefs((s) => s.port);
  const [portText, setPortText] = useState(String(port));
  const [st, setSt] = useState<BridgeStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = !!st?.running;
  const mine = running && st?.device && deviceKey(st.device) === deviceKey(device);

  useEffect(() => {
    let gone = false;
    const poll = () => void shellTcp.status().then((s) => !gone && setSt(s), () => {});
    poll();
    const id = setInterval(poll, 1000);
    return () => {
      gone = true;
      clearInterval(id);
    };
  }, []);

  const start = async () => {
    const n = Math.round(Number(portText));
    const p = Number.isFinite(n) && n >= 1024 && n <= 65535 ? n : port;
    setPortText(String(p));
    usePrefs.getState().set({ port: p });
    setError(null);
    try {
      await shell.close();
      setSt(await shellTcp.start(device, baud, p));
    } catch (e) {
      setError(errorText(e));
    }
  };
  const stop = async () => {
    await shellTcp.stop().catch(() => {});
    setSt(await shellTcp.status().catch(() => null));
  };

  const ended = st?.last_end ? t(`tools.shell.tcp.end.${st.last_end}`, { defaultValue: t(`tools.shell.ended.${st.last_end}`, { defaultValue: st.last_end }) }) : null;
  return (
    <div className="flex items-center gap-2 px-3 rail-pad-3 py-1.5 text-[11.5px] border-b border-line bg-panel flex-wrap">
      <Network size={13} className="text-muted shrink-0" />
      <span className="text-muted">{t("tools.shell.tcp.title", { port: deviceLabel(device) })}</span>
      {running ? (
        <>
          <span className="num">{st!.listen}</span>
          {st!.device && !mine && <span className="text-warn">{t("tools.shell.tcp.otherPort", { port: deviceLabel(st!.device) })}</span>}
          <span className={st!.client ? "text-ok" : "text-dim"}>
            {st!.client ? t("tools.shell.tcp.client", { client: st!.client }) : t("tools.shell.tcp.waiting")}
          </span>
          {st!.client && (
            <span className="num text-dim">
              ↑{fmtK(st!.to_device)} ↓{fmtK(st!.from_device)}
            </span>
          )}
          {!st!.client && ended && <span className="text-dim">{t("tools.shell.tcp.lastEnd", { reason: ended })}</span>}
          <button className="btn h-6 ms-auto" onClick={() => void stop()}>
            <Square size={10} fill="currentColor" />
            {t("tools.shell.tcp.stop")}
          </button>
        </>
      ) : (
        <>
          <label htmlFor="shell-tcp-port" className="text-dim">
            {t("tools.shell.tcp.port")}
          </label>
          <input id="shell-tcp-port" className="input h-6 w-[70px] num" value={portText} onChange={(e) => setPortText(e.target.value)} />
          <span className="text-dim hidden xl:inline">{t("tools.shell.tcp.help")}</span>
          {error && <span className="text-bad">{error}</span>}
          <button className="btn h-6 ms-auto" disabled={armed} title={armed ? t("tools.shell.armedPort") : undefined} onClick={() => void start()}>
            {t("tools.shell.tcp.start")}
          </button>
        </>
      )}
    </div>
  );
}

function fmtK(n: number) {
  return n < 1024 ? isolate(`${n} B`) : isolate(`${(n / 1024).toFixed(1)} kB`);
}
