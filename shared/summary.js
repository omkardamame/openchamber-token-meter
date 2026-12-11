
export function compact(value) {
  const n = Number(value) || 0;
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(n >= 10_000_000_000 ? 0 : 1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 100_000_000 ? 0 : 1)}M`;
  if (n >= 10_000) {
    const thousands = Math.round(n / 1_000);
    return thousands >= 1_000 ? `${(n / 1_000_000).toFixed(1)}M` : `${thousands}k`;
  }
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function percent(value, decimals = 0) {
  const n = Number(value) || 0;
  let text = (n * 100).toFixed(decimals);
  if (decimals > 0) text = text.replace(/\.?0+$/, '');
  return `${text}%`;
}

export function seconds(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return '—';
  if (n < 1_000) return `${Math.round(n)} ms`;
  return `${(n / 1_000).toFixed(n < 10_000 ? 1 : 0)} s`;
}

export function duration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 1_000) return '';
  const total = Math.floor(n / 1_000);
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`;
}
