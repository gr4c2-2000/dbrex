import { describe, expect, it } from 'vitest';
import {
  decodeInfoPayload,
  encodeInfoRequest,
  isInfoError,
  parseBinNames,
  parseInfoRecords,
  parseNamespaceList,
  payloadLength,
} from '../src/providers/aerospike-info';
import {
  AEROSPIKE_CAPABILITIES,
  META_COLUMNS,
  binNodes,
  emptyTableSql,
  jsonValue,
  materializeSql,
  recordToRow,
  setNodes,
  setsInSql,
  tableNameFor,
  type SetRef,
} from '../src/providers/aerospike';
import { aerospikeSearchPaths } from '../src/providers/aerospike-client';

describe('the info protocol frame', () => {
  it('declares the payload length in six bytes, after the version and the type', () => {
    // Not a 64-bit length: the top two bytes are version and type, which is why
    // this cannot be read or written as one 8-byte integer.
    const frame = encodeInfoRequest(['namespaces']);
    expect(frame[0]).toBe(2);
    expect(frame[1]).toBe(1);
    expect(payloadLength(frame)).toBe('namespaces\n'.length);
    expect(frame.subarray(8).toString()).toBe('namespaces\n');
  });

  it('terminates every command with a newline, including the last', () => {
    expect(encodeInfoRequest(['build', 'edition']).subarray(8).toString()).toBe('build\nedition\n');
  });

  it('reports no length until the whole header has arrived', () => {
    expect(payloadLength(Buffer.alloc(4))).toBeUndefined();
  });
});

describe('reading an info reply', () => {
  it('splits each line on the first tab, so a value may contain tabs', () => {
    const answers = decodeInfoPayload('namespaces\ttest;bar\nbuild\t7.1.0.0\n');
    expect(answers.get('namespaces')).toBe('test;bar');
    expect(answers.get('build')).toBe('7.1.0.0');
  });

  it('keeps a command that answered with nothing, rather than dropping it', () => {
    // "asked, answered empty" and "never asked" are different facts, and only
    // one of them means the namespace does not exist.
    const answers = decodeInfoPayload('sets/test\t\nbins\n');
    expect(answers.get('sets/test')).toBe('');
    expect(answers.get('bins')).toBe('');
    expect(answers.has('nothing')).toBe(false);
  });
});

describe('info value shapes', () => {
  it('reads a namespace list', () => {
    expect(parseNamespaceList('test;bar;')).toEqual(['test', 'bar']);
    expect(parseNamespaceList('')).toEqual([]);
  });

  it('reads set records and keeps counters it was not looking for', () => {
    const records = parseInfoRecords('ns=test:set=demo:objects=5:tombstones=0;ns=test:set=other:objects=1;');
    expect(records).toHaveLength(2);
    expect(records[0]).toEqual({ ns: 'test', set: 'demo', objects: '5', tombstones: '0' });
    expect(records[1]?.['set']).toBe('other');
  });

  it('tells bin names from the counters they share a list with', () => {
    const bins = parseBinNames('test:bin_names=3,bin_names_quota=65535,age,name,email;bar:bin_names=0;');
    expect(bins.get('test')).toEqual(['age', 'name', 'email']);
    expect(bins.get('bar')).toEqual([]);
  });
});

describe('a node that refused the command', () => {
  it('is told from a node that answered with nothing', () => {
    // `bins` was removed in server 7.0; a current cluster answers it with an
    // error, which parsed as data becomes a namespace called ERROR.
    expect(isInfoError('ERROR:4:unrecognized command')).toBe(true);
    expect(isInfoError('')).toBe(false);
    expect(isInfoError('test;bar')).toBe(false);
  });
});

describe('naming a set', () => {
  it('is bare inside the connection namespace and qualified outside it', () => {
    expect(tableNameFor('test', 'demo', 'test')).toBe('demo');
    expect(tableNameFor('other', 'demo', 'test')).toBe('other.demo');
  });
});

describe('which sets a statement reads', () => {
  const known: SetRef[] = [
    { namespace: 'test', set: 'demo', table: 'demo' },
    { namespace: 'test', set: 'users', table: 'users' },
    { namespace: 'other', set: 'demo', table: 'other.demo' },
  ];

  it('takes a name only after FROM or JOIN', () => {
    // A bin called `users` must not cause a scan of the set called `users`.
    expect(setsInSql('SELECT users FROM demo', known).map(r => r.table)).toEqual(['demo']);
  });

  it('finds a qualified set, which is only writable quoted', () => {
    expect(setsInSql('SELECT * FROM "other.demo"', known).map(r => r.table)).toEqual(['other.demo']);
  });

  it('finds both sides of a join, once each', () => {
    const sql = 'SELECT * FROM demo JOIN users ON demo.id = users.id JOIN demo d2 ON d2.id = users.id';
    expect(setsInSql(sql, known).map(r => r.table).sort()).toEqual(['demo', 'users']);
  });

  it('ignores a name that is not a set on this cluster', () => {
    expect(setsInSql('SELECT * FROM nothing_here', known)).toEqual([]);
  });
});

