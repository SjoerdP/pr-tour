import { createHash } from 'node:crypto';

/**
 * The first 16 hex digits of the SHA-1 of `text`. Problem keys hold a line's text this way:
 * a long line would make a key too long to save a mark.
 */
export function shortHash(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 16);
}
