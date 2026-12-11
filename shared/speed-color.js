
export function speedTier(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 20) return 'slow';
  if (n < 50) return 'steady';
  if (n < 90) return 'fast';
  if (n <= 150) return 'blazing';
  return 'ultra';
}
