/**
 * Searching a connection that cannot search itself.
 *
 * A provider with an `information_schema` implements `searchNodes` and answers
 * in a round trip or two. Everything else — Kafka, Aerospike, a directory, an
 * object store — only knows how to list one level, so the only way to find a
 * name is to walk the tree. This is that walk, with a budget.
 *
 * The budget is the whole design. An unbounded crawl of a warehouse is
 * thousands of round trips against live servers, and the one thing worse than
 * a search that misses something is a search that takes a minute and then
 * misses something anyway. So the walk is breadth-first, bounded three ways,
 * and says when it stopped early: breadth-first because the shallow names are
 * the ones people mean, and `incomplete` because hits found under a budget are
 * real while the absence of hits is not evidence.
 */

import {
  DbRexError,
  compileMatcher,
  scoreObject,
  type BrowseNode,
  type SearchMatch,
  type SearchQuery,
  type SearchResult,
  type Session,
} from '@dbrex/core';

/** Kinds whose children are worth walking into, given what is being looked for. */
function expandable(kind: BrowseNode['kind'], kinds: readonly BrowseNode['kind'][]): boolean {
  switch (kind) {
    case 'database':
    case 'schema':
    case 'container':
      return true;
    // A table's children are its columns, so descending into one is only
    // worth a round trip when columns are part of the answer. This is the
    // difference between one browse per schema and one per table.
    case 'table':
    case 'view':
      return kinds.includes('column');
    case 'column':
    case 'object':
      return false;
  }
}

export interface CrawlBudget {
  /** Hard cap on `browse` round trips. */
  readonly maxCalls: number;
  /** Paths browsed at once. */
  readonly concurrency: number;
  /** Wall clock from the first call. */
  readonly deadlineMs: number;
}

/**
 * Enough to reach every schema of a large warehouse and the tables in them,
 * and little enough that a search that finds nothing gives up in seconds
 * rather than hammering a shared cluster.
 */
export const DEFAULT_BUDGET: CrawlBudget = {
  maxCalls: 400,
  concurrency: 6,
  deadlineMs: 15_000,
};

/**
 * Walk a session's tree looking for names, breadth first.
 *
 * Collects every match it sees rather than stopping at `query.limit`, because
 * the caller ranks across connections and a per-connection cut would throw
 * away a better hit from a deeper level. The budget is what stops this, not
 * the limit.
 */
export async function crawlSearch(
  session: Session,
  query: SearchQuery,
  budget: CrawlBudget = DEFAULT_BUDGET,
): Promise<SearchResult> {
  const matcher = compileMatcher(query.pattern, query.mode);
  const started = Date.now();
  const matches: SearchMatch[] = [];

  let frontier: readonly string[][] = [[]];
  let calls = 0;
  let incomplete = false;

  while (frontier.length > 0) {
    if (Date.now() - started > budget.deadlineMs || calls >= budget.maxCalls) {
      incomplete = true;
      break;
    }

    const next: string[][] = [];
    // One level at a time, `concurrency` paths at a time within it.
    for (let at = 0; at < frontier.length; at += budget.concurrency) {
      if (Date.now() - started > budget.deadlineMs || calls >= budget.maxCalls) {
        incomplete = true;
        break;
      }
      const slice = frontier.slice(at, at + budget.concurrency);
      calls += slice.length;

      const levels = await Promise.all(slice.map(async path => {
        try {
          return { path, nodes: await session.browse(path) };
        } catch (e) {
          // One unreadable schema — a permission, a dropped table — must not
          // lose the hits found everywhere else. The caller only hears about a
          // connection that failed outright.
          if (DbRexError.is(e) && e.code === 'cancelled') throw e;
          return { path, nodes: [] as BrowseNode[] };
        }
      }));

      for (const { path, nodes } of levels) {
        for (const node of nodes) {
          if (query.kinds.includes(node.kind) && scoreObject(matcher, path, node.name) !== undefined) {
            matches.push({ path, node });
          }
          if (node.hasChildren && expandable(node.kind, query.kinds)) {
            next.push([...path, node.name]);
          }
        }
      }
    }
    if (incomplete) break;
    frontier = next;
  }

  return { matches, incomplete };
}

/** How a node is addressed, and what a pattern is matched against. */
export function qualify(path: readonly string[], node: BrowseNode): string {
  return [...path, node.name].join('.');
}
