/**
 * Aerospike provider.
 *
 * Built in the shape of the Kafka provider, because it is the same problem: a
 * store with no schema of its own, and two mechanisms that share nothing but a
 * host and a password.
 *
 * 1. Browsing is the info protocol — a socket, eight bytes of header and some
 *    string splitting, in `aerospike-info.ts`. Namespaces, sets, bins and
 *    secondary indexes all come from there, so the sidebar works the moment the
 *    connection is added and nothing native is involved.
 * 2. Querying is DuckDB. A bounded window of records is scanned out of the set
 *    a statement names, landed in a DuckDB table called after that set, and
 *    then the statement runs verbatim. `SELECT * FROM demo LIMIT 100` is the
 *    whole of it, which is the point: the tree hands you a statement you can
 *    read, and it is real SQL rather than a dialect invented here.
 *
 * Aerospike has no query language of its own worth exposing. AQL is a separate
 * binary and speaks a SQL-shaped subset that only it understands; the wire
 * protocol offers key lookups, scans and secondary-index queries, which are
 * operations rather than a language. Turning a window into a table and letting
 * DuckDB do the rest means joins, aggregates and window functions work on it —
 * none of which Aerospike can do at all.
 *
 * What this is not: a key-value client. Every query reads a bounded window —
 * `sampleRecords` per set, newest-arbitrary rather than newest-first, because a
 * scan has no order — and nothing is kept between sessions. Point reads by
 * primary key are not here either: the digest is a RIPEMD-160 of the set name
 * and the key, and the hash is unavailable in current OpenSSL builds without
 * the legacy provider, so the native client owns that path or nobody does.
 *
 * The dangerous operation in this provider is the scan. A set in a production
 * namespace can hold billions of records, and a scan walks all of them server
 * side however few we keep. So the window is explicit, it is capped, and the
 * stream is aborted the moment it is full — and `sampleRecords` is the first
 * field anyone should set on a real cluster.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DbRexError,
  Options,
  capabilities,
  configDirFor,
  messageOf,
  type BrowseNode,
  type Capabilities,
  type Chunk,
  type Column,
  type ConnectionSpec,
  type Diagnostic,
  type Endpoint,
  type FieldSpec,
  type Provider,
  type ProviderIo,
  type QueryOptions,
  type QueryStats,
  type Session,
} from '@dbrex/core';
import { loadDuckDB, type DuckDBConnectionLike } from './duckdb';
import {
  loadAerospike,
  type AerospikeClientLike,
  type AerospikeRecord,
} from './aerospike-client';
import { info, isInfoError, parseBinNames, parseInfoRecords, parseNamespaceList } from './aerospike-info';

const CHUNK_ROWS = 500;
const INFO_TIMEOUT_MS = 8_000;

/**
 * How long a scan may run before it gives up.
 *
 * A scan that finds its window in the first thousand records finishes in
 * milliseconds; one against a cold, large set can run for minutes while the
 * cluster walks partitions that hold nothing we kept. This bounds the second
 * case, because in a sidebar it is indistinguishable from a hang.
 */
const SCAN_DEADLINE_MS = 60_000;

/** Ceiling on the window, whatever the connection asks for. */
const MAX_SAMPLE_RECORDS = 100_000;

const FIELDS: readonly FieldSpec[] = [
  { name: 'host', type: 'string', description: 'Any node of the cluster', required: true, prompt: true },
  { name: 'port', type: 'number', description: 'Info and service port', default: 3000, prompt: true },
  {
    name: 'user',
    type: 'string',
    description: 'User for an Enterprise cluster with security enabled; leave empty for Community',
    substitute: true,
    prompt: true,
  },
  {
    name: 'namespace',
    type: 'string',
    description: 'Namespace a bare set name refers to. A set elsewhere is written "namespace.set"',
    substitute: true,
    prompt: true,
  },
  {
    name: 'sampleRecords',
    type: 'number',
    description: 'Records scanned into the table per set. A scan walks the whole set server side, so keep this small',
    default: 1000,
    prompt: true,
  },
];

