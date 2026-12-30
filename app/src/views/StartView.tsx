// The Start screen: what Fly shows until a drone is heard. The drone from last
// time with one Connect button, the saved fleets and the other drones below it,
// and what was worked on last. Everything here is real: names, times and looks
// were kept from when the drones were connected (lib/knownDrones.ts).
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Cable, ChevronDown, FlaskConical, ListChecks, LoaderCircle, Map as MapIcon, Play, Plus, Route, ScrollText, Search, Usb, X } from "lucide-react";
import { Drone3D, DronePicture } from "../components/drone3d";
import { autoDetect } from "../lib/actions";
import { isolate } from "../lib/bidi";
import { connectTo } from "../lib/connectTo";
import { core } from "../lib/core";
import { startDemoMode } from "../lib/demo";
import type { DroneModel } from "../lib/droneModel";
import { ACTIVE_COLOR, candidateKey, newVehicles, pairAdd, useFleet } from "../lib/fleet";
import { fmtDistance } from "../lib/geo";
import { fleetDrones, inOrder, numberedName, startEntries, useKnownDrones, type StartEntry } from "../lib/knownDrones";
import { linkAddress, linkLabel, linkText } from "../lib/linkLabel";
import { locale } from "../lib/locale";
import { linkName } from "../lib/linkNames";
import { aircraftName, useLogbook, type Flight } from "../lib/logbook";
import { reviewLog } from "../lib/logLibrary";
import { refreshLibrary, useLibrary } from "../lib/missionLibrary";
import { handleOpened } from "../lib/openedFiles";
import { isMobile } from "../lib/platform";
import { ago, took } from "../lib/ago";
import { removeDrone, useRemoved } from "../lib/removeConnection";
import { ridge } from "../lib/ridges";
import { fleetLinkName, forgetLoadedFleet, openFleet, openTogether, useSavedFleets } from "../lib/savedFleets";
import { guardLinkChange } from "../lib/safety";
import { useStart } from "../lib/startScreen";
import { useApp } from "../lib/store";
import { useTools } from "../lib/tools";
import { droneBrand, isUavlink, UAVLINK_PREFIX, uavlinkId } from "../lib/uavlink";
import { useUnits } from "../lib/units";
import { boardLink, serialPortOf, useUsbBoards, type UsbBoard } from "../lib/usbBoards";

/** What stands on the first start, before any drone is known. */
const QUAD: DroneModel = {
  kind: "copter",
  rotors: [45, 135, 225, 315].map((a) => ({ x: Math.sin((a * Math.PI) / 180), z: -Math.cos((a * Math.PI) / 180), cw: null, test: null, out: null, below: false })),
  gimbal: true,
  airspeed: false,
  rangefinder: false,
  parachute: false,
};
/** Drones shown before "Show all". */
const MAX_CARDS = 5;

const KIND: Record<string, string> = { quad: "doctor.mavType.quadcopter", hexa: "doctor.mavType.hexacopter", octo: "doctor.mavType.octocopter", tri: "doctor.mavType.tricopter", heli: "logLibrary.vehicleClass.heli", vtol: "logLibrary.vehicleClass.vtol" };

const capital = (s: string) => s.charAt(0).toLocaleUpperCase(locale()) + s.slice(1);
/** How a drone is reached: "UAVcast", "COM5 · 115200 baud". */
const viaOf = (link: string) => (isUavlink(link) ? droneBrand(uavlinkId(link)) : linkAddress(link));

/** Find a drone on the usual links, leaving the one open now. */
const find = () =>
  guardLinkChange(async () => {
    forgetLoadedFleet();
    if (useApp.getState().connected) await core.disconnect().catch(() => {});
    useApp.getState().set({ connected: false });
    await autoDetect();
  });

