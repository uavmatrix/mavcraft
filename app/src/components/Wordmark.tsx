import branding from "../branding.json";

/**
 * The product wordmark from branding.toml: the short name with its accent
 * (`wordmark_accent`, the end of the name) in the primary colour. `full` adds
 * the rest of the display name (" GCS") in a lighter weight.
 */
export function Wordmark({ full = false, className = "" }: { full?: boolean; className?: string }) {
  const short = branding.shortName;
  const accent = branding.wordmarkAccent && short.endsWith(branding.wordmarkAccent) ? branding.wordmarkAccent : "";
  const rest = full && branding.name.startsWith(short) ? branding.name.slice(short.length) : "";
  return (
    <span className={`font-semibold tracking-tight ${className}`} aria-label={full ? branding.name : short}>
      {short.slice(0, short.length - accent.length)}
      {accent && <span className="text-primary">{accent}</span>}
      {rest && <span className="font-normal text-muted">{rest}</span>}
    </span>
  );
}
