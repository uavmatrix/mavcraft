// Puts ios_page.js in the built page. For the simulator test build only.
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";

const dist = new URL("../dist/", import.meta.url);
copyFileSync(new URL("ios_page.js", import.meta.url), new URL("ios_page.js", dist));
const page = new URL("index.html", dist);
const html = readFileSync(page, "utf8");
if (!html.includes("</body>")) throw new Error("dist/index.html has no </body>");
writeFileSync(page, html.replace("</body>", '<script src="/ios_page.js"></script></body>'));
