import { ValidationError } from '@saas-stack/shared';

/**
 * One value as ONE segment of a URL path.
 *
 * Percent-encoded, so that no `/`, `?` or `#` in it can end the segment or the
 * path: what was meant as "a part of this user" must not become the user. An
 * empty value and the dot segments cannot be encoded -- a URL parser resolves
 * `%2E%2E` like `..` -- so they are refused.
 */
export function pathSegment(value: string): string {
  if (value === '' || value === '.' || value === '..') {
    throw new ValidationError('Invalid identifier in the request path');
  }
  return encodeURIComponent(value);
}