/**
 * DuckDB's dialect, because that is what runs the statement.
 *
 * No Aerospike vocabulary in here: by the time a statement is written the set
 * is a table, and the operations the wire protocol offers are not things anyone
 * types.
 */
const KEYWORDS: readonly string[] = [
  'SELECT', 'FROM', 'WHERE', 'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'OFFSET',
  'JOIN', 'LEFT JOIN', 'INNER JOIN', 'ON', 'USING', 'AS', 'AND', 'OR', 'NOT',
  'IN', 'LIKE', 'ILIKE', 'BETWEEN', 'IS NULL', 'IS NOT NULL', 'DISTINCT',
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
  'WITH', 'UNION ALL', 'ASC', 'DESC', 'CAST', 'TRY_CAST', 'COALESCE',
  'EPOCH_MS', 'STRFTIME', 'DATE_TRUNC', 'UNNEST', 'LIST', 'STRUCT_PACK',
  'JSON_EXTRACT', 'JSON_EXTRACT_STRING', 'TO_JSON', 'QUALIFY', 'EXCLUDE',
  'REPLACE', 'COLUMNS', 'OVER', 'PARTITION BY', 'ROW_NUMBER',
];

export const AEROSPIKE_CAPABILITIES: Capabilities = capabilities({
  limit: 'limit',
  // The window is materialised before DuckDB is, and DuckDB's `run()` hands
  // back a materialised result. Both are bounded; neither streams.
  streams: false,
  // The scan stream can be aborted, but a statement already running inside
  // DuckDB has no cooperative interrupt — which is the half a user is waiting
  // on when they press cancel.
  cancel: 'none',
  explain: 'none',
  browse: true,
  // Nothing can be checked before the set is read: until then there is no table
  // for a name to resolve against.
  validate: false,
  settings: false,
  keywords: KEYWORDS,
});

// ---------------------------------------------------------------------------
// Pure helpers. Everything that decides what gets read, what a column is called
// and what the tree says lives here, where a test can reach it without a
// cluster.
// ---------------------------------------------------------------------------

/**
 * Metadata columns, prefixed so a bin is unlikely to collide.
 *
 * `_pk` is present only when the record was written with `send_key` — Aerospike
 * stores the digest always and the key itself only on request, so a null here
 * means "the cluster never kept it", not "this record has no key".
 */
export const META_COLUMNS = ['_pk', '_digest', '_gen', '_ttl'] as const;

/** A set, as the provider addresses it. */
export interface SetRef {
  readonly namespace: string;
  readonly set: string;
  /** The DuckDB table name this set is read into. */
  readonly table: string;
}

/**
 * What a set is called in a statement.
 *
 * Bare inside the connection's own namespace, qualified outside it. One name
 * per set either way: registering a set under two spellings would make
 * `SELECT * FROM demo` and `SELECT * FROM "test.demo"` two tables holding two
 * windows of the same data.
 */
export function tableNameFor(namespace: string, set: string, defaultNamespace: string): string {
  return namespace === defaultNamespace ? set : `${namespace}.${set}`;
}

/** Escape a double-quoted DuckDB identifier. */
export function quoteAerospikeIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Escape a single-quoted DuckDB string literal. */
export function quoteAerospikeLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** The statement the tree offers for a set. */
export function aerospikeReadTemplate(table: string): string {
  return `SELECT *\nFROM ${quoteAerospikeIdent(table)}\nLIMIT 100`;
}

/**
 * Which known sets a statement refers to.
 *
 * Only after `FROM` or `JOIN`, so a set that happens to share its name with a
 * column does not cause a scan. This is a heuristic and says so: the
 * alternative is a SQL parser for the sake of deciding what to prefetch, and a
 * statement naming a set in some shape this misses fails with DuckDB's own
 * "table does not exist", which is a readable thing to fail with.
 *
 * A qualified set has a dot in it, so it is only reachable quoted. That is the
 * common case here rather than the exotic one, which is why the bare spelling
 * is matched last.
 */
