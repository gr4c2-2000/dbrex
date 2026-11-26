import { describe, expect, it } from 'vitest';
import { DbRexError, validateOptions, type ErrorCode, type FieldSpec, type SearchQuery } from '@dbrex/core';
import {
  classifyClickhouseError,
  clickhouseBrowseNodes,
  clickhouseBrowseQuery,
  clickhouseError,
  clickhousePosition,
  clickhouseProvider,
  clickhouseSearch,
  clickhouseSettings,
  columnsOfHeader,
  quoteClickhouseIdent,
  SEARCH_SCAN_ROWS,
} from '../src/providers/clickhouse';

function field(name: string): FieldSpec | undefined {
  return clickhouseProvider.fields.find(f => f.name === name);
}

describe('field declarations', () => {
  it('declares every option the provider reads, including the protocol knob', () => {
    expect(clickhouseProvider.fields.map(f => f.name).sort())
      .toEqual(['database', 'host', 'port', 'protocol', 'user']);
  });

  it('defaults the port to 8123 and the protocol to http', () => {
    expect(field('port')?.default).toBe(8123);
    expect(field('protocol')?.default).toBe('http');
    expect(field('user')?.default).toBe('default');
    expect(field('database')?.default).toBe('default');
  });

  it('substitutes $user/$home/$env in the identity fields only', () => {
    expect(field('user')?.substitute).toBe(true);
    expect(field('database')?.substitute).toBe(true);
    expect(field('host')?.substitute).toBeUndefined();
    expect(field('protocol')?.substitute).toBeUndefined();
  });

  it('describes every field for the wizard', () => {
    for (const f of clickhouseProvider.fields) {
      expect(f.description.length).toBeGreaterThan(10);
      expect(f.prompt).toBe(true);
    }
  });

  it('accepts a well-formed options bag and rejects anything else', () => {
    const fields = clickhouseProvider.fields;
    expect(validateOptions({ host: 'ch', port: 8443, user: 'ro', database: 'events', protocol: 'https' }, fields))
      .toEqual([]);
    expect(validateOptions({ host: 'ch', password: 'hunter2' }, fields))
      .toEqual([{ field: 'password', message: 'unknown option "password"' }]);
  });
});

describe('capabilities', () => {
  const caps = clickhouseProvider.capabilities;

  it('does not claim a server-side row limit it cannot enforce', () => {
    expect(caps.streams).toBe(true);
  });

  it('claims server-side cancellation, which KILL QUERY backs', () => {
    expect(caps.cancel).toBe('server');
  });

  it('claims LIMIT, plan-only EXPLAIN, browse, validate and settings passthrough', () => {
    expect(caps.limit).toBe('limit');
    expect(caps.explain).toBe('plan');
    expect(caps.browse).toBe(true);
    expect(caps.validate).toBe(true);
    expect(caps.settings).toBe(true);
  });

  it('offers dialect keywords', () => {
    expect(caps.keywords).toContain('PREWHERE');
    expect(caps.keywords).toContain('SELECT');
  });
});

describe('identifier quoting', () => {
  it('escapes with a backslash the way ClickHouse expects', () => {
    expect(quoteClickhouseIdent('events')).toBe('`events`');
    expect(quoteClickhouseIdent('we`ird')).toBe('`we\\`ird`');
    expect(quoteClickhouseIdent('back\\slash')).toBe('`back\\\\slash`');
  });
});

describe('introspection SQL', () => {
  it('lists user databases at the root', () => {
    const { sql, params } = clickhouseBrowseQuery([]);
    expect(sql).toContain('system.databases');
    expect(sql).toContain('{sys0:String}');
    expect(params).toEqual({ sys0: 'system', sys1: 'information_schema', sys2: 'INFORMATION_SCHEMA' });
  });

  it('binds the database and table instead of interpolating them', () => {
    const nasty = "ev'ents";
    const tables = clickhouseBrowseQuery([nasty]);
    expect(tables.sql).toContain('database = {database:String}');
    expect(tables.sql).not.toContain(nasty);
    expect(tables.params).toEqual({ database: nasty });

    const columns = clickhouseBrowseQuery([nasty, 'hi`ts']);
    expect(columns.sql).toContain('table = {table:String}');
    expect(columns.sql).not.toContain('hi`ts');
    expect(columns.params).toEqual({ database: nasty, table: 'hi`ts' });
  });

  it('refuses to go below a column', () => {
    try {
      clickhouseBrowseQuery(['events', 'hits', 'url']);
      expect.unreachable('should have thrown');
    } catch (e) {
      expect(DbRexError.is(e) && e.code).toBe('not_found');
    }
  });
});

