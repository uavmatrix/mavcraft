import { beforeEach, describe, expect, it } from "vitest";
import { useApp } from "./store";
import { useFleet, vehicleName, setVehicleMeta } from "./fleet";
import { cleanLinkName, linkName, linkNamesFor, setLinkName } from "./linkNames";
import { linkAddress, linkText } from "../components/ConnectionList";
import { chipLink, linkLabel } from "./linkLabel";
import type { FleetVehicle, UavLink } from "./core";
import { DEFAULT_BRAND, defaultBrand, droneBrand, droneName, learnBoardNames, rememberDrone, useUavlink } from "./uavlink";

const a = "a".repeat(64);
const uav = `uavlink:${a}`;
const vehicle = (sysid: number, link: string) => ({ sysid, link, class: "copter" }) as unknown as FleetVehicle;

beforeEach(() => {
  useApp.getState().setSettings({ uavcastDrones: [], linkNames: {}, vehicleMeta: {} });
  useFleet.setState({ vehicles: [] });
});

describe("link names", () => {
  it("names a UDP link and shows the name instead of the port", () => {
    expect(linkText("udp:0.0.0.0:14551")).toContain("14551");
    setLinkName("udp:0.0.0.0:14551", "  Bench   quad ");
    expect(linkName("udp:0.0.0.0:14551")).toBe("Bench quad");
    expect(linkText("udp:0.0.0.0:14551")).toBe("Bench quad");
    expect(linkAddress("udp:0.0.0.0:14551")).toContain("14551");
  });

  it("an empty name gives the address back", () => {
    setLinkName("serial:COM5:115200", "Desk");
    setLinkName("serial:COM5:115200", " ");
    expect(useApp.getState().settings.linkNames).toEqual({});
    expect(linkText("serial:COM5:115200")).toContain("COM5");
  });

  it("renames a UAVcast drone by its Connect ID", () => {
    useApp.getState().setSettings({ uavcastDrones: [{ id: a, name: "Acme" }] });
    setLinkName(uav, "Acme DF1");
    expect(useApp.getState().settings.uavcastDrones).toEqual([{ id: a, name: "Acme DF1" }]);
    expect(linkText(uav)).toBe("Acme DF1");
    expect(useApp.getState().settings.linkNames).toEqual({});
    setLinkName(uav, "");
    expect(linkText(uav)).toBe(linkAddress(uav));
  });

  it("cuts long names and ignores non-strings", () => {
    expect(cleanLinkName("x".repeat(100))).toHaveLength(60);
    expect(cleanLinkName(42)).toBe("");
  });

  it("keeps names of the non-UAVcast links for a fleet", () => {
    setLinkName("udp:14550", "Plane");
    setLinkName(uav, "Acme");
    expect(linkNamesFor(["udp:14550", "udp:14551", uav])).toEqual({ "udp:14550": "Plane" });
  });
});

describe("vehicles on a named link", () => {
  it("the only vehicle on a named link goes by that name", () => {
    useFleet.setState({ vehicles: [vehicle(1, uav)] });
    setLinkName(uav, "Acme");
    expect(vehicleName(1)).toBe("Acme");
  });

  it("a name from Name and colour wins", () => {
    useFleet.setState({ vehicles: [vehicle(1, uav)] });
    setLinkName(uav, "Acme");
    setVehicleMeta(1, { name: "Survey 1" });
    expect(vehicleName(1)).toBe("Survey 1");
  });

  it("several vehicles on one link keep their own names", () => {
    useFleet.setState({ vehicles: [vehicle(1, "udp:14550"), vehicle(2, "udp:14550")] });
    setLinkName("udp:14550", "Swarm radio");
    expect(vehicleName(1)).not.toBe("Swarm radio");
  });
});

describe("UAVcast board names", () => {
  const link = (droneName: string | null) => ({ id: a, droneName }) as unknown as UavLink;

  it("name a drone the user hasn't named, also while the link is down", () => {
    expect(droneName(a)).toContain("aaaa");
    learnBoardNames([link(null)]);
    expect(useApp.getState().settings.uavcastDrones).toEqual([]);
    learnBoardNames([link("DF1")]);
    expect(droneName(a)).toBe("DF1");
    expect(linkText(uav)).toBe("DF1");
    useFleet.setState({ vehicles: [vehicle(1, uav)] });
    expect(vehicleName(1)).toBe("DF1");
  });

  it("follow a rename in UAVcast, but the user's own name wins", () => {
    learnBoardNames([link("DF1")]);
    learnBoardNames([link("DF4")]);
    expect(droneName(a)).toBe("DF4");
    setLinkName(uav, "Front yard");
    learnBoardNames([link("DF5")]);
    expect(droneName(a)).toBe("Front yard");
    // Clearing the user's name, or keeping the board name as typed, falls back to the board.
    setLinkName(uav, "");
    expect(droneName(a)).toBe("DF5");
    setLinkName(uav, "DF5");
    learnBoardNames([link("DF6")]);
    expect(droneName(a)).toBe("DF6");
  });
});

