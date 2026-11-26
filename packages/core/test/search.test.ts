import { describe, expect, it } from 'vitest';
import { DbRexError } from '../src/errors';
import { compileMatcher, likeFor, rank, scoreObject } from '../src/search';

/** Best match first, for a given pattern over a given set of names. */
function order(pattern: string, mode: 'fuzzy' | 'regex', names: readonly string[]): string[] {
  const matcher = compileMatcher(pattern, mode);
  return rank(names, name => matcher.match(name)?.score, names.length);
}

describe('fuzzy matching', () => {
  it('reaches a name from characters scattered through it', () => {
    const matcher = compileMatcher('prebsold', 'fuzzy');
    expect(matcher.match('prebidsold_ab_deep')).toBeDefined();
  });

  it('refuses a name missing one of the characters', () => {
    const matcher = compileMatcher('prebzold', 'fuzzy');
    expect(matcher.match('prebidsold_ab_deep')).toBeUndefined();
  });

  it('respects the order the characters were typed', () => {
    const matcher = compileMatcher('solpreb', 'fuzzy');
    expect(matcher.match('prebidsold')).toBeUndefined();
  });

  it('ignores case in both directions', () => {
    const matcher = compileMatcher('PreBid', 'fuzzy');
    expect(matcher.match('prebidsold')).toBeDefined();
  });

  it('ranks a contiguous hit above a scattered one', () => {
    expect(order('events', 'fuzzy', ['e_v_e_n_t_s_x', 'events'])[0]).toBe('events');
  });

  it('ranks a word-boundary hit above one buried mid-word', () => {
    expect(order('deep', 'fuzzy', ['xxdeepxx', 'ab_deep'])[0]).toBe('ab_deep');
  });

  it('ranks the shorter name first when both match as tightly', () => {
    expect(order('events', 'fuzzy', ['events_staging_backup_2019', 'events'])[0]).toBe('events');
  });

  it('matches across a qualified name, so a schema can be typed too', () => {
    const matcher = compileMatcher('loghostpreb', 'fuzzy');
    expect(matcher.match('lakekeeper_loghost.loghost.prebidsold_ab_deep')).toBeDefined();
  });

  it('drops whitespace rather than requiring it', () => {
    const matcher = compileMatcher('preb sold', 'fuzzy');
    expect(matcher.match('prebidsold')).toBeDefined();
  });

  it('matches everything on an empty pattern', () => {
    expect(compileMatcher('', 'fuzzy').match('anything at all')).toEqual({ score: 0, end: 0 });
  });
});

describe('regex matching', () => {
  it('anchors when the pattern says to', () => {
    const matcher = compileMatcher('^fact_.*_v[0-9]+$', 'regex');
    expect(matcher.match('fact_sales_v2')).toBeDefined();
    expect(matcher.match('stg_fact_sales_v2')).toBeUndefined();
  });

  it('is case-insensitive for an all-lowercase pattern', () => {
    expect(compileMatcher('events', 'regex').match('EVENTS')).toBeDefined();
  });

  it('respects case once the pattern carries a capital', () => {
    expect(compileMatcher('Events', 'regex').match('events')).toBeUndefined();
  });

  it('ranks an earlier hit first', () => {
    expect(order('events', 'regex', ['legacy_events_old', 'events_v2'])[0]).toBe('events_v2');
  });

  it('reports a broken pattern as config, with a way out', () => {
    // Typing `(` is a normal keystroke on the way to `(a|b)`, so this has to
    // be a message next to the input and not a daemon failure.
    try {
      compileMatcher('(unclosed', 'regex');
      expect.unreachable('should have thrown');
    } catch (e) {
      expect(DbRexError.is(e)).toBe(true);
      expect((e as DbRexError).code).toBe('config');
      expect((e as DbRexError).details.hint).toContain('fuzzy');
    }
  });
});

describe('pushing the filter into SQL', () => {
  it('turns a fuzzy pattern into the LIKE that means the same thing', () => {
    expect(likeFor('preb', 'fuzzy')).toBe('%p%r%e%b%');
  });

  it('admits through LIKE exactly what the matcher admits', () => {
    // The whole point of the prefilter: a provider that applies it must not
    // drop a row the matcher would have scored, nor keep one it would not.
    const names = ['prebidsold_ab_deep', 'prebid', 'sold_preb', 'nothing_here', 'p_r_e_b'];
    const matcher = compileMatcher('preb', 'fuzzy');
    const like = likeFor('preb', 'fuzzy')!;
    const asRegex = new RegExp(
      `^${like.replace(/%/g, '.*').replace(/\\(.)/g, '$1')}$`,
      'is',
    );
    for (const name of names) {
      expect(asRegex.test(name)).toBe(matcher.match(name) !== undefined);
    }
  });

  it('escapes a pattern that itself contains LIKE wildcards', () => {
    expect(likeFor('a%_b', 'fuzzy')).toBe('%a%\\%%\\_%b%');
  });

  it('matches everything for an empty pattern', () => {
    expect(likeFor('', 'fuzzy')).toBe('%');
  });

  it('has nothing to push down for a regex', () => {
    expect(likeFor('^fact_', 'regex')).toBeUndefined();
  });
});

describe('ranking', () => {
  it('drops what does not match and keeps the rest in score order', () => {
    expect(rank([3, 1, 2, 0], n => (n === 0 ? undefined : n), 10)).toEqual([3, 2, 1]);
  });

  it('cuts at the limit', () => {
    expect(rank([1, 2, 3, 4], n => n, 2)).toEqual([4, 3]);
  });

  it('keeps the input order within an equal score', () => {
    expect(rank(['a', 'b', 'c'], () => 1, 3)).toEqual(['a', 'b', 'c']);
  });
});

describe('scoring an object by name and by where it lives', () => {
  const score = (pattern: string, path: readonly string[], name: string, mode: 'fuzzy' | 'regex' = 'fuzzy') =>
    scoreObject(compileMatcher(pattern, mode), path, name);

  it('matches an object by its own bare name', () => {
    expect(score('prebid', ['lakekeeper', 'loghost'], 'prebidsold_ab_deep')).toBeDefined();
  });

  it('matches an object by its schema plus its name', () => {
    expect(score('loghostpreb', ['lakekeeper', 'loghost'], 'prebidsold_ab_deep')).toBeDefined();
  });

  it('refuses a hit satisfied entirely by the parent path', () => {
    // Searching for `events` must not return every column of a table called
    // `events`: the pattern never reached the column's own name.
    expect(score('events', ['main', 'public', 'events'], 'payload')).toBeUndefined();
  });

  it('keeps a column whose own name is part of the pattern', () => {
    expect(score('eventspayload', ['main', 'public', 'events'], 'payload')).toBeDefined();
  });

  it('ranks an own-name hit above a qualified-name one', () => {
    const own = score('preb', ['lake', 'iceberg'], 'prebid_sold')!;
    const qualified = score('icebergsold', ['lake', 'iceberg'], 'prebid_sold')!;
    expect(own).toBeGreaterThan(qualified);
  });

  it('lets an anchored regex anchor on the object name, not on the path', () => {
    // `^prebid_` is a statement about the table, and a user who types it is
    // not also claiming the table sits at the root of the catalog.
    expect(score('^prebid_', ['lake', 'iceberg'], 'prebid_sold', 'regex')).toBeDefined();
  });

  it('still refuses what neither name matches', () => {
    expect(score('zzz', ['main'], 'events')).toBeUndefined();
  });
});
