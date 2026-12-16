/** The app mark: an aircraft leaving a loiter orbit. Source: app/branding/logo-mark.svg. */
export function LogoMark({ size = 20, className = "" }: { size?: number; className?: string }) {
  return (
    <svg viewBox="44 84 440 388" width={size} height={(size * 388) / 440} className={className} aria-hidden="true">
      <defs>
        <mask id="mavcraft-orbit-gap">
          <rect width="512" height="512" fill="#fff" />
          <circle cx="372" cy="170" r="80" fill="#000" />
        </mask>
      </defs>
      <g mask="url(#mavcraft-orbit-gap)">
        <g transform="rotate(-24 256 280)">
          <path fillRule="evenodd" fill="#ff7a1a" d="M68 280a188 112 0 1 0 376 0a188 112 0 1 0 -376 0Z M100 268a156 88 0 1 0 312 0a156 88 0 1 0 -312 0Z" />
        </g>
      </g>
      <g transform="translate(366 172) rotate(-58) scale(.42) translate(-256 -256)">
        <polygon points="256,88 408,424 256,344" fill="#d94a00" />
        <polygon points="256,88 104,424 256,344" fill="#ff7a1a" />
      </g>
    </svg>
  );
}