describe('browse nodes', () => {
  it('shapes databases with a quoted insert', () => {
    expect(clickhouseBrowseNodes([], [['ev`ents']])).toEqual([
      { kind: 'database', name: 'ev`ents', hasChildren: true, insert: '`ev\\`ents`' },
    ]);
  });

  it('tells views from tables and shows the engine', () => {
    const rows = [['hits', 'MergeTree'], ['hits_v', 'View'], ['hits_mv', 'MaterializedView']];
    expect(clickhouseBrowseNodes(['events'], rows)).toEqual([
      {
        kind: 'table', name: 'hits', detail: 'MergeTree', hasChildren: true, insert: '`events`.`hits`',
        query: 'SELECT *\nFROM `events`.`hits`\nLIMIT 100',
      },
      {
        kind: 'view', name: 'hits_v', detail: 'View', hasChildren: true, insert: '`events`.`hits_v`',
        query: 'SELECT *\nFROM `events`.`hits_v`\nLIMIT 100',
      },
      {
        kind: 'view', name: 'hits_mv', detail: 'MaterializedView', hasChildren: true, insert: '`events`.`hits_mv`',
        query: 'SELECT *\nFROM `events`.`hits_mv`\nLIMIT 100',
      },
    ]);
  });

  it('puts the column type in the detail line', () => {
    expect(clickhouseBrowseNodes(['events', 'hits'], [['url', 'Nullable(String)']])).toEqual([
      { kind: 'column', name: 'url', detail: 'Nullable(String)', hasChildren: false, insert: '`url`' },
    ]);
  });
});

describe('result header', () => {
  it('pairs the names row with the types row', () => {
    expect(columnsOfHeader(['id', 'url'], ['UInt64', 'String'])).toEqual([
      { name: 'id', type: 'UInt64' },
      { name: 'url', type: 'String' },
    ]);
  });

  it('does not invent a type it was not given', () => {
    expect(columnsOfHeader(['id'], [])).toEqual([{ name: 'id', type: 'Unknown' }]);
  });
});

describe('per-query settings', () => {
  it('passes the caller settings through untouched', () => {
    expect(clickhouseSettings({ settings: { max_threads: 4, join_use_nulls: true } }))
      .toEqual({ max_threads: 4, join_use_nulls: true });
  });

  it('derives max_execution_time from the deadline, rounding up to a whole second', () => {
    expect(clickhouseSettings({ timeoutMs: 4200 })).toEqual({ max_execution_time: 5 });
    expect(clickhouseSettings({ timeoutMs: 10 })).toEqual({ max_execution_time: 1 });
  });

  it('never overrides an explicit max_execution_time', () => {
    expect(clickhouseSettings({ timeoutMs: 60_000, settings: { max_execution_time: 5 } }))
      .toEqual({ max_execution_time: 5 });
  });

  it('adds nothing when there is no deadline', () => {
    expect(clickhouseSettings(undefined)).toEqual({});
    expect(clickhouseSettings({ rowLimit: 100 })).toEqual({});
  });
});

describe('syntax error position', () => {
  it('converts the 1-based position ClickHouse reports to an offset', () => {
    const message = "Code: 62. DB::Exception: Syntax error: failed at position 8 ('FRM'): FRM hits.";
    expect(clickhousePosition(message)).toBe(7);
  });

  it('has no offset when the engine did not report one', () => {
    expect(clickhousePosition('Code: 60. DB::Exception: Table events.hits does not exist.')).toBeUndefined();
  });
});

