// The 3D drone, loaded when it is first shown.
import { Component, lazy, Suspense, type ReactNode } from "react";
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
