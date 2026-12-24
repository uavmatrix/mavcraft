// Tools: the vehicle's files over MAVFTP, onboard logs, firmware install,
// Lua scripts, telemetry radio setup, the MAVLink inspector, the MAVLink shell
// and vehicle utilities. Mission Planner keeps these in a hidden menu; here each
// one is a page, one click from the rail.
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { FileText, FolderTree, Cpu, Activity, Wrench, LineChart, RadioTower, SquareTerminal, FileCode2, ScrollText, BookOpen, Stethoscope } from "lucide-react";
import { isMobile, isPhone } from "../lib/platform";
import { startToolsBridge, TOOLS_PAGES, useTools, type ToolsPage } from "../lib/tools";
import { openPageMenu } from "../lib/pageWindows";
import { PopOutButton } from "../components/PageMenu";
import { SetupVehicleBar } from "../components/SetupVehicleBar";
import { VehicleParamsGate } from "../components/VehicleParamsLoading";
import { FilesPage } from "./tools/FilesPage";
import { FirmwarePage } from "./tools/FirmwarePage";
import { AppLogPage } from "./tools/AppLogPage";
import { InspectorPage } from "./tools/InspectorPage";
import { LogsHome } from "./tools/LogsHome";
import { LogbookPage, useMaintenanceDue } from "./tools/LogbookPage";
import { RadioPage } from "./tools/RadioPage";
import { LinkDoctorPage } from "./tools/LinkDoctorPage";
import { ShellPage } from "./tools/ShellPage";
import { ReviewPage } from "./tools/ReviewPage";
import { useReview } from "../lib/review";
import { useReviewFull } from "../lib/reviewLayout";
import { useApp } from "../lib/store";
import { ScriptsPage } from "./tools/ScriptsPage";
import { VehicleToolsPage } from "./tools/VehicleToolsPage";

const ICONS: Record<ToolsPage, typeof Cpu> = {
  files: FolderTree,
  logs: FileText,
  review: LineChart,
  logbook: BookOpen,
  scripts: FileCode2,
  firmware: Cpu,
  radio: RadioTower,
  doctor: Stethoscope,
  inspector: Activity,
  shell: SquareTerminal,
  vehicle: Wrench,
  applog: ScrollText,
};

/** Pages that act on the drone (the rest are the ground station's own: firmware over USB, the radio, logs on this computer). */
const VEHICLE_TOOLS: ReadonlySet<ToolsPage> = new Set(["files", "logs", "scripts", "shell", "vehicle"]);

/** `only`: one page on its own, without the page list (a page window, lib/pageWindows.ts). */
/** Tools that need a USB cable to the board or the radio, which a phone or tablet app has no way to use. */
const NEEDS_CABLE = new Set<ToolsPage>(["firmware", "radio"]);