export function setsInSql(sql: string, known: readonly SetRef[]): SetRef[] {
  const byTable = new Map(known.map(ref => [ref.table, ref]));
  const referenced = new Map<string, SetRef>();
  const pattern = /\b(?:from|join)\s+(?:"([^"]+)"|'([^']+)'|([A-Za-z_][\w$-]*))/gi;

  for (const match of sql.matchAll(pattern)) {
    const name = match[1] ?? match[2] ?? match[3];
    if (name === undefined) continue;
    const ref = byTable.get(name);
    if (ref !== undefined) referenced.set(ref.table, ref);
  }
  return [...referenced.values()];
}

/** The statement that turns a scanned window into a table. */
export function materializeSql(table: string, file: string): string {
  // `union_by_name` because Aerospike is schemaless per record: two records in
  // one set routinely carry different bins, and without this the second shape
  // fails the read instead of widening the table.
  const reader = `read_json(${quoteAerospikeLiteral(file)}, format = 'newline_delimited', union_by_name = true)`;
  return `CREATE OR REPLACE TABLE ${quoteAerospikeIdent(table)} AS SELECT * FROM ${reader}`;
}

/** An empty set still has to become a table, or the statement cannot run. */
export function emptyTableSql(table: string, bins: readonly string[]): string {
  const declared = [
    '_pk VARCHAR', '_digest VARCHAR', '_gen BIGINT', '_ttl BIGINT',
    ...bins
      .filter(bin => !(META_COLUMNS as readonly string[]).includes(bin))
      .map(bin => `${quoteAerospikeIdent(bin)} VARCHAR`),
  ];
  return `CREATE OR REPLACE TABLE ${quoteAerospikeIdent(table)} (${declared.join(', ')})`;
}

/**
 * A record, flattened into the row that is written to the spool file.
 *
 * Bins come back as whatever the client decoded them to, and two of those
 * shapes do not survive `JSON.stringify`: a blob bin is a Buffer, which
 * serialises as `{"type":"Buffer","data":[...]}`, and a map bin is a `Map`,
 * which serialises as `{}`. Both would reach the user as something that is not
 * what the cluster holds, which is worse than failing.
 */
export function recordToRow(record: AerospikeRecord): Record<string, unknown> {
  const row: Record<string, unknown> = {
    _pk: scalarKey(record.key?.key),
    _digest: record.key?.digest === undefined ? null : record.key.digest.toString('hex'),
    _gen: record.gen ?? null,
    _ttl: record.ttl ?? null,
  };
  for (const [bin, value] of Object.entries(record.bins)) row[bin] = jsonValue(value);
  return row;
}

function scalarKey(key: string | number | Buffer | undefined): string | number | null {
  if (key === undefined) return null;
  if (Buffer.isBuffer(key)) return key.toString('hex');
  return key;
}

export function jsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return value.toString('base64');
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (value instanceof Map) {
    // Aerospike map keys may be numbers; JSON object keys may not, so they are
    // stringified here rather than silently dropped by the serialiser.
    return Object.fromEntries([...value.entries()].map(([key, item]) => [String(key), jsonValue(item)]));
  }
  if (Array.isArray(value)) return value.map(jsonValue);
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, jsonValue(item)]));
  }
  return value;
}

/** Tree nodes for the namespaces of a cluster. */
export function namespaceNodes(names: readonly string[]): BrowseNode[] {
  return names.map(name => ({
    kind: 'database' as const,
    name,
    hasChildren: true,
    insert: name,
  }));
}

/** Tree nodes for the sets of one namespace. */
export function setNodes(
  records: readonly Record<string, string>[],
  namespace: string,
  defaultNamespace: string,
): BrowseNode[] {
  return records
    .filter(record => record['ns'] === namespace && typeof record['set'] === 'string')
    .map(record => {
      const set = record['set'] as string;
      const table = tableNameFor(namespace, set, defaultNamespace);
      const objects = record['objects'] ?? record['n_objects'];
      return {
        kind: 'table' as const,
        name: set,
        ...(objects === undefined ? {} : { detail: `${objects} records` }),
        hasChildren: true,
        insert: quoteAerospikeIdent(table),
        query: aerospikeReadTemplate(table),
      };
    });
}