describe("UAVcast brands", () => {
  const b = "b".repeat(64);
  const link = (id: string, brandName: string | null, droneName: string | null = null) => ({ id, brandName, droneName, videoUrls: [] }) as unknown as UavLink;

  beforeEach(() => useUavlink.setState({ links: [] }));

  it("say UAVcast until a drone tells its brand", () => {
    expect(droneBrand(a)).toBe(DEFAULT_BRAND);
    expect(defaultBrand()).toBe(DEFAULT_BRAND);
    // Older UAVcast: a board name but no brand.
    learnBoardNames([link(a, null, "DF1")]);
    expect(droneBrand(a)).toBe(DEFAULT_BRAND);
  });

  it("use the brand the drone reports, and remember it while the link is down", () => {
    useUavlink.setState({ links: [link(a, " Acme ")] });
    expect(droneBrand(a)).toBe("Acme");
    learnBoardNames([link(a, "Acme", "DF1")]);
    useUavlink.setState({ links: [] });
    expect(droneBrand(a)).toBe("Acme");
    expect(droneName(a)).toBe("DF1");
    // Renaming or reconnecting keeps it.
    rememberDrone(a, "North field");
    expect(droneBrand(a)).toBe("Acme");
    expect(droneName(a)).toBe("North field");
  });

  it("only drones of one brand make it the default everywhere", () => {
    learnBoardNames([link(a, "Acme")]);
    expect(defaultBrand()).toBe("Acme");
    expect(droneBrand(b)).toBe("Acme");
    learnBoardNames([link(b, "UAVcast")]);
    expect(defaultBrand()).toBe(DEFAULT_BRAND);
    expect(droneBrand(a)).toBe("Acme");
    expect(droneBrand(b)).toBe("UAVcast");
  });

  it("count an older drone that never says its brand as UAVcast", () => {
    learnBoardNames([link(a, "Acme")]);
    learnBoardNames([link(b, null, "DF2")]);
    expect(defaultBrand()).toBe(DEFAULT_BRAND);
    expect(droneBrand(b)).toBe(DEFAULT_BRAND);
    expect(droneBrand(a)).toBe("Acme");
  });

  it("cut a long brand", () => {
    learnBoardNames([link(a, "x".repeat(80))]);
    expect(droneBrand(a)).toHaveLength(24);
  });
});

describe("linkLabel", () => {
  it("never prints a full Connect ID", () => {
    expect(linkLabel(uav)).toBe(`${DEFAULT_BRAND} direct link (aaaa…aaaaaaaa)`);
    expect(linkLabel(uav)).not.toContain(a);
    setLinkName(uav, "DF3");
    expect(linkLabel(uav)).toBe(`${DEFAULT_BRAND} · DF3`);
  });

  it("names other links by their name, else their address", () => {
    expect(linkLabel("udpin:0.0.0.0:14550")).toContain("14550");
    setLinkName("udpin:0.0.0.0:14550", "Plane");
    expect(linkLabel("udpin:0.0.0.0:14550")).toBe("Plane");
    expect(linkLabel(null)).toBe("");
  });
});

describe("the top bar's link chip", () => {
  const vs = [
    { sysid: 1, link: "uavlink:" + "a".repeat(64) },
    { sysid: 2, link: "udpin:0.0.0.0:14551" },
  ];
  it("names the link the active vehicle is on, not the first link opened", () => {
    expect(chipLink("udpin:0.0.0.0:14550", vs, 1)).toBe(vs[0].link);
    expect(chipLink("udpin:0.0.0.0:14550", vs, 2)).toBe("udpin:0.0.0.0:14551");
  });
  it("falls back to the primary link without a known active vehicle", () => {
    expect(chipLink("udpin:0.0.0.0:14550", vs, undefined)).toBe("udpin:0.0.0.0:14550");
    expect(chipLink("udpin:0.0.0.0:14550", vs, 7)).toBe("udpin:0.0.0.0:14550");
  });
});
