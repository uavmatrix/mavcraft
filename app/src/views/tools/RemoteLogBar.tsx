// Logs page, On the vehicle: stream the vehicle's DataFlash log to this
// computer as it flies (ArduPilot's MAVLink log backend). For boards without
// an SD card, or to keep a copy on the ground.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Radio, Square } from "lucide-react";
import { run } from "../../lib/actions";
import { core } from "../../lib/core";
import { refreshLibrary } from "../../lib/logLibrary";
import { guard } from "../../lib/safety";
import { useApp } from "../../lib/store";
import { fmtBytes, tools, type RemoteLogStatus } from "../../lib/tools";

/** LOG_BACKEND_TYPE bit for the MAVLink backend. */
const MAVLINK_BIT = 2;

export function RemoteLogBar() {
  const { t } = useTranslation();
  const backend = useApp((s) => s.params.LOG_BACKEND_TYPE?.value);
  const [st, setSt] = useState<RemoteLogStatus | null>(null);

  useEffect(() => {
    let gone = false;
    const poll = () => void tools.remoteLogStatus().then((s) => !gone && setSt(s), () => {});
    poll();
    const id = setInterval(poll, 1000);
    return () => {
      gone = true;
      clearInterval(id);
    };
  }, []);

  if (backend === undefined && !st?.active) return null;
  const enabled = backend !== undefined && (Math.round(backend) & MAVLINK_BIT) !== 0;
  const name = st?.path.split(/[\\/]/).pop() ?? "";

  const turnOn = () =>
    void guard({ kind: "params", count: 1 }, () => run(core.setParam("LOG_BACKEND_TYPE", Math.round(backend ?? 1) | MAVLINK_BIT), "logLibrary.remote.turnedOn"));
  const start = async () => {
    await run(tools.remoteLogStart());
    setSt(await tools.remoteLogStatus().catch(() => null));
  };
  const stop = async () => {
    const last = await run(tools.remoteLogStop());
    setSt(await tools.remoteLogStatus().catch(() => null));
    if (last) void refreshLibrary();
  };

  return (
    <div className="flex items-center gap-2 px-3 min-h-9 py-1 border-b border-line text-[11.5px] flex-wrap">
      <Radio size={13} className={st?.active ? "text-ok shrink-0" : "text-muted shrink-0"} />
      {st?.active ? (
        <>
          <span className="num truncate max-w-[45%]" title={st.path}>
            {name}
          </span>
          <span className="num text-muted">
            {fmtBytes(st.bytes)} · {fmtBytes(Math.round(st.rate_bps))}/s
          </span>
          {st.missing > 0 && <span className="text-warn">{t("logLibrary.remote.missing", { count: st.missing })}</span>}
          {st.blocks === 0 && <span className="text-dim">{t("logLibrary.remote.waiting")}</span>}
          {st.error && <span className="text-bad">{st.error}</span>}
          <button className="btn h-6 ms-auto" onClick={() => void stop()}>
            <Square size={10} fill="currentColor" />
            {t("logLibrary.remote.stop")}
          </button>
        </>
      ) : enabled ? (
        <>
          <span className="text-muted me-auto">{t("logLibrary.remote.help")}</span>
          <button className="btn h-6" onClick={() => void start()}>
            {t("logLibrary.remote.start")}
          </button>
        </>
      ) : (
        <>
          <span className="text-muted me-auto">{t("logLibrary.remote.needsBackend")}</span>
          <button className="btn h-6" onClick={turnOn}>
            {t("logLibrary.remote.turnOn")}
          </button>
        </>
      )}
    </div>
  );
}