describe('error classification', () => {
  /** Shaped like `ClickHouseError`: a numeric server code carried as a string. */
  const serverError = (code: string, message: string): Error =>
    Object.assign(new Error(`Code: ${code}. DB::Exception: ${message}`), { code, type: 'SERVER' });

  const socketError = (code: string, message: string): Error =>
    Object.assign(new Error(message), { code, syscall: 'connect' });

  const cases: ReadonlyArray<readonly [string, unknown, ErrorCode]> = [
    ['failed authentication', serverError('516', 'default: Authentication failed'), 'auth'],
    ['unknown user', serverError('192', "There is no user 'app' in user directories"), 'auth'],
    ['wrong password', serverError('193', 'Wrong password'), 'auth'],
    ['denied access', serverError('497', 'app: Not enough privileges'), 'auth'],
    ['syntax error', serverError('62', "Syntax error: failed at position 8 ('FRM')"), 'sql'],
    ['unknown table', serverError('60', 'Table events.hit does not exist'), 'sql'],
    ['unknown identifier', serverError('47', "Missing columns: 'urls'"), 'sql'],
    ['exceeded max_execution_time', serverError('159', 'Timeout exceeded: elapsed 61 seconds'), 'timeout'],
    ['socket timeout', serverError('209', 'Timeout: connect timed out'), 'timeout'],
    ['killed query', serverError('394', 'Query was cancelled'), 'cancelled'],
    ['server-side network failure', serverError('210', 'Connection refused'), 'network'],
    ['nothing listening', socketError('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:8123'), 'network'],
    ['bad hostname', socketError('ENOTFOUND', 'getaddrinfo ENOTFOUND ch.internal'), 'network'],
    ['untrusted certificate', socketError('SELF_SIGNED_CERT_IN_CHAIN', 'self signed certificate in chain'), 'network'],
    ['abort signal', Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }), 'cancelled'],
    [
      'server exception with no code parsed out',
      new Error('DB::Exception: Unknown expression identifier `usr`'),
      'sql',
    ],
    ['a bug of ours', new Error('cannot read properties of undefined'), 'internal'],
    ['not even an error', 42, 'internal'],
  ];

  for (const [name, error, code] of cases) {
    it(`maps ${name} to ${code}`, () => {
      expect(classifyClickhouseError(error)).toBe(code);
    });
  }
});

describe('error wrapping', () => {
  it('keeps the server exception code and names the connection', () => {
    const e = clickhouseError(
      Object.assign(new Error('Code: 62. DB::Exception: Syntax error'), { code: '62' }),
      'events',
    );
    expect(e).toBeInstanceOf(DbRexError);
    expect(e.code).toBe('sql');
    expect(e.details.nativeCode).toBe('62');
    expect(e.details.connection).toBe('events');
    expect(e.details.retryable).toBe(false);
  });

  it('marks an unreachable server retryable and hints at the address', () => {
    const e = clickhouseError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), 'events');
    expect(e.code).toBe('network');
    expect(e.details.retryable).toBe(true);
    expect(e.details.hint).toContain('protocol');
  });

  it('passes an DbRexError through untouched', () => {
    const original = new DbRexError('timeout', 'query exceeded its deadline');
    expect(clickhouseError(original, 'events')).toBe(original);
  });
});

describe('the default database does not scope the explorer', () => {
  // Same regression as MySQL: a connection's default database is for resolving
  // unqualified names, not for deciding what the schema tree may show. Browse
  // takes a path and nothing else, which is what makes that mistake impossible.
  it('lists every user database at the root, filtering only system ones', () => {
    const { sql, params } = clickhouseBrowseQuery([]);
    expect(params).toEqual({ sys0: 'system', sys1: 'information_schema', sys2: 'INFORMATION_SCHEMA' });
    expect(sql).not.toContain('{database:String}');
  });

  it('filters by the database the user expanded, not by a configured one', () => {
    const { params } = clickhouseBrowseQuery(['analytics']);
    expect(params).toEqual({ database: 'analytics' });
  });
});

