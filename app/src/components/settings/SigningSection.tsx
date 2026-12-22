// Connections drawer → Message signing.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff } from "lucide-react";
import { Row, SectionTitle } from "../ParamControls";
import { run } from "../../lib/actions";
import { isKey, keyFromPassphrase, randomKey, sendKeyToVehicle, useSigning } from "../../lib/signing";
import { useApp } from "../../lib/store";
import { connectTo } from "../../lib/connectTo";

function OnOff({ on, set }: { on: boolean; set: (v: boolean) => void }) {
  const { t } = useTranslation();
  return (
    <div className="seg">
      <button data-on={on} onClick={() => set(true)}>
        {t("common.on")}
      </button>
      <button data-on={!on} onClick={() => set(false)}>
        {t("common.off")}
      </button>
    </div>
  );
}

export function SigningSection() {
  const { t } = useTranslation();
  const sg = useSigning();
  const vehicle = useApp((s) => s.vehicleSeen && !!s.t);
  const armed = useApp((s) => !!s.t?.armed);
  const link = useApp((s) => (s.connected && !s.demo ? s.linkUrl : null));
  const [pass, setPass] = useState("");
  const [show, setShow] = useState(false);
  const valid = isKey(sg.key);
  return (
    <>
      <SectionTitle doc="signing">{t("signing.title")}</SectionTitle>
      <p className="px-3 pb-1 text-[10.5px] text-dim">{t("signing.help")}</p>
      <div className="px-3 py-1.5 border-b border-line/60 flex gap-1.5">
        <input
          className="input flex-1 min-w-0"
          type="password"
          value={pass}
          placeholder={t("signing.passphrasePlaceholder")}
          onChange={(e) => setPass(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && pass && void keyFromPassphrase(pass).then((key) => sg.set({ key }))}
        />
        <button className="btn" disabled={!pass} onClick={() => void keyFromPassphrase(pass).then((key) => sg.set({ key }))}>
          {t("signing.fromPassphrase")}
        </button>
        <button className="btn" onClick={() => sg.set({ key: randomKey() })}>
          {t("signing.random")}
        </button>
      </div>
      <div className="px-3 py-1.5 border-b border-line/60">
        <div className="flex items-center gap-1.5">
          <span className="text-sm w-10">{t("signing.key")}</span>
          <input
            className="input flex-1 min-w-0 num text-[11px]"
            type={show ? "text" : "password"}
            value={sg.key}
            spellCheck={false}
            onChange={(e) => sg.set({ key: e.target.value.trim() })}
          />
          <button className="btn btn-ghost h-6 w-6 p-0" title={t(show ? "signing.hide" : "signing.show")} onClick={() => setShow(!show)}>
            {show ? <EyeOff size={13} /> : <Eye size={13} />}
          </button>
        </div>
        <em className="not-italic text-[10.5px] text-dim">{sg.key && !valid ? t("signing.badKey") : t("signing.keyHelp")}</em>
      </div>
      <div className="px-3 py-1.5 border-b border-line/60 flex gap-1.5">
        <button className="btn flex-1" disabled={!valid || !vehicle || armed} onClick={() => void run(sendKeyToVehicle(sg.key), "signing.sent")}>
          {t("signing.sendKey")}
        </button>
        <button className="btn flex-1" disabled={!vehicle || armed} onClick={() => void run(sendKeyToVehicle(null), "signing.removed")}>
          {t("signing.removeKey")}
        </button>
      </div>
      {!vehicle && <p className="px-3 pt-1 text-[10.5px] text-dim">{t("signing.noVehicle")}</p>}
      <Row label={t("signing.sign")} help={t("signing.applies")}>
        <OnOff on={sg.enabled && valid} set={(v) => sg.set({ enabled: v && valid })} />
      </Row>
      <Row label={t("signing.allowUnsigned")} help={t("signing.allowUnsignedHelp")}>
        <OnOff on={sg.allowUnsigned} set={(v) => sg.set({ allowUnsigned: v })} />
      </Row>
      {link && (
        <div className="px-3 py-2">
          <button className="btn w-full" disabled={armed} onClick={() => void connectTo(link)}>
            {t("signing.reconnect")}
          </button>
        </div>
      )}
    </>
  );
}