/**
 * Where a bin list came from, which decides what the tree can honestly show.
 *
 * `server` is the `bins` info command, which existed while the server tracked
 * bin names against a quota. Server 7.0 removed both, so a current cluster
 * answers that command with `ERROR:4:unrecognized command` and there is no
 * list to ask for at all — bins are per record and nothing aggregates them.
 *
 * `sindex` is the fallback: a bin with a secondary index on it is named in
 * `sindex-list`, which is a real but partial answer. `unknown` is the rest, and
 * the tree says so rather than showing an empty list that reads as "this set
 * has no bins".
 */
export type BinSource = 'server' | 'sindex' | 'unknown';

export interface BinList {
  readonly names: readonly string[];
  readonly source: BinSource;
}

/**
 * Tree nodes for the bins of a namespace.
 *
 * Bins are a namespace-wide fact, not a per-set one: where the cluster tracks
 * them at all it tracks one list per namespace, so every set under it shows the
 * same list. A set holding only two of the namespace's forty bins cannot be
 * told apart from the outside without reading records.
 */
export function binNodes(bins: BinList): BrowseNode[] {
  const meta = META_COLUMNS.map(name => ({
    kind: 'column' as const,
    name,
    detail: 'record metadata',
    hasChildren: false,
    insert: quoteAerospikeIdent(name),
  }));

  const named = bins.names.map(name => ({
    kind: 'column' as const,
    name,
    detail: bins.source === 'sindex' ? 'indexed bin' : 'bin',
    hasChildren: false,
    insert: quoteAerospikeIdent(name),
  }));

  if (bins.source === 'server' || named.length > 0) return [...meta, ...named];

  // Saying nothing here would read as "this set has no bins", which is a
  // different and false claim. Inserting nothing on click, because there is no
  // identifier to insert.
  return [...meta, {
    kind: 'column' as const,
    name: 'bins are not listed by this server',
    detail: 'run the set\'s statement to see them',
    hasChildren: false,
    insert: '',
  }];
}

/** A failure from the cluster or from the client. */
export function aerospikeError(e: unknown, connection: string): DbRexError {
  if (DbRexError.is(e)) return e;
  const message = messageOf(e);

  // The client reports security failures as codes; the text carries the word.
  if (/not authenticated|authentication failed|invalid credential|role violation/i.test(message)) {
    return new DbRexError('auth', message, {
      connection,
      hint: 'set the password with `dbrex set-password`, or clear `user` for a Community cluster',
    });
  }
  if (/timeout|timed out/i.test(message)) {
    return new DbRexError('timeout', message, { connection, retryable: true });
  }
  return new DbRexError('network', message, { connection, retryable: true });
}

// ---------------------------------------------------------------------------

interface SessionConfig {
  readonly connection: string;
  readonly host: string;
  readonly port: number;
  readonly namespace: string;
  readonly user?: string | undefined;
  readonly password?: string | undefined;
  readonly sampleRecords: number;
}

class AerospikeSession implements Session {
  private duck: DuckDBConnectionLike | undefined;
  private opening: Promise<DuckDBConnectionLike> | undefined;
  private client: AerospikeClientLike | undefined;
  private connecting: Promise<AerospikeClientLike> | undefined;
  private spool: string | undefined;
  private readonly materialized = new Set<string>();

  constructor(
    private readonly config: SessionConfig,
    private readonly io: ProviderIo,
    private readonly configDir: string,
  ) {}