export function StartView() {
  const { t } = useTranslation();
  useUnits();
  const known = useKnownDrones((s) => s.list);
  const hidden = useKnownDrones((s) => s.hidden);
  const lastOpen = useSavedFleets((s) => s.lastOpen);
  const fleets = useSavedFleets((s) => s.fleets);
  const loadedId = useSavedFleets((s) => s.loadedId);
  const recent = useApp((s) => s.settings.recentLinks);
  const uavcast = useApp((s) => s.settings.uavcastDrones);
  const names = useApp((s) => s.settings.linkNames);
  const searching = useApp((s) => s.searching);
  const connected = useApp((s) => s.connected);
  const linkUrl = useApp((s) => s.linkUrl);
  const [busy, setBusy] = useState(false);
  const book = useLogbook((s) => s.view);
  // "2 minutes ago" moves on by itself.
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(id);
  }, []);

  // The order stays while the screen is open: connecting rewrites "last time"
  // and the recent links, and no card may move away under the mouse.
  const [atStart] = useState(() => lastOpen);
  const removed = useRemoved((s) => s.links);
  const first = useMemo(() => atStart.filter((u) => !removed.includes(u)), [atStart, removed]);
  const all = useMemo(
    () => startEntries({ known, lastOpen: [...new Set([...first, ...lastOpen])], recent, uavcast: uavcast.map((d) => UAVLINK_PREFIX + d.id), hidden, named: (u) => !!linkName(u) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [known, hidden, first, lastOpen, recent, uavcast, names],
  );
  const [order, setOrder] = useState(() => [...new Set(all.map((e) => e.link))]);
  const added = [...new Set(all.map((e) => e.link))].filter((u) => !order.includes(u));
  if (added.length) setOrder([...order, ...added]);
  const entries = useMemo(() => inOrder(all, order), [all, order]);
  const [showAll, setShowAll] = useState(false);
  const hero = entries[0] ?? null;
  const rest = entries.slice(1);
  const remove = (e: StartEntry) => void removeDrone(e.link, e.drone?.sysid, nameOf(e));
  const kindOf = (e: StartEntry) => (e.drone ? capital(t(KIND[e.drone.icon] ?? `vehicleClass.${e.drone.class}`)) : "");
  const plainName = (e: StartEntry) => (e.drone ? e.drone.name || linkName(e.link) || (KIND[e.drone.icon] ? kindOf(e) : `${kindOf(e)} ${e.drone.sysid}`) : linkText(e.link));
  const nameOf = (e: StartEntry) => numberedName(e, all, plainName, (link) => !!linkName(link));
  const open = async (go: () => Promise<unknown>) => {
    setBusy(true);
    await go().catch(() => {});
    setBusy(false);
  };
  // Boards on this computer's USB: the big Connect button is for the one at the
  // top, the others get a line of their own. Not while their link is open.
  const usb = useUsbBoards();
  const openLinks = useFleet((s) => s.links);
  const onUsb = hero ? usb.find((b) => b.port === serialPortOf(hero.link)) : undefined;
  const isOpen = (b: UsbBoard) => connected && [linkUrl ?? "", ...openLinks].some((u) => serialPortOf(u) === b.port);
  const boardHere = onUsb && !isOpen(onUsb) ? onUsb : undefined;
  const boards = usb
    .filter((b) => b !== onUsb && !isOpen(b))
    .map((b) => {
      const link = boardLink(b.port, [...recent, ...all.map((e) => e.link)]);
      const entry = all.find((e) => e.link === link);
      const name = entry && (entry.drone || linkName(link)) ? nameOf(entry) : "";
      return { ...b, link, sysid: entry?.drone?.sysid, sub: [b.board, name].filter(Boolean).map(isolate).join(" · ") };
    });
  // The links that were open together last time.
  const together = [...new Set(entries.map((e) => e.link))].filter((u) => first.includes(u));
  const working = busy || searching;
  const waiting = connected && !working;
  // Heard on the open link, but not one of the user's drones yet: it waits for Add, and nothing else here would say so.
  const pairing = useFleet((s) => s.pairing);
  const notMine = useFleet((s) => s.hidden);
  const heard = waiting ? newVehicles({ pairing, hidden: notMine }).filter((c) => !c.clash) : [];
  const lastFlight = (key: string | undefined): Flight | undefined => {
    const all = (book?.data.flights ?? []).filter((f) => !f.simulated && (key === undefined || f.aircraft === key));
    return all.reduce<Flight | undefined>((a, b) => (!a || b.takeoffMs > a.takeoffMs ? b : a), undefined);
  };
  const flown = hero?.drone?.aircraft ? lastFlight(hero.drone.aircraft) : undefined;

  const status = working
    ? { tone: "bg-warn animate-pulse", text: t("link.searching"), cls: "text-warn" }
    : boardHere
      ? { tone: "bg-ok", text: t("start.usbFound", { port: isolate(boardHere.port) }), cls: "text-ok" }
      : waiting
        ? { tone: "bg-ok animate-pulse", text: hero && linkUrl === hero.link ? t("link.waiting") : t("start.listening", { link: linkLabel(linkUrl) }), cls: "text-ok" }
        : { tone: "bg-dim", text: hero?.drone ? t("start.lastHeard", { when: ago(hero.drone.seen) }) : t("start.neverHeard"), cls: "text-muted" };
  const title = hero ? nameOf(hero) : t("start.firstTitle");
  const add = () => {
    // A phone hears a drone nearby by itself: what is left to add is one by its QR code.
    if (isMobile) useApp.getState().setSettings({ connectTab: "uavcast" });
    if (useApp.getState().drawer !== "link") useApp.getState().openDrawer("link");
    if (connected) useFleet.getState().set({ addDrone: true });
  };

  return (
    <div className="start-view absolute inset-0 overflow-x-hidden overflow-y-auto bg-bg" data-testid="start-screen">
      <Backdrop />
      <div className="relative min-h-full flex flex-col mx-auto max-w-[1500px] px-[clamp(20px,4.5vw,88px)]">
        <section className="relative flex-1 min-h-[300px] flex items-center">
          <Drone3D className="start-drone absolute!" model={hero?.drone?.model ?? QUAD} accent={hero?.drone?.color ?? ACTIVE_COLOR} idle floating zoom={1.12} />
          <div className="relative w-full max-w-[min(560px,58%)] max-md:max-w-none py-8 [@media(max-height:500px)]:py-4 pointer-events-none [&_button]:pointer-events-auto">
            {heard.length ? (
              <div className="grid gap-1.5 justify-items-start" role="status" data-testid="start-new">
                {heard.map((c) => {
                  const name = `${t(`vehicleClass.${c.class}`)} ${c.sysid}`;
                  return (
                    <div key={candidateKey(c)} className="flex items-center gap-2.5 text-[14px] font-medium text-ok">
                      <i className="w-2 h-2 rounded-full shrink-0 bg-ok" />
                      <span>
                        {t("pair.newTitle", { count: 1 })}: {isolate(name)}
                      </span>
                      <button className="btn btn-primary h-7 px-3" aria-label={`${t("pair.add")}: ${name}`} onClick={() => void pairAdd(c.sysid, c.link)}>
                        <Plus size={13} /> {t("pair.add")}
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className={`flex items-center gap-2.5 text-[14px] font-medium ${status.cls}`} role="status">
                <i className={`w-2 h-2 rounded-full shrink-0 ${status.tone}`} />
                {status.text}
              </p>
            )}
            <h1 className="mt-2 font-semibold tracking-[-0.03em] leading-[1.04] pb-[0.16em] -mb-[0.16em] text-balance wrap-anywhere line-clamp-3" style={{ fontSize: `clamp(34px, ${title.length > 22 ? 3.6 : title.length > 12 ? 4.6 : 6.2}vw, ${title.length > 22 ? 52 : title.length > 12 ? 66 : 88}px)` }} title={title}>
              <bdi>{title}</bdi>
            </h1>
            <p className="mt-3 text-[16px] leading-relaxed text-fg/80">
              {hero?.drone ? (
                <>
                  {t("start.via", { kind: kindOf(hero), link: isolate(viaOf(hero.link)) })}{" "}
                  {hero.drone.battery >= 0 && t("start.battery", { percent: isolate(`${hero.drone.battery}%`) })}
                  {flown && (
                    <>
                      <br />
                      {t("start.flown", { when: ago(flown.takeoffMs), time: isolate(took(flown.airS)) })}
                    </>
                  )}
                </>
              ) : hero ? (
                // The name is the title already, and so is the address of a link without one.
                linkName(hero.link) && viaOf(hero.link)
              ) : (
                t(isMobile ? "start.firstTextMobile" : "start.firstText")
              )}
            </p>
            <div className="mt-7 [@media(max-height:500px)]:mt-5 flex flex-wrap items-center gap-2.5">
              <button className="btn btn-primary h-12 min-w-32 px-7 justify-center rounded-xl text-[16px] font-semibold gap-2" disabled={working} onClick={() => void open(hero && !(waiting && linkUrl === hero.link) ? () => connectTo(hero.link, hero.drone?.sysid) : find)} data-testid="start-connect">
                {working ? <LoaderCircle size={18} className="animate-spin" /> : !hero || (waiting && linkUrl === hero.link) ? <Search size={18} /> : null}
                {t(hero && !(waiting && linkUrl === hero.link) ? "link.connect" : "link.autoDetect")}
              </button>
              {/* On a computer a card further down does this; a phone's screen ends above it. */}
              {isMobile && (
                <button data-drawer-tabs className="btn h-12 px-5 rounded-xl text-[15px] font-medium gap-2" onClick={add} data-testid="start-add">
                  <Plus size={18} className="text-primary" /> {t("start.add")}
                </button>
              )}
              {together.length > 1 && (
                <button className="btn h-12 px-5 rounded-xl text-[15px] font-medium" disabled={working} onClick={() => void open(() => openTogether(together))}>
                  {t("start.connectAll", { n: together.length })}
                </button>
              )}
              {!hero && (
                <>
                  {/* Phones and tablets can't run the simulator. */}
                  {!isMobile && (
                    <button data-drawer-tabs className="btn h-12 px-5 rounded-xl text-[15px] font-medium gap-2" onClick={() => useApp.getState().openDrawer("sim")}>
                      <FlaskConical size={16} /> {t("sim.button")}
                    </button>
                  )}
                  <button className="btn h-12 px-5 rounded-xl text-[15px] font-medium gap-2" onClick={() => void startDemoMode()}>
                    <Play size={16} /> {t("demo.button")}
                  </button>
                </>
              )}
              <button className="btn btn-ghost h-12 px-4 rounded-xl text-[15px] gap-2 text-muted hover:text-fg" title={t("start.mapHelp")} onClick={() => useStart.setState({ left: true })} data-testid="start-map">
                <MapIcon size={16} /> {t("start.map")}
              </button>
              {hero && (
                <button className="btn btn-ghost h-12 px-4 rounded-xl text-[15px] gap-2 text-muted hover:text-fg" disabled={working} title={t("start.forget", { name: nameOf(hero) })} aria-label={t("start.forget", { name: nameOf(hero) })} onClick={() => remove(hero)} data-testid="start-remove">
                  <X size={16} /> {t("start.remove")}
                </button>
              )}
            </div>
          </div>
        </section>

        {boards.length > 0 && (
          <section className="pb-5 grid gap-3" role="status" data-testid="start-usb">
            {boards.map((b) => (
              <div key={b.port} className="flex items-center gap-4 rounded-2xl border border-primary/50 bg-primary-soft px-5 py-3">
                <Usb size={22} className="shrink-0 text-primary" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block text-[15px] font-semibold truncate">{t("start.usbFound", { port: isolate(b.port) })}</span>
                  {b.sub && <span className="block text-[12.5px] text-muted truncate">{b.sub}</span>}
                </span>
                <button className="btn btn-primary h-9 px-5 rounded-lg text-[14px] font-semibold shrink-0" disabled={working} aria-label={`${t("link.connect")}: ${b.port}`} onClick={() => void open(() => connectTo(b.link, b.sysid))}>
                  {t("link.connect")}
                </button>
              </div>
            ))}
          </section>
        )}

        {fleets.length > 0 && (
          <section className="pb-5" data-testid="start-fleets">
            <h2 className="mb-2.5 text-[14px] font-semibold">{t("fleets.title")}</h2>
            <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(250px,1fr))]">
              {fleets.map((f) => (
                <FleetCard
                  key={f.id}
                  name={f.name}
                  drones={fleetDrones(f.links, known).map((e) => e.drone?.name || fleetLinkName(f, e.link) || nameOf(e))}
                  open={connected && loadedId === f.id}
                  disabled={working}
                  onConnect={() => void open(() => openFleet(f))}
                />
              ))}
            </div>
          </section>
        )}

        {fleets.length > 0 && <h2 className="mb-2.5 text-[14px] font-semibold">{t("start.drones")}</h2>}
        <section className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(250px,1fr))]">
          {(showAll ? rest : rest.slice(0, MAX_CARDS)).map((e) => (
            <DroneCard key={`${e.link}#${e.drone?.sysid}`} entry={e} name={nameOf(e)} kind={kindOf(e)} disabled={working} onConnect={() => void open(() => connectTo(e.link, e.drone?.sysid))} onRemove={() => remove(e)} />
          ))}
          {!isMobile && (
            <button
              data-drawer-tabs
              className="min-h-[140px] w-full max-w-[640px] rounded-2xl border border-line bg-bg/40 hover:bg-raised/50 hover:border-muted/60 transition-colors text-start px-5 py-4 flex flex-col justify-center"
              onClick={add}
              data-testid="start-add"
            >
              <span className="flex items-center gap-2.5 text-[16px] font-semibold">
                <Plus size={18} className="text-primary" /> {t("start.add")}
              </span>
              <span className="mt-1.5 text-[13px] leading-snug text-muted">{t("start.addHelp")}</span>
            </button>
          )}
        </section>
        {rest.length > MAX_CARDS && !showAll && (
          <button className="btn mt-3 self-start" onClick={() => setShowAll(true)} data-testid="start-show-all">
            <ChevronDown size={14} /> {t("start.showAll", { n: entries.length })}
          </button>
        )}

        <PickUp nameOf={nameOf} entries={entries} last={lastFlight(undefined)} />
      </div>
    </div>
  );
}

const CARD = "group relative rounded-2xl bg-panel/80 border border-line/60 hover:border-muted/60 hover:bg-raised/70 transition-colors overflow-hidden";

/** The bottom line of a card: how it stands, and what a click does while the mouse or the keyboard is on it. */
function CardFoot({ tone, status, action }: { tone: string; status: string; action: string }) {
  return (
    <span className="min-w-0 flex-1 h-6 flex items-center text-[12.5px]">
      <span className="group-hover:hidden group-focus-within:hidden min-w-0 flex items-center gap-2 text-muted">
        <i className={`w-1.5 h-1.5 rounded-full shrink-0 ${tone}`} />
        <span className="truncate">{status}</span>
      </span>
      <span className="hidden group-hover:flex group-focus-within:flex min-w-0 items-center gap-1.5 text-primary font-semibold">
        <Cable size={14} className="shrink-0" /> <span className="truncate">{action}</span>
      </span>
    </span>
  );
}

/** A saved fleet: its name and drones, and all of them connected on a click. */
function FleetCard({ name, drones, open, disabled, onConnect }: { name: string; drones: string[]; open: boolean; disabled: boolean; onConnect: () => void }) {
  const { t } = useTranslation();
  const list = drones.map(isolate).join(", ");
  const count = t("start.fleetDrones", { count: drones.length });
  const action = drones.length > 1 ? t("start.connectAll", { n: drones.length }) : t("link.connect");
  return (
    <div className={`${CARD} min-h-[104px]`} data-fleet={name}>
      <button className="absolute inset-0 w-full text-start px-5 py-3.5 flex flex-col rounded-2xl" disabled={disabled} onClick={onConnect} title={`${name}\n${list}`} aria-label={`${name}, ${count}: ${action}`}>
        <span className="max-w-full text-[16px] font-semibold truncate">
          <bdi>{name}</bdi>
        </span>
        <span className="max-w-full text-[12.5px] text-muted truncate">{list}</span>
        <span className="mt-auto w-full flex">
          <CardFoot tone={open ? "bg-ok" : "bg-dim"} status={open ? `${count} · ${t("fleets.openNow")}` : count} action={action} />
        </span>
      </button>
    </div>
  );
}

/** One of the other drones: its picture, when it was last heard, and Connect on a click. */
function DroneCard({ entry, name, kind, disabled, onConnect, onRemove }: { entry: StartEntry; name: string; kind: string; disabled: boolean; onConnect: () => void; onRemove: () => void }) {
  const { t } = useTranslation();
  const d = entry.drone;
  return (
    <div className={`${CARD} min-h-[140px]`}>
      <button className="absolute inset-0 w-full text-start px-5 py-3.5 flex flex-col rounded-2xl" disabled={disabled} onClick={onConnect} aria-label={`${t("link.connect")}: ${name}`}>
        {/* Room at the end for the button that takes the card away. */}
        <span className="max-w-full pe-4 text-[16px] font-semibold truncate" title={name}>
          <bdi>{name}</bdi>
        </span>
        <span className="max-w-full text-[12.5px] text-muted truncate">{[kind, viaOf(entry.link)].filter((x) => x && x !== name).join(" · ")}</span>
        <span className="mt-auto w-full flex items-end gap-2">
          <CardFoot tone="bg-dim" status={d ? ago(d.seen) : t("start.neverHeard")} action={t("link.connect")} />
          {/* Beside the words, never under them. Every kind of drone leaves the picture's sides empty: they are cut off. */}
          {d?.model && <DronePicture model={d.model} accent={d.color} w={140} h={76} className="shrink-0 w-24 h-[76px] object-cover -me-2 -mb-1.5 opacity-85 group-hover:opacity-100 group-hover:scale-[1.04] transition duration-300 pointer-events-none" />}
        </span>
      </button>
      <button className="absolute end-2 top-2 h-6 w-6 grid place-items-center rounded-md text-dim hover:text-fg hover:bg-bg/60 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100" disabled={disabled} title={t("start.forget", { name })} aria-label={t("start.forget", { name })} onClick={onRemove}>
        <X size={13} />
      </button>
    </div>
  );
}

/** The plan, the flight and the setup that were worked on last; whatever there is. */
function PickUp({ entries, nameOf, last }: { entries: StartEntry[]; nameOf: (e: StartEntry) => string; last: Flight | undefined }) {
  const { t } = useTranslation();
  const lib = useLibrary((s) => s.lib);
  const aircraft = useLogbook((s) => s.view?.data.aircraft);
  const points = useApp((s) => (s.missionDirty ? s.mission.length - 1 : 0));
  useEffect(() => void refreshLibrary(), []);
  // The logbook's name for it, unless only the drone itself was given one.
  const flownBy = (key: string) => {
    const a = aircraft?.[key];
    if (a?.name.trim()) return a.name.trim();
    const flown = entries.find((e) => e.drone?.aircraft === key);
    return (flown && (flown.drone!.name || linkName(flown.link))) || (a ? aircraftName(a, (cls) => t(`vehicleClass.${cls}`, { defaultValue: t("vehicleClass.other") })) : t("vehicleClass.other"));
  };
  const plan = lib?.missions.filter((m) => !m.error).reduce<(typeof lib.missions)[number] | undefined>((a, b) => (!a || b.modifiedMs > a.modifiedMs ? b : a), undefined);
  const todo = entries.find((e) => e.drone?.setup.length);
  const items: ReactNode[] = [];
  if (points > 0) items.push(<PickUpItem key="draft" icon={Route} title={t("start.planUnsaved")} text={t("start.planPoints", { count: points })} onClick={() => useApp.getState().set({ view: "plan" })} />);
  else if (plan) items.push(<PickUpItem key="plan" icon={Route} title={isolate(plan.name)} text={t("start.planSaved", { when: ago(plan.modifiedMs) })} onClick={() => void handleOpened([plan.path])} />);
  if (last)
    items.push(
      <PickUpItem
        key="flight"
        icon={ScrollText}
        title={t("start.flightTitle", { name: isolate(flownBy(last.aircraft)), time: isolate(took(last.airS)), distance: isolate(fmtDistance(last.distanceM)) })}
        text={t("start.flight", { when: ago(last.takeoffMs) })}
        onClick={() => {
          if (last.tlog) return void reviewLog(last.tlog);
          useTools.setState({ page: "logbook" });
          useApp.getState().set({ view: "tools" });
        }}
      />,
    );
  if (todo)
    items.push(
      <PickUpItem
        key="setup"
        icon={ListChecks}
        title={t("start.setupLeft", { name: isolate(nameOf(todo)), count: todo.drone!.setup.length })}
        text={todo.drone!.setup.map((p) => t(`setup.pages.${p}`)).join(", ")}
        onClick={() => useApp.getState().set({ view: "setup", setupPage: todo.drone!.setup[0] })}
      />,
    );
  if (!items.length) return <div className="h-10" />;
  return (
    <section className="pt-6 pb-7">
      <h2 className="text-[14px] font-semibold">{t("start.pickUp")}</h2>
      <div className="mt-2 grid gap-x-3 grid-cols-[repeat(auto-fit,minmax(250px,1fr))]">{items}</div>
    </section>
  );
}

function PickUpItem({ icon: Icon, title, text, onClick }: { icon: typeof Route; title: string; text: string; onClick: () => void }) {
  return (
    <button className="flex items-center gap-3.5 border-t border-line text-start px-1 py-3 min-w-0 group" onClick={onClick}>
      <Icon size={18} className="shrink-0 text-muted group-hover:text-primary transition-colors" />
      <span className="min-w-0">
        <span className="block text-[14px] font-medium truncate group-hover:underline underline-offset-2">
          {title}
        </span>
        <span className="block text-[12.5px] text-muted truncate" title={text}>
          {text}
        </span>
      </span>
    </button>
  );
}

/** Ridge behind ridge in the haze. Drawn, not a picture: nothing to load, and it follows the theme. */
function Backdrop() {
  const layers = useMemo(
    () =>
      [
        { seed: 11, top: 60, rough: 0.5 },
        { seed: 4, top: 190, rough: 0.52 },
        { seed: 23, top: 300, rough: 0.55 },
      ].map((l) => ridge(l.seed, { w: 1600, h: 700, ...l })),
    [],
  );
  return (
    <div className="start-sky absolute inset-x-0 top-0 h-[78%] min-h-[420px] pointer-events-none" aria-hidden>
      <svg className="absolute inset-0 w-full h-full" viewBox="0 0 1600 700" preserveAspectRatio="xMidYMax slice">
        <defs>
          {layers.map((_, i) => (
            <linearGradient key={i} id={`ridge${i}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" className={`ridge-a-${i}`} />
              <stop offset="0.8" className="ridge-b" />
            </linearGradient>
          ))}
        </defs>
        {layers.map((d, i) => (
          <path key={i} d={d} fill={`url(#ridge${i})`} />
        ))}
      </svg>
    </div>
  );
}
