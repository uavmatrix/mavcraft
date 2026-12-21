// Map drawer › Plugin layers: each map layer of the plugins that run now,
// with an on/off switch. Shown only when a running plugin has one.
import { useTranslation } from "react-i18next";
import { contentName, pluginName, usePlugins } from "../lib/plugins";
import {
  runningLayers,
  showLayer,
  usePluginLayers,
} from "../lib/pluginContent";
import { openPluginPage } from "../lib/pluginNav";
import { Row } from "./ParamControls";
import { Fold } from "./Fold";
import { OnOff } from "./HeadingLegend";

export function PluginLayersSection() {
  const { t } = useTranslation();
  const st = usePlugins((s) => s.state);
  const shown = usePluginLayers((p) => p.shown);
  const layers = runningLayers(st, shown);
  if (!layers.length) return null;
  const on = layers.filter((l) => l.on).length;
  return (
    <Fold
      id="pluginLayers"
      title={t("plugins.content.layers")}
      summary={t("plugins.content.layersOn", { on, count: layers.length })}
      testId="plugin-layers"
    >
      {layers.map((r) => (
        <div key={r.key} data-plugin-layer={r.key}>
          <Row
            label={contentName(r.m, r.l)}
            help={
              <button
                className="underline decoration-dotted"
                onClick={() => void openPluginPage(r.m.id)}
              >
                {pluginName(r.m)}
              </button>
            }
          >
            <OnOff on={r.on} set={(v) => showLayer(r.key, v)} />
          </Row>
        </div>
      ))}
    </Fold>
  );
}
