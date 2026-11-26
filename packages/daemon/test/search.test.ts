/**
 * Searching across connections.
 *
 * Two layers, tested separately. `crawlSearch` is the fallback walk every
 * provider without an `information_schema` gets, and its whole job is to stay
 * inside a budget and admit when it did not finish. The server's `search` op
 * is the fan-out: which connections it is willing to open, how hits from
 * different connections are ranked against each other, and what it says about
 * the ones it skipped.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DbRexError,
  capabilities,
  type BrowseNode,
  type Chunk,
  type Provider,
  type QueryStats,
  type SearchMatch,
  type SearchQuery,
  type SearchResult,
  type Session,
} from '@dbrex/core';
import { DbRexClient } from '@dbrex/client';
import { Broker } from '../src/broker';
import { ConnectionRegistry } from '../src/connections';
import { Logger } from '../src/log';
import { ProviderRegistry } from '../src/providers/registry';
import { crawlSearch, qualify, type CrawlBudget } from '../src/search';
import { SecretResolver } from '../src/secrets';
import { Server, type ServerDeps } from '../src/server';
import { SessionPool } from '../src/sessions';
import { ResultStore } from '../src/store/results';
import { Vault } from '../src/vault';

const ALL_KINDS: readonly BrowseNode['kind'][] = ['table', 'view', 'column', 'object'];

function query(over: Partial<SearchQuery> = {}): SearchQuery {
  return { pattern: 'events', mode: 'fuzzy', kinds: ALL_KINDS, limit: 100, ...over };
}

/** A tree described as a map from a joined path to its children. */
function treeSession(
  tree: Readonly<Record<string, readonly BrowseNode[]>>,
  options: { readonly calls?: string[]; readonly failAt?: string } = {},
): Session {
  return {
    // eslint-disable-next-line require-yield
    async *query(): AsyncGenerator<Chunk, QueryStats, void> {
      throw new Error('not used');
    },
    async browse(at: readonly string[]) {
      const key = at.join('.');
      options.calls?.push(key);
      if (options.failAt === key) throw new DbRexError('internal', 'schema unreadable');
      return [...(tree[key] ?? [])];
    },
    async validate() { return []; },
    async close() { /* nothing to close */ },
  };
}

function db(name: string): BrowseNode {
  return { kind: 'database', name, hasChildren: true };
}
function schema(name: string): BrowseNode {
  return { kind: 'schema', name, hasChildren: true };
}
function table(name: string, hasChildren = true): BrowseNode {
  return { kind: 'table', name, hasChildren };
}
function column(name: string): BrowseNode {
  return { kind: 'column', name, hasChildren: false };
}

