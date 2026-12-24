import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { ParamsView } from "./ParamsView";
import { FilesPage } from "./tools/FilesPage";
import { ShellPage } from "./tools/ShellPage";

// A new user can open any page before a drone is connected.
it.each([
  ["Params", ParamsView],
  ["Files", FilesPage],
  ["Shell", ShellPage],
])("%s offers to connect a vehicle when there is none", (_name, Page) => {
  expect(renderToStaticMarkup(<Page />)).toMatch(/<button[^>]*>Connect a vehicle<\/button>/);
});
