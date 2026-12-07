/**
 * Axyon's own logo (product brand), from the final logo set (Radd WIP/Axyon/axyon-logo-final).
 * A tenant's logo is shown by the app shell; this is only for saying the system is Axyon.
 * `tone="auto"` follows the app's light or dark theme; the files are outlined paths (no fonts).
 */
export function AxyonLogo({ kind = 'horizontal', tone = 'auto', height, className, alt = 'Axyon' }: {
  kind?: 'horizontal' | 'symbol' | 'wordmark';
  tone?: 'auto' | 'color' | 'dark';
  height: number;
  className?: string;
  alt?: string;
}) {
  // Width from each file's viewBox, so the image box is right before it loads.
  const ratio = kind === 'horizontal' ? 505.78 / 100 : kind === 'symbol' ? 162 / 100 : 541 / 100;
  const width = Math.round(height * ratio);
  const src = (t: 'color' | 'dark') => `/brand/axyon-${kind === 'symbol' ? 'symbol' : kind === 'wordmark' ? 'wordmark' : 'logo-horizontal'}-${t}.svg`;
  const cls = ['axyon-logo', className].filter(Boolean).join(' ');
  if (tone !== 'auto') return <img className={cls} src={src(tone)} width={width} height={height} alt={alt} />;
  return (
    <span className={cls} role="img" aria-label={alt}>
      <img className="on-light" src={src('color')} width={width} height={height} alt="" />
      <img className="on-dark" src={src('dark')} width={width} height={height} alt="" />
    </span>
  );
}