describe('crawling a provider that cannot search itself', () => {
  const warehouse = {
    '': [db('main'), db('archive')],
    'main': [schema('public'), schema('staging')],
    'main.public': [table('events'), table('users')],
    'main.staging': [table('events_tmp')],
    'archive': [schema('old')],
    'archive.old': [table('events_2019')],
    'main.public.events': [column('event_id'), column('payload')],
    'main.public.users': [column('user_id')],
  };

  it('finds a table several levels down without being told where to look', async () => {
    const { matches } = await crawlSearch(treeSession(warehouse), query({ pattern: 'events' }));
    expect(matches.map(m => qualify(m.path, m.node)).sort()).toEqual([
      'archive.old.events_2019',
      'main.public.events',
      'main.staging.events_tmp',
    ]);
  });

  it('reports a complete walk as complete', async () => {
    const { incomplete } = await crawlSearch(treeSession(warehouse), query());
    expect(incomplete).toBe(false);
  });

  it('does not descend into tables when no column is being looked for', async () => {
    const calls: string[] = [];
    await crawlSearch(treeSession(warehouse, { calls }), query({ kinds: ['table', 'view'] }));
    // The saving this exists for: one browse per schema, not one per table.
    expect(calls).not.toContain('main.public.events');
    expect(calls).toContain('main.public');
  });

  it('descends into tables once a column could be the answer', async () => {
    const calls: string[] = [];
    const { matches } = await crawlSearch(
      treeSession(warehouse, { calls }),
      query({ pattern: 'eventid', kinds: ALL_KINDS }),
    );
    expect(calls).toContain('main.public.events');
    expect(matches.map(m => qualify(m.path, m.node))).toEqual(['main.public.events.event_id']);
  });

  it('returns only the kinds asked for', async () => {
    const { matches } = await crawlSearch(treeSession(warehouse), query({ pattern: 'main', kinds: ['table'] }));
    // `main` is a database and matches the pattern, but a place is not an answer.
    expect(matches).toEqual([]);
  });

  it('keeps the hits it found when one schema cannot be read', async () => {
    const { matches } = await crawlSearch(
      treeSession(warehouse, { failAt: 'main.public' }),
      query({ pattern: 'events' }),
    );
    // One unreadable schema loses its own tables and nothing else.
    expect(matches.map(m => qualify(m.path, m.node))).toContain('archive.old.events_2019');
    expect(matches.map(m => qualify(m.path, m.node))).not.toContain('main.public.events');
  });

  it('stops at the call budget and says the answer is incomplete', async () => {
    const calls: string[] = [];
    const budget: CrawlBudget = { maxCalls: 2, concurrency: 1, deadlineMs: 10_000 };
    const { incomplete } = await crawlSearch(
      treeSession(warehouse, { calls }),
      query(),
      budget,
    );
    expect(calls.length).toBeLessThanOrEqual(2);
    expect(incomplete).toBe(true);
  });

  it('stops at the deadline and says the answer is incomplete', async () => {
    const slow: Session = {
      // eslint-disable-next-line require-yield
      async *query(): AsyncGenerator<Chunk, QueryStats, void> { throw new Error('not used'); },
      async browse(at) {
        await new Promise(r => setTimeout(r, 30));
        return at.length > 6 ? [] : [db(`level${at.length}`)];
      },
      async validate() { return []; },
      async close() { /* nothing */ },
    };
    const { incomplete } = await crawlSearch(slow, query(), {
      maxCalls: 1_000, concurrency: 1, deadlineMs: 60,
    });
    expect(incomplete).toBe(true);
  });

  it('propagates a cancellation rather than treating it as an unreadable node', async () => {
    const cancelling: Session = {
      // eslint-disable-next-line require-yield
      async *query(): AsyncGenerator<Chunk, QueryStats, void> { throw new Error('not used'); },
      async browse() { throw new DbRexError('cancelled', 'query cancelled'); },
      async validate() { return []; },
      async close() { /* nothing */ },
    };
    await expect(crawlSearch(cancelling, query())).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('refuses a broken regex before it browses anything', async () => {
    const calls: string[] = [];
    await expect(crawlSearch(treeSession(warehouse, { calls }), query({ pattern: '(oops', mode: 'regex' })))
      .rejects.toMatchObject({ code: 'config' });
    expect(calls).toEqual([]);
  });
});

// ------------------------------------------------------------------ the op

interface ProviderState {
  /** Patterns the native implementation was handed, in order. */
  readonly nativePatterns: string[];
  readonly browsed: string[];
  opened: number;
}

/**
 * A provider whose sessions hold one tree each, keyed by the connection's host
 * so two connections can hold different data.
 */
function treeProvider(
  state: ProviderState,
  trees: Readonly<Record<string, Readonly<Record<string, readonly BrowseNode[]>>>>,
  options: { readonly native?: boolean; readonly truncates?: boolean } = {},
): Provider {
  return {
    id: 'tree',
    displayName: 'Tree',
    capabilities: capabilities({ limit: 'limit', streams: true, browse: true }),
    fields: [{ name: 'host', type: 'string', description: 'Host', required: true }],
    async open(spec): Promise<Session> {
      state.opened++;
      const host = String(spec.options.host);
      const tree = trees[host] ?? {};
      const base = treeSession(tree, { calls: state.browsed });
      if (options.native !== true) return base;
      return {
        ...base,
        async searchNodes(q: SearchQuery): Promise<SearchResult> {
          state.nativePatterns.push(q.pattern);
          // Deliberately not the crawl: the test needs to see which path ran.
          const out: SearchMatch[] = [];
          for (const [key, nodes] of Object.entries(tree)) {
            const at = key === '' ? [] : key.split('.');
            for (const node of nodes) {
              if (q.kinds.includes(node.kind) && node.name.includes(q.pattern)) {
                out.push({ path: at, node });
              }
            }
          }
          return { matches: out.slice(0, q.limit), incomplete: options.truncates === true };
        },
      };
    },
  };
}

let home: string;
let server: Server | undefined;
let socketPath: string;
let state: ProviderState;
const clients: DbRexClient[] = [];

async function boot(options: { native?: boolean; truncates?: boolean } = {}): Promise<void> {
  state = { nativePatterns: [], browsed: [], opened: 0 };
  const providers = new ProviderRegistry([treeProvider(state, {
    'warehouse.example': {
      '': [schema('loghost')],
      'loghost': [table('prebidsold_ab_deep'), table('impressions')],
    },
    'lake.example': {
      '': [schema('iceberg')],
      'iceberg': [table('prebid_sold'), table('users')],
    },
  }, options)]);

  const logger = new Logger({ dir: path.join(home, 'logs'), level: 'error', retentionDays: 1, maxTotalBytes: 1e6, echo: false });
  const connections = new ConnectionRegistry(providers, { configDir: path.join(home, '.dbrex'), home, env: {} });
  const vault = Vault.open(path.join(home, '.dbrex'));
  const broker = new Broker({ timeoutMs: 3_000 });
  const secrets = new SecretResolver(vault, broker);
  const sessions = new SessionPool(providers, secrets, broker, logger);
  const store = new ResultStore(path.join(home, 'cache'), { mode: 'sliding', maxBytes: 50_000_000 });

  socketPath = path.join(home, 'run', 'dbrexd.sock');
  const deps: ServerDeps = {
    socketPath, version: '0.1.0-test', logger, providers, connections,
    sessions, secrets, store, broker, vault,
    showAgentResults: () => true,
  };
  server = new Server(deps);
  await server.listen();
}

async function connect(): Promise<DbRexClient> {
  const client = await DbRexClient.connect({ socketPath, role: 'ui', client: 'test' }, {});
  clients.push(client);
  return client;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'dbrex-search-'));
  fs.mkdirSync(path.join(home, '.dbrex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.dbrex', 'connections.json'), JSON.stringify({
    connections: [
      { name: 'warehouse', kind: 'tree', host: 'warehouse.example' },
      { name: 'lake', kind: 'tree', host: 'lake.example' },
    ],
  }));
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await server?.close();
  server = undefined;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('the search op', () => {
  it('searches a named connection and opens it to do so', async () => {
    await boot();
    const client = await connect();
    const found = await client.call({
      op: 'search', connections: ['warehouse'], pattern: 'prebsold', mode: 'fuzzy',
    });
    expect(found.hits.map(h => h.node.name)).toEqual(['prebidsold_ab_deep']);
    expect(found.hits[0]?.connection).toBe('warehouse');
    expect(found.hits[0]?.path).toEqual(['loghost']);
  });

  it('ranks hits from different connections against each other', async () => {
    await boot();
    const client = await connect();
    const found = await client.call({
      op: 'search', connections: ['warehouse', 'lake'], pattern: 'prebsold', mode: 'fuzzy',
    });
    // Both connections hold a table the pattern reaches; the tighter, shorter
    // name wins regardless of which connection was asked first.
    expect(found.hits.map(h => h.connection).sort()).toEqual(['lake', 'warehouse']);
    expect(found.hits[0]?.node.name).toBe('prebid_sold');
    expect(found.hits[0]?.connection).toBe('lake');
  });

  it('leaves an unopened connection alone and says it skipped it', async () => {
    await boot();
    const client = await connect();
    // Nothing has been browsed, so nothing is connected.
    const found = await client.call({ op: 'search', pattern: 'prebid', mode: 'fuzzy' });
    expect(found.hits).toEqual([]);
    expect(state.opened).toBe(0);
    expect(found.failures.map(f => f.connection).sort()).toEqual(['lake', 'warehouse']);
    expect(found.failures[0]?.message).toContain('not connected');
  });

  it('searches an already open connection when none is named', async () => {
    await boot();
    const client = await connect();
    await client.call({ op: 'browse', connection: 'lake', path: [] });
    const found = await client.call({ op: 'search', pattern: 'users', mode: 'fuzzy' });
    expect(found.hits.map(h => h.connection)).toEqual(['lake']);
    expect(found.failures.map(f => f.connection)).toEqual(['warehouse']);
  });

  it('prefers a provider that can search itself over crawling it', async () => {
    await boot({ native: true });
    const client = await connect();
    const found = await client.call({
      op: 'search', connections: ['warehouse'], pattern: 'impressions', mode: 'fuzzy',
    });
    expect(found.hits.map(h => h.node.name)).toEqual(['impressions']);
    expect(state.nativePatterns).toEqual(['impressions']);
    // The crawl browses the root to get started; the native path never does.
    expect(state.browsed).toEqual([]);
  });

  it('passes a native provider\'s own truncation through to the client', async () => {
    await boot({ native: true, truncates: true });
    const client = await connect();
    const found = await client.call({
      op: 'search', connections: ['warehouse'], pattern: 'impressions', mode: 'fuzzy',
    });
    // The hit is real; what is not real is the idea that nothing else matched.
    expect(found.hits.map(h => h.node.name)).toEqual(['impressions']);
    expect(found.incomplete).toBe(true);
  });

  it('matches by regular expression when asked', async () => {
    await boot();
    const client = await connect();
    const found = await client.call({
      op: 'search', connections: ['warehouse', 'lake'], pattern: '^prebid_', mode: 'regex',
    });
    expect(found.hits.map(h => h.node.name)).toEqual(['prebid_sold']);
  });

  it('reports a broken regular expression as config, not as a failed connection', async () => {
    await boot();
    const client = await connect();
    await expect(client.call({
      op: 'search', connections: ['warehouse'], pattern: '(unclosed', mode: 'regex',
    })).rejects.toMatchObject({ code: 'config' });
  });

  it('cuts at the limit and says it did', async () => {
    await boot();
    const client = await connect();
    const found = await client.call({
      op: 'search', connections: ['warehouse'], pattern: '', mode: 'fuzzy', limit: 1,
    });
    expect(found.hits).toHaveLength(1);
    expect(found.truncated).toBe(true);
  });

  it('answers with only the kinds asked for', async () => {
    await boot();
    const client = await connect();
    const found = await client.call({
      op: 'search', connections: ['warehouse'], pattern: 'loghost', mode: 'fuzzy', kinds: ['table'],
    });
    expect(found.hits).toEqual([]);
  });

  it('reports a connection that failed outright without losing the others', async () => {
    await boot();
    const client = await connect();
    const found = await client.call({
      op: 'search', connections: ['warehouse', 'nonexistent'], pattern: 'impressions', mode: 'fuzzy',
    });
    expect(found.hits.map(h => h.node.name)).toEqual(['impressions']);
    expect(found.failures.map(f => f.connection)).toEqual(['nonexistent']);
  });
});
