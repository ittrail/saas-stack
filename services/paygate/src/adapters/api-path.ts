import { ValidationError } from '@saas-stack/shared';

/**
 * A path of a payment provider's API: apiPath`/products/${id}`.
 *
 * The requests carry the stack's own key, so a value can only ever fill the
 * place it stands in: one path segment or one query value. `.` and `..` have
 * no encoded form a URL parser would leave alone, and are refused.
 */
export function apiPath(strings: TemplateStringsArray, ...values: string[]): string {
  return strings.reduce((path, text, i) => {
    const value = String(values[i - 1] ?? '');
    if (value === '' || value === '.' || value === '..') throw new ValidationError('Not the id of a provider object');
    return path + encodeURIComponent(value) + text;
  });
}