export function ToolsView({ only }: { only?: ToolsPage } = {}) {
  const { t } = useTranslation();
  const shown = useTools((s) => s.page);
  // A popped-out Logs window keeps its own Logs/Review switch: Review of a log opened there stays there.
  const logsWindowPage = useTools((s) => s.logsWindowPage);
  const page = only === "logs" ? logsWindowPage : (only ?? shown);
  const set = useTools((s) => s.set);
  const busy: Partial<Record<ToolsPage, boolean>> = {
    files: useTools((s) => !!s.ftp),
    logs: useTools((s) => Object.values(s.logs).some((l) => l.total > 0 && l.done < l.total && !l.path && !l.error)),
    firmware: useTools((s) => s.fwSearching || !!s.fw || !!s.fwDownload),
  };
  // Lua scripts are ArduPilot's: listed on PX4 too, dimmed, and the page says why.
  const fw = useApp((s) => s.t?.firmware);
  const hintOf = (p: ToolsPage) => (p === "scripts" && fw && fw !== "ardupilot" ? t("pageInfo.hint.ardupilotOnly") : null);
  // A part due for service: a quiet dot on the Logbook entry, never a pop-up.
  const serviceDue = useMaintenanceDue();
  // Log review in full screen has the window to itself.
  const reviewFull = useReviewFull((s) => s.on) && page === "review";
  const reviewing = useReview((s) => !!s.info || !!s.loading);
  useEffect(() => void startToolsBridge(), []);
  // Logs and Review are one place: Review is what a log opens into.
  const navOn = (p: ToolsPage) => p === page || (p === "logs" && page === "review");

  return (
    <div className="absolute inset-0 flex flex-col bg-bg">
      {(VEHICLE_TOOLS.has(page) || (page === "firmware" && (fw === "inav" || fw === "betaflight"))) && <SetupVehicleBar />}
      <div className="flex-1 min-h-0 flex">
      <nav hidden={!!only || reviewFull} data-side-nav className={`${isPhone ? "w-12" : "w-[200px]"} border-e border-line py-2 overflow-y-auto shrink-0`}>
        <h5 hidden={isPhone} className="px-3 pb-1 text-[10.5px] font-semibold text-dim uppercase tracking-wider">{t("tools.title")}</h5>
        {TOOLS_PAGES.filter((p) => p !== "review" && !(isMobile && NEEDS_CABLE.has(p))).map((p) => {
          const Icon = ICONS[p];
          const hint = hintOf(p);
          return (
            <div key={p} className="group relative">
            <button
              onClick={() => set({ page: p })}
              onContextMenu={(e) => openPageMenu(e, `tools:${p}`)}
              className={`w-[calc(100%-12px)] mx-1.5 flex items-center gap-2 text-start py-1 rounded text-[12px] ${isPhone ? "h-9 justify-center" : "px-2"} ${
                navOn(p) ? "bg-raised text-fg" : "text-muted hover:text-fg"
              } ${hint && !navOn(p) ? "opacity-50" : ""}`}
              title={hint ?? (isPhone ? t(`tools.pages.${p}`) : undefined)}
              aria-label={t(`tools.pages.${p}`)}
            >
              <Icon size={isPhone ? 18 : 13} strokeWidth={1.8} className={navOn(p) ? "text-primary" : ""} />
              <span hidden={isPhone} className="flex-1">{t(`tools.pages.${p}`)}</span>
              {hint && !isPhone && <span className="shrink-0 text-[9.5px] text-dim group-hover:hidden">{hint}</span>}
              {busy[p] && <i className="inline-block w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />}
              {p === "logbook" && serviceDue > 0 && (
                <i className="inline-block w-1.5 h-1.5 rounded-full bg-warn" title={t("logbook.due.navDot", { count: serviceDue })} />
              )}
              <span hidden={isPhone} className="w-5 shrink-0" aria-hidden />
            </button>
            <PopOutButton pageKey={`tools:${p}`} active={navOn(p)} />
            </div>
          );
        })}
      </nav>
      {/* The page list stays: ground-station pages (App log, Inspector) help while a drone loads. */}
      <VehicleParamsGate off={!VEHICLE_TOOLS.has(page)}>
      <div className="rail-host rail-pad flex-1 min-w-0 overflow-y-auto relative">
        {page === "files" && <FilesPage />}
        {page === "logs" && <LogsHome />}
        {page === "review" && (reviewing ? <ReviewPage /> : <LogsHome />)}
        {page === "logbook" && <LogbookPage />}
        {page === "scripts" && <ScriptsPage />}
        {page === "firmware" && <FirmwarePage />}
        {page === "radio" && <RadioPage />}
        {page === "doctor" && <LinkDoctorPage />}
        {page === "inspector" && <InspectorPage />}
        {page === "shell" && <ShellPage />}
        {page === "vehicle" && <VehicleToolsPage />}
        {page === "applog" && <AppLogPage />}
      </div>
      </VehicleParamsGate>
      </div>
    </div>
  );
}
