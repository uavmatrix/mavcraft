import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { SlideToConfirm } from "./SlideToConfirm";

it("fills the track from the side the thumb starts on, in every reading direction", () => {
  const html = renderToStaticMarkup(<SlideToConfirm label="Slide to arm" releaseLabel="Release" onConfirm={() => {}} />);
  const fill = /<div data-fill="true" class="([^"]*)"/.exec(html)?.[1].split(" ") ?? [];
  // The thumb is placed by `left` (the pointer moves it), so the fill has to be too:
  // `start-0` put it at the other end of the track in Arabic.
  expect(html).toContain("left:2px");
  expect(fill).toContain("left-0");
  expect(fill).not.toContain("start-0");
});
