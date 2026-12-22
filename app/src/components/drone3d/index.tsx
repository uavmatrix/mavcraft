// The 3D drone, loaded when it is first shown.
import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import type { DroneModel } from "../../lib/droneModel";
import { useApp } from "../../lib/store";
import type { DroneStageProps } from "./DroneStage";

const Stage = lazy(() => import("./DroneStage"));

/** A picture that can't load or draw is left out; what is around it stays. */
class Guard extends Component<{ onFail?: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onFail?.();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function Drone3D(p: DroneStageProps) {
  return (
    <Guard onFail={p.onFail}>
      <Suspense fallback={<div className={p.className} />}>
        <Stage {...p} />
      </Suspense>
    </Guard>
  );
}

/** A still picture of the drone; nothing where 3D can't be drawn. */
export function DronePicture({ model, accent, w, h, className = "" }: { model: DroneModel; accent: string; w: number; h: number; className?: string }) {
  const light = useApp((s) => s.settings.theme === "light");
  const [src, setSrc] = useState<string | null>(null);
  const key = JSON.stringify(model);
  useEffect(() => {
    let on = true;
    void import("./snapshot")
      .then(({ snapshot }) => on && setSrc(snapshot(JSON.parse(key) as DroneModel, accent, light, w, h)))
      .catch(() => {});
    return () => {
      on = false;
    };
  }, [key, accent, light, w, h]);
  return src ? <img src={src} alt="" width={w} height={h} draggable={false} className={`${className} animate-[fade-in_.4s]`} /> : null;
}
