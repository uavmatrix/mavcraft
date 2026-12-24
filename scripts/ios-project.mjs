// Writes the iPhone and iPad app's Xcode project from gen/apple/project.yml.
// Run on a Mac before `npx tauri ios dev` or `npx tauri ios build`, and again
// after changing project.yml. Needs XcodeGen (`brew install xcodegen`).
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const apple = join(dirname(fileURLToPath(import.meta.url)), "../app/src-tauri/gen/apple");
// XcodeGen refuses a source folder that isn't there; the build fills these.
for (const d of ["assets", "Externals"]) mkdirSync(join(apple, d), { recursive: true });
execFileSync("xcodegen", ["generate", "--spec", join(apple, "project.yml")], { stdio: "inherit" });