describe('the statements that build a table', () => {
  it('widens over records that carry different bins', () => {
    // Aerospike is schemaless per record: two records in one set routinely have
    // different bins, and without union_by_name the second shape fails the read.
    const sql = materializeSql('demo', '/tmp/x/demo.ndjson');
    expect(sql).toContain('union_by_name = true');
    expect(sql).toContain("read_json('/tmp/x/demo.ndjson'");
    expect(sql).toContain('CREATE OR REPLACE TABLE "demo"');
  });

  it('quotes a qualified set as one identifier, not as schema and table', () => {
    expect(materializeSql('other.demo', '/tmp/x.ndjson')).toContain('TABLE "other.demo"');
  });

  it('declares an empty set so a statement fails on the column, not the table', () => {
    const sql = emptyTableSql('demo', ['age', 'name']);
    expect(sql).toContain('_pk VARCHAR');
    expect(sql).toContain('"age" VARCHAR');
    expect(sql).toContain('"name" VARCHAR');
  });

  it('does not declare a bin twice when it collides with a metadata column', () => {
    expect(emptyTableSql('demo', ['_gen', 'age']).match(/_gen/g)).toHaveLength(1);
  });
});

describe('a record on its way to the spool file', () => {
  it('carries the metadata the cluster keeps about it', () => {
    const row = recordToRow({
      bins: { age: 41 },
      key: { key: 'u-1', digest: Buffer.from([0xde, 0xad]) },
      gen: 3,
      ttl: 100,
    });
    expect(row).toEqual({ _pk: 'u-1', _digest: 'dead', _gen: 3, _ttl: 100, age: 41 });
  });

  it('says nothing rather than guessing when the cluster never kept the key', () => {
    // Aerospike stores the digest always and the key itself only when the write
    // asked for it, so a null here is a fact about the write.
    const row = recordToRow({ bins: {}, key: { digest: Buffer.from([0x01]) } });
    expect(row['_pk']).toBeNull();
  });

  it('turns a blob bin into base64 rather than into a Buffer literal', () => {
    // `JSON.stringify(Buffer)` is `{"type":"Buffer","data":[...]}`, which would
    // reach the user as something the cluster does not hold.
    expect(jsonValue(Buffer.from('hi'))).toBe('aGk=');
  });

  it('turns a map bin into an object rather than into nothing', () => {
    // `JSON.stringify(new Map())` is `{}` — the data would vanish silently.
    expect(jsonValue(new Map<unknown, unknown>([['a', 1], [2, 'b']]))).toEqual({ a: 1, '2': 'b' });
  });

  it('walks into lists and nested maps', () => {
    expect(jsonValue([new Map([['k', Buffer.from('x')]]), 2])).toEqual([{ k: 'eA==' }, 2]);
  });

  it('keeps a bigint that does not fit a double as text', () => {
    expect(jsonValue(2n ** 62n)).toBe('4611686018427387904');
  });
});

describe('the tree', () => {
  const records = [
    { ns: 'test', set: 'demo', objects: '5' },
    { ns: 'other', set: 'elsewhere', objects: '1' },
  ];

  it('offers a runnable statement for a set, in the spelling that resolves', () => {
    const [node] = setNodes(records, 'test', 'test');
    expect(node?.name).toBe('demo');
    expect(node?.detail).toBe('5 records');
    expect(node?.query).toContain('FROM "demo"');
  });

  it('qualifies a set outside the connection namespace', () => {
    const [node] = setNodes(records, 'other', 'test');
    expect(node?.query).toContain('FROM "other.elsewhere"');
    expect(node?.insert).toBe('"other.elsewhere"');
  });

  it('lists only the sets of the namespace that was expanded', () => {
    expect(setNodes(records, 'test', 'test')).toHaveLength(1);
  });

  it('shows the metadata columns alongside the bins', () => {
    const names = binNodes({ names: ['age'], source: 'server' }).map(node => node.name);
    expect(names).toEqual(['_pk', '_digest', '_gen', '_ttl', 'age']);
  });

  it('marks a bin that is only known because it is indexed', () => {
    const [, , , , bin] = binNodes({ names: ['age'], source: 'sindex' });
    expect(bin?.detail).toBe('indexed bin');
  });

  it('says bins are not listed rather than showing none', () => {
    // Server 7.0 removed bin-name tracking, so a current cluster cannot answer
    // this at all. An empty list would read as "this set has no bins".
    const nodes = binNodes({ names: [], source: 'unknown' });
    expect(nodes).toHaveLength(META_COLUMNS.length + 1);
    expect(nodes.at(-1)?.name).toContain('not listed');
    expect(nodes.at(-1)?.insert).toBe('');
  });

  it('shows no extra node when the server genuinely reported an empty list', () => {
    expect(binNodes({ names: [], source: 'server' })).toHaveLength(META_COLUMNS.length);
  });
});

describe('what the provider claims it can do', () => {
  it('does not claim to stream, because a window is materialised first', () => {
    expect(AEROSPIKE_CAPABILITIES.streams).toBe(false);
  });

  it('does not claim to validate, because a set has no table until it is read', () => {
    expect(AEROSPIKE_CAPABILITIES.validate).toBe(false);
  });

  it('takes a row limit, which is what keeps a statement bounded', () => {
    expect(AEROSPIKE_CAPABILITIES.limit).toBe('limit');
  });
});

describe('finding the native client', () => {
  it('prefers an explicit path, then the installed copy, then its own dependencies', () => {
    const paths = aerospikeSearchPaths({ configDir: '/cfg', env: { DBREX_AEROSPIKE: '/opt/as' } });
    expect(paths[0]).toBe('/opt/as');
    expect(paths[1]).toBe('/cfg/aerospike/node_modules/aerospike');
    expect(paths[2]).toBe('aerospike');
  });

  it('skips the explicit path when it is not set', () => {
    expect(aerospikeSearchPaths({ configDir: '/cfg', env: {} })).toHaveLength(2);
  });
});
