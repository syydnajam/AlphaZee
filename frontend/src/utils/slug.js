/**
 * Generate a URL-safe slug from a title or name.
 * Mirrors backend NFKD ASCII normalization and hyphenation.
 */
export function slugify(value, maxLength = 100) {
  const normalized = String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const hyphenated = normalized
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!hyphenated) return '';
  return hyphenated.slice(0, maxLength).replace(/-+$/g, '');
}
