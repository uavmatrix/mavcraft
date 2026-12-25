const urls = import.meta.glob<string>("../assets/flags/*.svg", { eager: true, query: "?url", import: "default" });

/**
 * A small country flag ("no") for the language picker. Pictures instead of
 * flag emoji, because Windows shows those as letters. They are small enough
 * for Vite to build them into the app's code. Decorative: the language's name
 * always stands beside it.
 */
export function Flag({ code }: { code: string }) {
  return <img src={urls[`../assets/flags/${code}.svg`]} alt="" draggable={false} className="h-3 w-[18px] shrink-0 rounded-[2px] ring-1 ring-line" />;
}
