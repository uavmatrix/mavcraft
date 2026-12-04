import { create } from "zustand";
import type { FlightMode, MissionItem, Param, StatusText, Telemetry } from "./core";

/** The latest telemetry, updated at up to 30 Hz outside React. The HUD and map
 *  read this directly in their animation loops; React components use `useVehicle`
 *  which is refreshed at 5 Hz. */
export const live: { t: Telemetry | null; at: number; trail: [number, number][] } = { t: null, at: 0, trail: [] };

export type View = "fly" | "plan" | "setup" | "params";
export type DrawerId = "link" | "vehicle" | "safety" | "video" | "map" | "app";
export type HudMode = "full" | "minimal" | "off";

export interface Settings {
  theme: "dark" | "light";
  lastLink: string;
  videoUrl: string;
  videoAutoStart: boolean;
  hudOverVideo: HudMode;
  tileUrl: string;
  tileAttribution: string;
  takeoffAlt: number;
  defaultWpAlt: number;
  logOpen: boolean;
  /** Telemetry card on the Fly map: position (null = default) and minimized. */
  teleCard: { x: number; y: number } | null;
  teleCardMin: boolean;
  planOpen: boolean;
  planH: number;
  /** Cruise speed for ETA, m/s. */
  planSpeed: number;
  /** MAV_FRAME for new waypoints (3 relative, 0 absolute, 10 terrain). */
  defaultFrame: number;
  /** Most recent first, at most 5. */
  recentLinks: string[];
  /** Connect automatically on startup (auto-detect, or the last link). */
  autoConnect: boolean;
}

const DEFAULT_SETTINGS: Settings = {
  theme: "dark",
  lastLink: "udpin:0.0.0.0:14550",
  videoUrl: "udp://0.0.0.0:5600",
  videoAutoStart: false,
  hudOverVideo: "full",
  tileUrl: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  tileAttribution: "© OpenStreetMap contributors",
  takeoffAlt: 10,
  defaultWpAlt: 30,
  logOpen: true,
  teleCard: null,
  teleCardMin: false,
  planOpen: true,
  planH: 300,
  planSpeed: 10,
  defaultFrame: 3,
  recentLinks: [],
  autoConnect: true,
};

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem("mavrix.settings");
    if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    /* storage unavailable */
  }
  return DEFAULT_SETTINGS;
}

export interface Toast {
  id: number;
  kind: "info" | "ok" | "warn" | "error";
  text: string;
}

interface AppStore {
  // link
  connected: boolean;
  /** e.g. "0.1.0" and the build's short git hash. */
  version: { version: string; git: string } | null;
  /** Auto-detect is probing links. */
  searching: boolean;
  linkUrl: string | null;
  demo: boolean;
  vehicleSeen: boolean;
  vehicleLost: boolean;
  // vehicle
  t: Telemetry | null;
  modes: FlightMode[];
  messages: StatusText[];
  // params
  params: Record<string, Param>;
  paramProgress: { received: number; total: number } | null;
  // mission (editor copy; item 0 is home for ArduPilot)
  mission: MissionItem[];
  missionDirty: boolean;
  missionProgress: { op: string; done: number; total: number } | null;
  selectedWp: number | null;
  paramFilter: string;
  // UI
  view: View;
  drawer: DrawerId | null;
  drawerPinned: boolean;
  paletteOpen: boolean;
  mainView: "map" | "video";
  videoState: string;
  toasts: Toast[];
  settings: Settings;

  set: (p: Partial<AppStore>) => void;
  setSettings: (p: Partial<Settings>) => void;
  toast: (kind: Toast["kind"], text: string) => void;
  dismissToast: (id: number) => void;
  openDrawer: (d: DrawerId | null) => void;
}

let toastId = 0;

export const useApp = create<AppStore>((set, get) => ({
  connected: false,
  version: null,
  searching: false,
  linkUrl: null,
  demo: false,
  vehicleSeen: false,
  vehicleLost: false,
  t: null,
  modes: [],
  messages: [],
  params: {},
  paramProgress: null,
  mission: [],
  missionDirty: false,
  missionProgress: null,
  selectedWp: null,
  paramFilter: "",
  view: "fly",
  drawer: null,
  drawerPinned: false,
  paletteOpen: false,
  mainView: "map",
  videoState: "video.off",
  toasts: [],
  settings: loadSettings(),

  set: (p) => set(p),
  setSettings: (p) => {
    const settings = { ...get().settings, ...p };
    try {
      localStorage.setItem("mavrix.settings", JSON.stringify(settings));
    } catch {
      /* ignore */
    }
    set({ settings });
  },
  toast: (kind, text) => {
    const id = ++toastId;
    set({ toasts: [...get().toasts.slice(-3), { id, kind, text }] });
    setTimeout(() => get().dismissToast(id), kind === "error" ? 7000 : 3500);
  },
  dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),
  openDrawer: (d) => set({ drawer: get().drawer === d ? null : d }),
}));

export const useVehicle = <T,>(sel: (t: Telemetry) => T, fallback: T): T =>
  useApp((s) => (s.t ? sel(s.t) : fallback));
