// The diagram's legend says what stands on its motors: a letter and an output for ArduPilot, PX4's motor number alone for PX4.
// It once promised PX4 users the output, which can be another number.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../../i18n";
import type { MotorPos } from "../../lib/calibration";
import { FrameDiagram, FrameLegend } from "./FrameDiagram";

const quad: MotorPos[] = [45, 225, 315, 135].map((angle, i) => ({ out: i + 5, test: i + 1, angle, cw: i > 1 }));
const labels = (html: string) => [...html.matchAll(/<text[^>]*>([^<]+)<\/text>/g)].map((m) => m[1]);

describe("the frame diagram's legend", () => {
  it("explains the letter and the output of an ArduPilot motor", () => {
    expect(labels(renderToStaticMarkup(<FrameDiagram layout={quad} />))).toEqual(expect.arrayContaining(["A", "5"]));
    expect(renderToStaticMarkup(<FrameLegend />)).toContain("Letter = test order, number = output");
  });

  it("says that PX4's number is the motor, not the output", () => {
    const shown = labels(renderToStaticMarkup(<FrameDiagram layout={quad} numbered />));
    expect(shown).toContain("1");
    expect(shown).not.toContain("5");
    const legend = renderToStaticMarkup(<FrameLegend numbered />);
    expect(legend).toContain("Number = motor number in PX4, not the output");
    expect(legend).not.toContain("Letter");
  });
});
