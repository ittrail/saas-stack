/**
 * Where to go after a sign-in: a path of this portal, or nothing.
 *
 * The path arrives in a link that anybody can write, so it is read the way a
 * browser will read it. A browser drops tabs and line breaks and takes `\` for
 * `/`, so characters like these are refused instead of interpreted. What is
 * left has to stay on this origin and off `/auth/`, which would only send the
 * person round again or sign them out.
 *
 * The length is what a page's own address needs, with room to spare: it is kept
 * in the session of a person who has not signed in yet.
 */

const MAX_LENGTH = 2048;
const HERE = 'http://portal.invalid';

/** @returns {string | undefined} The path as it was given, or undefined. */
function returnPath(wanted) {
  if (typeof wanted !== 'string' || wanted.length > MAX_LENGTH) return undefined;
  if (!/^\/(?!\/)[^\\\s\p{Cc}]*$/u.test(wanted)) return undefined;
  let url;
  try {
    url = new URL(wanted, HERE);
  } catch {
    return undefined;
  }
  if (url.origin !== HERE || /^\/auth(?:\/|$)/i.test(url.pathname)) return undefined;
  return wanted;
}

module.exports = { returnPath };
