// Where the "Read more" links in the drawers point: the MavCraft guide on
// the UAVmatrix docs site. One entry per drawer; drawers without a guide page
// show no link.
import type { DrawerId } from "./store";

const GUIDE = "https://docs.uavmatrix.com/mavcraft";

export const DRAWER_DOCS: Partial<Record<DrawerId, string>> = {
  link: `${GUIDE}/connections`,
  vehicle: `${GUIDE}/settings#vehicle`,
  outputs: `${GUIDE}/settings#outputs`,
  preflight: `${GUIDE}/settings#preflight`,
  safety: `${GUIDE}/settings#safety`,
  alerts: `${GUIDE}/settings#messages-and-alerts`,
  video: `${GUIDE}/settings#video`,
  map: `${GUIDE}/settings#map`,
  status: `${GUIDE}/settings#status`,
  share: `${GUIDE}/settings#share`,
};

/** The guide URL for a drawer, or undefined when it has none. */
export function drawerDocUrl(id: DrawerId): string | undefined {
  return DRAWER_DOCS[id];
}

/** The AI assistant's guide page. */
export const AI_DOCS = `${GUIDE}/ai-assistant`;

/** Agent control (MCP) guide page. */
export const AGENT_DOCS = `${GUIDE}/agent-control`;

/** How to build a plugin: the developer guide. */
export const PLUGIN_DEV_DOCS = `${GUIDE}/plugins/developers`;

/** The plugin registry's "plugin idea" issue form. */
export const PLUGIN_IDEA_URL = "https://github.com/uavmatrix/mavcraft-plugins/issues/new?template=plugin_idea.yml";
