// Why a camera shows no live picture. Its last picture may still be on screen,
// under the HUD: that picture is dimmed (LOST_PICTURE), and this stands on a
// plate of its own above both, so a frozen picture can't pass for a live one.

/** For a picture that isn't live any more. */
export const LOST_PICTURE = "opacity-40";

/** Of a line, only its first paragraph: RTSP errors add another for debugging, which is in the log. */
export function VideoNotice({ text, lines = [], hud }: { text: string; lines?: (string | null | undefined)[]; hud: boolean }) {
  return (
    // Over a HUD it goes low, clear of the horizon and the flight state.
    <div data-testid="video-notice" className={`absolute inset-x-0 grid place-items-center px-4 pointer-events-none ${hud ? "bottom-[16%]" : "inset-y-0"}`}>
      <div className="max-w-full rounded-md bg-black/75 px-2.5 py-1 text-center">
        <div className="text-white text-sm">{text}</div>
        {lines.map((l, i) => l && <div key={i} className="text-white/70 text-xs mt-0.5 num break-all">{l.split("\n\n")[0]}</div>)}
      </div>
    </div>
  );
}
