import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";
import { ParamSelect, SetupCards } from "./ParamControls";

describe("a list on the Setup pages", () => {
  it("tells the whole name of its choice where the box is too narrow for it", () => {
    const patch = { params: { H_TAIL_TYPE: { name: "H_TAIL_TYPE", value: 4, ptype: 2, index: 0 } }, t: { firmware: "ardupilot" } as never };
    useApp.setState(patch);
    Object.assign(useApp.getInitialState(), patch);
    const options = ["Direct drive, fixed pitch CW", "Direct drive, fixed pitch CCW"].map((label, i) => ({ v: 3 + i, label }));
    const html = renderToStaticMarkup(<SetupCards.Provider value><ParamSelect name="H_TAIL_TYPE" label="Tail type" options={options} /></SetupCards.Provider>);
    expect(html).toMatch(/<select[^>]* title="Direct drive, fixed pitch CCW"/);
  });
});