  async *query(sql: string, options: QueryOptions = {}): AsyncGenerator<Chunk, QueryStats, void> {
    const started = Date.now();
    const connection = await this.duckdb();

    // Whatever sets the statement names have to exist as tables before it runs.
    // Already-scanned ones are left alone: re-scanning on every keystroke would
    // walk the set again server side for a result the user did not ask to
    // change.
    for (const ref of setsInSql(sql, await this.knownSets(options.signal))) {
      if (!this.materialized.has(ref.table)) await this.materialize(ref, options.signal);
    }

    let result;
    try {
      result = await runDuck(connection, sql);
    } catch (e) {
      throw duckError(e, this.config.connection);
    }

    const limit = options.rowLimit;
    const kept = limit !== undefined && result.rows.length > limit ? result.rows.slice(0, limit) : result.rows;

    let announced = false;
    for (let at = 0; at < kept.length || !announced; at += CHUNK_ROWS) {
      yield announced
        ? { rows: kept.slice(at, at + CHUNK_ROWS) }
        : { columns: result.columns, rows: kept.slice(at, at + CHUNK_ROWS) };
      announced = true;
    }

    return {
      elapsedMs: Date.now() - started,
      truncated: kept.length < result.rows.length,
      rowsRead: kept.length,
    };
  }

  async browse(path: readonly string[]): Promise<BrowseNode[]> {
    const [namespace, set] = path;
    try {
      if (namespace === undefined) return namespaceNodes(await this.namespaces());
      if (set === undefined) return setNodes(await this.sets(namespace), namespace, this.config.namespace);
      if (path.length === 2) return binNodes(await this.bins(namespace));
      throw new DbRexError('not_found', `a set has nothing below a bin, asked for ${path.join('.')}`);
    } catch (e) {
      throw aerospikeError(e, this.config.connection);
    }
  }

  validate(_sql: string): Promise<Diagnostic[]> {
    // Declared unsupported; the daemon never calls this.
    return Promise.resolve([]);
  }

  async close(): Promise<void> {
    try {
      this.client?.close(false);
    } catch {
      /* a client that will not close is a client we are dropping anyway */
    }
    this.client = undefined;
    this.duck?.closeSync?.();
    this.duck = undefined;
    if (this.spool !== undefined) {
      await fs.promises.rm(this.spool, { recursive: true, force: true }).catch(() => { /* a temp dir that outlives us */ });
      this.spool = undefined;
    }
  }

  // ----------------------------------------------------------- the cluster

  private async ask(commands: readonly string[], signal?: AbortSignal): Promise<Map<string, string>> {
    return info({
      host: this.config.host,
      port: this.config.port,
      timeoutMs: INFO_TIMEOUT_MS,
      signal,
    }, commands);
  }

  private async namespaces(signal?: AbortSignal): Promise<string[]> {
    const answers = await this.ask(['namespaces'], signal);
    const value = answers.get('namespaces') ?? '';
    if (isInfoError(value)) {
      throw new DbRexError('network', `the node at ${this.config.host}:${String(this.config.port)} refused "namespaces"`, {
        connection: this.config.connection,
        hint: 'this is usually something other than an Aerospike node answering on that port',
      });
    }
    return parseNamespaceList(value);
  }

  private async sets(namespace: string, signal?: AbortSignal): Promise<Record<string, string>[]> {
    // `sets/<ns>` is the filtered form; a node that does not know it answers
    // with everything, which the caller filters anyway.
    const answers = await this.ask([`sets/${namespace}`], signal);
    return parseInfoRecords(answers.get(`sets/${namespace}`) ?? '');
  }

  /**
   * The bins of a namespace, and how much that answer is worth.
   *
   * `bins` first because a cluster old enough to answer it gives the complete
   * list. A current one refuses the command, and then the only bins anyone can
   * name without reading records are the indexed ones.
   */
  private async bins(namespace: string, signal?: AbortSignal): Promise<BinList> {
    const answers = await this.ask(['bins', `sindex-list:ns=${namespace}`], signal);

    const tracked = answers.get('bins') ?? '';
    if (tracked.length > 0 && !isInfoError(tracked)) {
      return { names: parseBinNames(tracked).get(namespace) ?? [], source: 'server' };
    }

    const indexes = answers.get(`sindex-list:ns=${namespace}`) ?? '';
    if (isInfoError(indexes)) return { names: [], source: 'unknown' };

    const indexed = [...new Set(
      parseInfoRecords(indexes)
        .map(record => record['bin'])
        .filter((bin): bin is string => typeof bin === 'string' && bin.length > 0),
    )];
    return indexed.length > 0 ? { names: indexed, source: 'sindex' } : { names: [], source: 'unknown' };
  }

