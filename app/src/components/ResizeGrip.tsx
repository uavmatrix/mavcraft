/** The grip pill in the middle of a `.resize-edge`; styles live in styles.css. */
export function ResizeGrip() {
  return (
    <span className="resize-grip" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}
