/** The Mavrix mark: an M drawn as a flight route through a waypoint. Source: app/branding/logo-mark.svg. */
export function LogoMark({ size = 20, className = "" }: { size?: number; className?: string }) {
  return (
    <svg viewBox="96 112 320 296" width={size} height={(size * 296) / 320} className={className} aria-hidden="true">
      <polyline points="132,372 132,148 256,288 380,148 380,372" fill="none" stroke="var(--primary)" strokeWidth="46" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx="256" cy="288" r="34" fill="var(--panel)" stroke="var(--fg)" strokeWidth="18" />
    </svg>
  );
}