  /** Every set on the cluster, with the table name a statement would use. */
  private async knownSets(signal?: AbortSignal): Promise<SetRef[]> {
    const answers = await this.ask(['sets'], signal);
    return parseInfoRecords(answers.get('sets') ?? '')
      .filter(record => typeof record['ns'] === 'string' && typeof record['set'] === 'string')
      .map(record => {
        const namespace = record['ns'] as string;
        const set = record['set'] as string;
        return { namespace, set, table: tableNameFor(namespace, set, this.config.namespace) };
      });
  }

  // ------------------------------------------------------------ the window

  private async materialize(ref: SetRef, signal?: AbortSignal): Promise<void> {
    const connection = await this.duckdb();
    const records = await this.scan(ref, signal);

    if (records.length === 0) {
      // An empty set is still a table, declared from the namespace's bin list
      // so a statement naming a column gets "no such column" rather than "no
      // such table" — the first is true, the second is not.
      const bins = await this.bins(ref.namespace, signal).catch(() => ({ names: [], source: 'unknown' as const }));
      await connection.run(emptyTableSql(ref.table, bins.names));
      this.materialized.add(ref.table);
      return;
    }

    const file = path.join(this.spoolDir(), `${ref.table.replace(/[^\w.-]/g, '_')}.ndjson`);
    await fs.promises.writeFile(
      file,
      `${records.map(record => JSON.stringify(recordToRow(record))).join('\n')}\n`,
      'utf8',
    );

    try {
      await connection.run(materializeSql(ref.table, file));
    } catch (e) {
      throw duckError(e, this.config.connection);
    }
    this.materialized.add(ref.table);
    this.io.log('debug', 'aerospike set materialised', {
      connection: this.config.connection,
      namespace: ref.namespace,
      set: ref.set,
      records: records.length,
    });
  }

