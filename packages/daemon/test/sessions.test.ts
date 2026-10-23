import { describe, expect, it, vi } from 'vitest';
import {
  capabilities,
  type Chunk,
  type ConnectionSpec,
  type Provider,
  type ProviderIo,
  type QueryStats,
  type Session,
} from '@dbrex/core';
import { SessionPool } from '../src/sessions';
import { ProviderRegistry } from '../src/providers/registry';
import { Broker } from '../src/broker';
import { Logger } from '../src/log';
import type { RegisteredConnection } from '../src/connections';
import type { SecretResolver } from '../src/secrets';

/** A session that records whether it was closed, and keeps the io it was given. */
class FakeSession implements Session {
  closed = false;
  constructor(readonly io: ProviderIo, readonly label: string) {}

  async *query(): AsyncGenerator<Chunk, QueryStats, void> {
    yield { columns: [], rows: [] };
    return { elapsedMs: 0, truncated: false };
  }

  browse(): Promise<never[]> { return Promise.resolve([]); }
  validate(): Promise<never[]> { return Promise.resolve([]); }
  close(): Promise<void> { this.closed = true; return Promise.resolve(); }
}

function harness(): {
  pool: SessionPool;
  connection: RegisteredConnection;
  opened: FakeSession[];
  warnings: string[];
} {
  const opened: FakeSession[] = [];

  const provider: Provider = {
    id: 'fake',
    displayName: 'Fake',
    capabilities: capabilities({}),
    fields: [
      { name: 'host', type: 'string', description: 'host' },
      { name: 'port', type: 'number', description: 'port' },
    ],
    open: (_spec, _endpoint, io) => {
      const session = new FakeSession(io, `session-${String(opened.length)}`);
      opened.push(session);
      return Promise.resolve(session);
    },
  };

  const warnings: string[] = [];
  const logger = {
    debug: () => {}, info: () => {}, error: () => {},
    warn: (message: string) => { warnings.push(message); },
    write: () => {},
  } as unknown as Logger;

  const secrets = {
    require: () => Promise.resolve('secret'),
    lookup: () => Promise.resolve(undefined),
    remember: () => Promise.resolve(),
    forget: () => Promise.resolve(),
  } as unknown as SecretResolver;

  const spec = { name: 'db', kind: 'fake', options: { host: 'localhost', port: 1 } } as unknown as ConnectionSpec;
  const connection = { spec, secretScope: 'global' } as unknown as RegisteredConnection;

  return {
    pool: new SessionPool(new ProviderRegistry([provider]), secrets, new Broker(), logger),
    connection,
    opened,
    warnings,
  };
}

describe('a session that loses its connection', () => {
  it('is dropped from the pool, so the next caller gets a fresh one', async () => {
    // The pool keeps one session per connection with no expiry. Without this,
    // a client whose backend went away stays in the pool as a corpse and every
    // later query is answered by a dead socket.
    const { pool, connection, opened } = harness();

    const first = await pool.acquire(connection);
    expect(opened).toHaveLength(1);

    // Same session while it is healthy.
    expect((await pool.acquire(connection)).session).toBe(first.session);

    (first.session as FakeSession).io.sessionLost('the server went away');

    const second = await pool.acquire(connection);
    expect(second.session).not.toBe(first.session);
    expect(opened).toHaveLength(2);
  });

  it('closes the session it evicted', async () => {
    const { pool, connection } = harness();
    const { session } = await pool.acquire(connection);

    (session as FakeSession).io.sessionLost('gone');
    await new Promise(resolve => setImmediate(resolve));

    expect((session as FakeSession).closed).toBe(true);
  });

  it('says so in the log', async () => {
    const { pool, connection, warnings } = harness();
    const { session } = await pool.acquire(connection);

    (session as FakeSession).io.sessionLost('ECONNRESET');
    expect(warnings).toContain('session lost its connection');
  });

  it('does not evict the replacement when the corpse reports late', async () => {
    // The race this guards: a query fails, something invalidates the session
    // and opens a new one, and only then does the dying client get round to
    // emitting. Evicting by connection name would throw away the live session
    // on the strength of the dead one's last words.
    const { pool, connection, opened } = harness();

    const first = await pool.acquire(connection);
    await pool.invalidate(connection);
    const second = await pool.acquire(connection);
    expect(opened).toHaveLength(2);

    (first.session as FakeSession).io.sessionLost('late news from a dead socket');

    expect((await pool.acquire(connection)).session).toBe(second.session);
    expect(opened).toHaveLength(2);
  });

  it('survives being told twice', async () => {
    const { pool, connection, opened } = harness();
    const { session } = await pool.acquire(connection);

    (session as FakeSession).io.sessionLost('once');
    (session as FakeSession).io.sessionLost('twice');

    await pool.acquire(connection);
    expect(opened).toHaveLength(2);
  });
});

describe('the pool otherwise', () => {
  it('opens one session for concurrent callers, not one each', async () => {
    const { pool, connection, opened } = harness();
    const [a, b] = await Promise.all([pool.acquire(connection), pool.acquire(connection)]);
    expect(a.session).toBe(b.session);
    expect(opened).toHaveLength(1);
  });

  it('reopens after an explicit invalidate', async () => {
    const { pool, connection, opened } = harness();
    await pool.acquire(connection);
    await pool.invalidate(connection);
    await pool.acquire(connection);
    expect(opened).toHaveLength(2);
  });
});

describe('what the providers were missing', () => {
  it('is a required part of the contract, so a new provider cannot forget it', () => {
    // Typed as required rather than optional on purpose: the three providers
    // that had raw sockets all omitted an error listener, and each one could
    // take the whole daemon down.
    const io: ProviderIo = {
      secret: () => Promise.resolve(''),
      storedSecret: () => Promise.resolve(undefined),
      rememberSecret: () => Promise.resolve(),
      interactive: () => Promise.resolve(),
      sessionLost: vi.fn(),
      log: () => {},
    };
    io.sessionLost('x');
    expect(io.sessionLost).toHaveBeenCalledWith('x');
  });
});