describe('the driver giving up on its own', () => {
  it('files a bare "Timeout error." as a timeout, not as a bug in us', () => {
    // @clickhouse/client defaults to a 30-second request timeout and reports
    // hitting it with this message and no code, so it used to surface as
    // `internal` — indistinguishable from a crash.
    expect(classifyClickhouseError(new Error('Timeout error.'))).toBe('timeout');
    expect(classifyClickhouseError(new Error('socket hang up'))).toBe('timeout');
  });

  it('does not mistake a server message that merely mentions timeouts', () => {
    const serverSide = Object.assign(new Error('DB::Exception: Timeout error. while reading'), {
      code: '241',
    });
    expect(classifyClickhouseError(serverSide)).not.toBe('timeout');
  });
});

describe('searching for names', () => {
  interface Issued {
    readonly sql: string;
    readonly params: Record<string, string>;
  }

  /**
   * A stand-in for the session's own `rows`: it records the statement it was
   * handed and answers from whichever metadata table that statement names.
   */
  function reader(answers: { tables?: unknown[][]; columns?: unknown[][] }): {
    run: (sql: string, params: Record<string, string>) => Promise<unknown[][]>;
    issued: Issued[];
  } {
    const issued: Issued[] = [];
    return {
      issued,
      run: async (sql: string, params: Record<string, string>) => {
        issued.push({ sql, params });
        return (sql.includes('system.columns') ? answers.columns : answers.tables) ?? [];
      },
    };
  }

  const ask = (over: Partial<SearchQuery> = {}): SearchQuery => ({
    pattern: 'preb',
    mode: 'fuzzy',
    kinds: ['table', 'view', 'column', 'object'],
    limit: 100,
    ...over,
  });

  it('finds a table by a fuzzy pattern, under the path browse would take', async () => {
    const { run, issued } = reader({ tables: [['analytics', 'prebidsold_ab_deep', 'MergeTree']] });

    const { matches: found } = await clickhouseSearch(run, ask({ kinds: ['table', 'view'] }));

    // The node is the one the tree shows for that table, not a lookalike.
    expect(found).toEqual([{
      path: ['analytics'],
      node: clickhouseBrowseNodes(['analytics'], [['prebidsold_ab_deep', 'MergeTree']])[0],
    }]);
    // `path.concat(node.name)` is how the daemon addresses a hit, so it has to
    // be a path `browse` accepts.
    expect(clickhouseBrowseQuery([...found[0]!.path, found[0]!.node.name]).params)
      .toEqual({ database: 'analytics', table: 'prebidsold_ab_deep' });
    expect(issued).toHaveLength(1);
  });

  it('pushes the fuzzy pattern into the SQL as a bound LIKE prefilter', async () => {
    const { run, issued } = reader({ tables: [], columns: [] });

    await clickhouseSearch(run, ask({ pattern: 'a%b' }));

    expect(issued.map(i => i.sql.includes('system.tables'))).toEqual([true, false]);
    // Against the qualified name, not the bare one: a fuzzy pattern may span
    // the database and the table, and a prefilter on `name` alone would drop
    // those hits. See the same choice in the Trino provider.
    expect(issued[0]?.sql).toContain("concat(database, '.', name) LIKE {pattern:String}");
    expect(issued[1]?.sql).toContain("concat(database, '.', table, '.', name) LIKE {pattern:String}");
    for (const { sql, params } of issued) {
      // The pattern is a keystroke: it is bound rather than pasted into the
      // statement, and `likeFor` has escaped the wildcards it contains.
      expect(sql).not.toContain('a%b');
      expect(params['pattern']).toBe('%a%\\%%b%');
    }
  });

  it('keeps a hit whose pattern spans the database and the table', async () => {
    // What the qualified prefilter is for: `name LIKE '%a%n%a%l%…%'` would not
    // admit this row at all, and the hit the user was typing towards would be
    // gone before anything got scored.
    const { run, issued } = reader({ tables: [['analytics', 'prebidsold', 'MergeTree']] });

    const { matches: found } = await clickhouseSearch(run, ask({ pattern: 'analyticspreb', kinds: ['table'] }));

    expect(found.map(m => [m.path, m.node.name])).toEqual([[['analytics'], 'prebidsold']]);
    expect(issued[0]?.params['pattern']).toBe('%a%n%a%l%y%t%i%c%s%p%r%e%b%');
  });

  it('ships no name predicate for a regex but still bounds the scan', async () => {
    const { run, issued } = reader({
      tables: [['lake', 'prebid_sold', 'MergeTree'], ['lake', 'stg_prebid_sold', 'MergeTree']],
    });

    const { matches: found } = await clickhouseSearch(run, ask({ pattern: '^prebid_', mode: 'regex', kinds: ['table'] }));

    expect(found.map(m => m.node.name)).toEqual(['prebid_sold']);
    expect(issued).toHaveLength(1);
    for (const { sql, params } of issued) {
      expect(sql).not.toContain('LIKE');
      expect(sql).toContain(`LIMIT ${SEARCH_SCAN_ROWS}`);
      expect(params['pattern']).toBeUndefined();
    }
  });

  it('issues no column query when columns were not asked for', async () => {
    const { run, issued } = reader({
      tables: [['lake', 'prebid_sold', 'MergeTree']],
      columns: [['lake', 'prebid_sold', 'prebid_id', 'UInt64']],
    });

    const { matches: found } = await clickhouseSearch(run, ask({ pattern: 'prebid', kinds: ['table', 'view'] }));

    expect(issued).toHaveLength(1);
    expect(issued[0]?.sql).toContain('system.tables');
    expect(found.map(m => m.node.kind)).toEqual(['table']);
  });

  it('drops a view when only tables were asked for, though both live in system.tables', async () => {
    const { run } = reader({ tables: [['lake', 'hits', 'MergeTree'], ['lake', 'hits_v', 'View']] });

    const { matches: found } = await clickhouseSearch(run, ask({ pattern: 'hits', kinds: ['table'] }));

    expect(found.map(m => m.node.name)).toEqual(['hits']);
  });

  it('places a column under its database and table, and refuses one the pattern never reached', async () => {
    const { run } = reader({
      tables: [['main', 'events', 'MergeTree']],
      columns: [['main', 'events', 'payload', 'String'], ['main', 'events', 'events_count', 'UInt64']],
    });

    const { matches: found } = await clickhouseSearch(run, ask({ pattern: 'events' }));

    // `payload` is gone: searching for `events` must not return every column of
    // a table called `events`. That rule is `scoreObject`'s, not this file's.
    expect(found.map(m => [m.path, m.node.name])).toEqual([
      [['main'], 'events'],
      [['main', 'events'], 'events_count'],
    ]);
    expect(found[1]?.node).toEqual(clickhouseBrowseNodes(['main', 'events'], [['events_count', 'UInt64']])[0]);
  });

  it('cuts at the limit, best match first', async () => {
    const { run } = reader({
      tables: [
        ['lake', 'events_staging_backup_2019', 'MergeTree'],
        ['lake', 'events', 'MergeTree'],
        ['lake', 'events_v2', 'MergeTree'],
      ],
    });

    const { matches: found } = await clickhouseSearch(run, ask({ pattern: 'events', kinds: ['table'], limit: 2 }));

    expect(found.map(m => m.node.name)).toEqual(['events', 'events_v2']);
  });

  it('bounds the scan server-side rather than pulling a whole cluster back', async () => {
    // The bound is a `LIMIT` in the statement, which is the only place it can
    // be: a stub cannot enforce the server's half of the contract, so this
    // checks that the statement carries it and that a source which answers
    // with far more than was asked for still cannot flood the result.
    const tables = Array.from({ length: SEARCH_SCAN_ROWS * 2 }, (_, i) => ['lake', `events_${i}`, 'MergeTree']);
    const { run, issued } = reader({ tables });

    const { matches: found, incomplete } = await clickhouseSearch(
      run,
      ask({ pattern: 'events', kinds: ['table'], limit: 5 }),
    );

    expect(issued[0]?.sql).toContain(`LIMIT ${SEARCH_SCAN_ROWS}`);
    expect(found).toHaveLength(5);
    // A statement that came back exactly full was cut off, and saying the
    // search was complete would turn "I stopped looking" into "it is not here".
    expect(incomplete).toBe(true);
  });

  it('calls a search that reached the end of the metadata complete', async () => {
    const { run } = reader({ tables: [['lake', 'events', 'MergeTree']] });

    const { incomplete } = await clickhouseSearch(run, ask({ pattern: 'events', kinds: ['table'] }));

    expect(incomplete).toBe(false);
  });
});