  /**
   * Scan a set until the window is full, then stop.
   *
   * `abort()` is what keeps this bounded: without it the cluster walks every
   * partition of the set and hands over every record in it, and the window
   * would only be applied after all of them had crossed the network.
   */
  private async scan(ref: SetRef, signal?: AbortSignal): Promise<AerospikeRecord[]> {
    const client = await this.connect();
    const wanted = Math.min(this.config.sampleRecords, MAX_SAMPLE_RECORDS);
    const records: AerospikeRecord[] = [];

    return new Promise<AerospikeRecord[]>((resolve, reject) => {
      let settled = false;
      const scan = client.scan(ref.namespace, ref.set);
      const stream = scan.foreach({ totalTimeout: SCAN_DEADLINE_MS });

      const finish = (error?: unknown): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(deadline);
        try {
          stream.abort();
        } catch {
          /* already finished */
        }
        if (error !== undefined) reject(aerospikeError(error, this.config.connection));
        else resolve(records);
      };

      function onAbort(): void {
        finish(new DbRexError('cancelled', 'query cancelled'));
      }

      const deadline = setTimeout(() => {
        finish(new DbRexError('timeout', `the scan of ${ref.namespace}.${ref.set} did not finish within ${String(SCAN_DEADLINE_MS)} ms`, {
          connection: this.config.connection,
          hint: 'lower sampleRecords, or query a smaller set',
          retryable: true,
        }));
      }, SCAN_DEADLINE_MS);
      deadline.unref?.();

      stream.on('data', record => {
        if (settled) return;
        records.push(record);
        if (records.length >= wanted) finish();
      });
      stream.on('error', error => finish(error));
      stream.on('end', () => finish());

      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  // ------------------------------------------------------------ the pieces

  /** Only a query needs the native client, so only a query pays for finding it. */
  private connect(): Promise<AerospikeClientLike> {
    if (this.client !== undefined) return Promise.resolve(this.client);
    this.connecting ??= (async () => {
      const aerospike = await loadAerospike({ configDir: this.configDir });
      try {
        const client = await aerospike.connect({
          hosts: [{ addr: this.config.host, port: this.config.port }],
          ...(this.config.user === undefined ? {} : { user: this.config.user }),
          ...(this.config.password === undefined ? {} : { password: this.config.password }),
        });
        this.client = client;
        return client;
      } catch (e) {
        throw aerospikeError(e, this.config.connection);
      }
    })().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  /** Only a query needs DuckDB, so only a query pays for finding it. */
  private duckdb(): Promise<DuckDBConnectionLike> {
    if (this.duck !== undefined) return Promise.resolve(this.duck);
    this.opening ??= (async () => {
      const duckdb = await loadDuckDB({ configDir: this.configDir });
      const instance = await duckdb.DuckDBInstance.create(':memory:');
      const connection = await instance.connect();
      this.duck = connection;
      return connection;
    })().finally(() => { this.opening = undefined; });
    return this.opening;
  }

  private spoolDir(): string {
    if (this.spool === undefined) {
      this.spool = fs.mkdtempSync(path.join(os.tmpdir(), 'dbrex-aerospike-'));
      fs.chmodSync(this.spool, 0o700);
    }
    return this.spool;
  }
}

interface DuckResult {
  readonly columns: Column[];
  readonly rows: unknown[][];
}

async function runDuck(connection: DuckDBConnectionLike, sql: string): Promise<DuckResult> {
  const result = await connection.run(sql);
  const names = result.columnNames();
  const types = result.columnTypes().map(t => String(t));
  const rows = await result.getRows();
  return {
    columns: names.map((name, index) => ({ name, type: types[index] ?? 'UNKNOWN' })),
    rows: rows.map(row => row.map(duckValue)),
  };
}

/** DuckDB value to something a client can serialise. Integers arrive as `bigint`. */
function duckValue(value: unknown): unknown {
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value !== null && typeof value === 'object' && 'toString' in value && value.constructor !== Object && !Array.isArray(value)) {
    return String(value);
  }
  return value;
}

/** A DuckDB failure. Everything it rejects here is the statement. */
export function duckError(e: unknown, connection: string): DbRexError {
  if (DbRexError.is(e)) return e;
  const message = messageOf(e);
  const missing = /Table with name (\w+) does not exist/i.exec(message);
  return new DbRexError('sql', message, {
    connection,
    ...(missing === null ? {} : {
      hint: `"${missing[1]}" is not a set on this cluster; expand the connection to see what is`,
    }),
  });
}

export const aerospikeProvider: Provider = {
  id: 'aerospike',
  displayName: 'Aerospike',
  capabilities: AEROSPIKE_CAPABILITIES,
  fields: FIELDS,

  async open(spec: ConnectionSpec, endpoint: Endpoint, io: ProviderIo): Promise<Session> {
    const options = new Options(spec.options, spec.name);
    const user = options.str('user');

    // Only when there is a user. A Community cluster has no security at all,
    // and prompting for a password it would ignore trains people to type one.
    const password = user === undefined || user.length === 0
      ? undefined
      : await io.secret({ kind: 'password' });

    const namespace = options.str('namespace');
    if (namespace === undefined || namespace.length === 0) {
      throw new DbRexError('config', `"${spec.name}" has no namespace`, {
        connection: spec.name,
        hint: 'set `namespace` to the one a bare set name should mean; a set elsewhere is written "namespace.set"',
      });
    }

    // `endpoint` rather than the raw options, so an SSH tunnel is honoured for
    // the seed node. Note what a tunnel cannot do here: the native client asks
    // the cluster for its peers and connects to those directly, so a tunnelled
    // Aerospike works for browsing and for a single-node cluster, and needs
    // every node reachable for anything else.
    io.log('debug', 'aerospike session opened', {
      connection: spec.name,
      host: endpoint.host,
      port: endpoint.port,
      namespace,
      secured: password !== undefined,
    });

    return new AerospikeSession({
      connection: spec.name,
      host: endpoint.host,
      port: endpoint.port,
      namespace,
      user,
      password,
      sampleRecords: options.num('sampleRecords') ?? 1000,
    }, io, configDirFor({
      home: os.homedir(),
      tmpDir: os.tmpdir(),
      uid: typeof process.getuid === 'function' ? process.getuid() : 0,
    }));
  },
};
