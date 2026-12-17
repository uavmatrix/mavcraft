// How a link reads in sentences, toasts and dialogs. Raw link URLs, and above
// all a UAVcast direct link's 64-character Connect ID, are for tooltips only.
import i18n from "../i18n";
import { linkName } from "./linkNames";
import { UAVLINK_PREFIX, droneBrand, droneName, shortId } from "./uavlink";

/** INAV and Betaflight links: "msp:serial:COM5:115200", "msp:tcp:127.0.0.1:5761". */
export const MSP_PREFIX = "msp:";
export const isMspLink = (url: string) => url.startsWith(MSP_PREFIX);
/** The transport under an MSP link ("serial:COM5:115200"); other links as they are. */
export const linkTransport = (url: string) => (isMspLink(url) ? url.slice(MSP_PREFIX.length) : url);

/** The name the user gave the link ("Survey quad"), else its address. */
export function linkText(url: string): string {
  if (url.startsWith(UAVLINK_PREFIX)) return droneName(url.slice(UAVLINK_PREFIX.length));
  return linkName(url) || linkAddress(url);
}

/** "COM5 · 115200 baud", "UDP · port 14550", "a3f9…e1c07b2d": the link without its name. */
export function linkAddress(url: string): string {
  const t = i18n.t.bind(i18n);
  if (url.startsWith(UAVLINK_PREFIX)) return shortId(url.slice(UAVLINK_PREFIX.length));
  if (isMspLink(url)) return t("link.label.msp", { link: linkAddress(linkTransport(url)) });
  const m = url.match(/^(\w+):(.*):(\d+)$/);
  if (!m) return url;
  if (m[1] === "serial") return t("link.label.serial", { port: m[2], baud: m[3] });
  if (m[1].startsWith("tcp")) return t("link.label.tcp", { host: m[2], port: m[3] });
  return t("link.label.udp", { port: m[3] });
}

/**
 * A link for a sentence: "UAVcast · DF3", "UAVcast direct link (dc1f…85c52f)",
 * "Survey quad", "UDP · port 14550". Never the full Connect ID, which runs off
 * any dialog; put the URL in a tooltip where it matters.
 */
export function linkLabel(url: string | null | undefined): string {
  if (!url) return "";
  if (url.startsWith(UAVLINK_PREFIX)) {
    const id = url.slice(UAVLINK_PREFIX.length);
    const brand = droneBrand(id);
    const name = linkName(url);
    return name ? i18n.t("uavlink.label", { brand, name }) : i18n.t("uavlink.unnamed", { brand, id: shortId(id) });
  }
  return linkText(url);
}

/**
 * The link the top bar's chip names: the one the active vehicle is heard on,
 * else the primary link. With several links open the primary one can be an
 * idle UDP port while the vehicle flies on another (a direct link).
 */
export function chipLink(primary: string | null, vehicles: { sysid: number; link: string }[], active: number | null | undefined): string | null {
  const v = active == null ? undefined : vehicles.find((x) => x.sysid === active);
  return v?.link || primary;
}
