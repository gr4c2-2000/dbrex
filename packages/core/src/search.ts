/**
 * Matching for "where is the thing called roughly this?".
 *
 * Two modes, because they answer different questions. Fuzzy is what you want
 * when you half-remember a name: `prebsold` reaches `prebidsold_ab_deep`.
 * Regex is what you want when you know the shape: `^fact_.*_v[0-9]+$`.
 *
 * Both live here rather than in the daemon or the extension because both need
 * them. The daemon ranks what it crawled; the extension re-ranks what came
 * back as the user keeps typing, without a round trip per keystroke.
 *
 * Fuzzy is subsequence matching, which has a property worth exploiting: a
 * subsequence match is exactly what `LIKE '%p%r%e%b%'` means. So a provider
 * with an `information_schema` can push the filter into SQL and never ship the
 * names it would have thrown away — see `likeFor`.
 */

import { DbRexError } from './errors';

export type SearchMode = 'fuzzy' | 'regex';

export interface Match {
  /**
   * How well it matched, higher being better.
   *
   * The scale is arbitrary and comparable only within one matcher: it exists
   * to order hits against each other, not to be shown to anyone.
   */
  readonly score: number;
  /** Index just past the last character the pattern consumed. */
  readonly end: number;
}

export interface Matcher {
  /** Where and how well `text` matches, or undefined for no match. */
  match(text: string): Match | undefined;
}

/** Characters `LIKE` reads as wildcards, escaped with a backslash. */
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, '\\$&');
}

/**
 * The `LIKE` pattern that admits exactly what this matcher admits, or
 * undefined when the mode cannot be expressed as one.
 *
 * Exactly, not approximately: a prefilter that is merely close would either
 * drop hits the matcher wanted or quietly change what search means depending
 * on which provider answered. A regex has no `LIKE` equivalent, so it returns
 * undefined and the caller falls back to fetching names and filtering here.
 */
export function likeFor(pattern: string, mode: SearchMode): string | undefined {
  if (mode !== 'fuzzy') return undefined;
  const chars = [...pattern].filter(c => !/\s/.test(c));
  if (chars.length === 0) return '%';
  return `%${chars.map(escapeLike).join('%')}%`;
}

export function compileMatcher(pattern: string, mode: SearchMode): Matcher {
  return mode === 'regex' ? regexMatcher(pattern) : fuzzyMatcher(pattern);
}

/**
 * A bad regex is the user mid-typing, not a broken daemon.
 *
 * It arrives as `config` so the client can show the engine's own complaint
 * next to the input instead of an error box about an internal failure.
 */
function regexMatcher(pattern: string): Matcher {
  let re: RegExp;
  try {
    // Smart case, the same rule the editor's own find uses: an all-lowercase
    // pattern is a loose search, a pattern with a capital in it means it.
    re = new RegExp(pattern, /[A-Z]/.test(pattern) ? 'u' : 'iu');
  } catch (e) {
    throw new DbRexError('config', `not a valid regular expression: ${(e as Error).message}`, {
      hint: 'Switch to fuzzy matching, or fix the pattern.',
    });
  }
  return {
    match(text) {
      const found = re.exec(text);
      if (found === null) return undefined;
      return {
        // Earlier and longer wins, so `events` outranks `legacy_events_old`
        // for `events` without the pattern having to say so.
        score: 1000 - found.index * 4 - (text.length - found[0].length),
        end: found.index + found[0].length,
      };
    },
  };
}

const SEPARATOR = /[^A-Za-z0-9]/;

/**
 * Subsequence matching with the usual bonuses: a run of adjacent characters,
 * a hit at a word boundary, a hit at the very start.
 *
 * Whitespace in the pattern is dropped rather than matched, so a pattern
 * pasted out of a sentence still behaves. The search is over qualified names,
 * which never contain spaces.
 */
function fuzzyMatcher(pattern: string): Matcher {
  const needle = [...pattern.toLowerCase()].filter(c => !/\s/.test(c));
  if (needle.length === 0) return { match: () => ({ score: 0, end: 0 }) };

  return {
    match(text) {
      const lower = text.toLowerCase();
      let total = 0;
      let at = 0;
      let previous = -1;

      for (const char of needle) {
        const found = lower.indexOf(char, at);
        if (found === -1) return undefined;

        if (found === previous + 1) total += 8;           // adjacent run
        else if (found === 0) total += 6;                 // start of the name
        else if (SEPARATOR.test(lower[found - 1] ?? '')) total += 5;  // after _ . -
        else total += 1;

        // Characters skipped over are characters the user did not type; a hit
        // scattered across a long name is a worse answer than a tight one.
        total -= Math.min(found - at, 6);
        previous = found;
        at = found + 1;
      }

      // Shorter names win ties: `events` before `events_staging_backup_2019`.
      return { score: total * 10 - text.length, end: at };
    },
  };
}

/**
 * Score an object by its own name, falling back to its qualified name.
 *
 * Both, because the two are how people actually type. `prebid` is the name of
 * the thing; `loghost.preb` is the name of the thing plus where it lives, and
 * a search that only looked at bare names could not answer the second.
 *
 * The fallback carries one rule: the match must reach into the object's own
 * name. Without it, searching a warehouse for `events` returns every column of
 * every table called `events` — the pattern was satisfied entirely by the
 * parent path, and the column is not what was being looked for. With it, a hit
 * on a qualified name is always a hit on the object at the end of it.
 *
 * An own-name hit outranks a qualified-name hit, so typing a table's name
 * never buries it under the columns inside it.
 */
export function scoreObject(
  matcher: Matcher,
  path: readonly string[],
  name: string,
): number | undefined {
  const own = matcher.match(name);
  if (own !== undefined) return own.score + 5_000;
  if (path.length === 0) return undefined;

  const qualified = [...path, name].join('.');
  const found = matcher.match(qualified);
  if (found === undefined) return undefined;
  return found.end > qualified.length - name.length ? found.score : undefined;
}

/** Rank and cut. Stable within a score, so the caller's order survives ties. */
export function rank<T>(
  items: readonly T[],
  score: (item: T) => number | undefined,
  limit: number,
): T[] {
  const scored: { item: T; score: number; at: number }[] = [];
  items.forEach((item, at) => {
    const value = score(item);
    if (value !== undefined) scored.push({ item, score: value, at });
  });
  scored.sort((a, b) => (b.score - a.score) || (a.at - b.at));
  return scored.slice(0, limit).map(entry => entry.item);
}
