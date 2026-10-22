/**
 * Finding the Aerospike client.
 *
 * Reading records means speaking Aerospike's binary protocol, and the only
 * maintained implementation is the official `aerospike` package — a native
 * module built against the C client. Bundling it would put a compiled artifact
 * per platform into an extension that every user downloads, which is the
 * mistake the DuckDB note next door describes paying for once already.
 *
 * So it is resolved at the moment a query needs it, from whichever exists:
 *
 *   1. `DBREX_AEROSPIKE` — an explicit path, for packagers and development.
 *   2. `<config dir>/aerospike/node_modules` — where `dbrex install-aerospike`
 *      puts it.
 *   3. The daemon's own dependencies — for a build that bundles it anyway.
 *
 * Browsing never needs any of this: namespaces, sets and bins come off the info
 * protocol, which is a socket and some string splitting. Only reading records
 * does. The sidebar therefore works the moment a connection is added, and the
 * native install is a decision made later, on purpose.
 */

import { createRequire } from 'node:module';
import * as path from 'node:path';
import { DbRexError } from '@dbrex/core';

/** One record as the client hands it back. */
export interface AerospikeRecord {
  readonly bins: Record<string, unknown>;
  readonly key?: {
    readonly key?: string | number | Buffer;
    readonly digest?: Buffer;
  };
  readonly gen?: number;
  readonly ttl?: number;
}

export interface AerospikeStreamLike {
  on(event: 'data', listener: (record: AerospikeRecord) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  abort(): void;
}

export interface AerospikeScanLike {
  concurrent?: boolean;
  nobins?: boolean;
  foreach(options?: Record<string, unknown>): AerospikeStreamLike;
}

export interface AerospikeClientLike {
  scan(namespace: string, set: string): AerospikeScanLike;
  close(release?: boolean): void;
}

export interface AerospikeConnectConfig {
  readonly hosts: readonly { readonly addr: string; readonly port: number }[];
  readonly user?: string;
  readonly password?: string;
  readonly policies?: Record<string, unknown>;
}

/** The slice of `aerospike` this provider uses. */
export interface AerospikeModule {
  connect(config: AerospikeConnectConfig): Promise<AerospikeClientLike>;
}

export interface AerospikeLocation {
  readonly configDir: string;
  readonly env?: NodeJS.ProcessEnv;
}

/** Where `install-aerospike` puts its copy. */
export function aerospikeInstallDir(configDir: string): string {
  return path.join(configDir, 'aerospike');
}

export function aerospikeSearchPaths(location: AerospikeLocation): string[] {
  const env = location.env ?? process.env;
  const explicit = env['DBREX_AEROSPIKE'];
  return [
    ...(explicit ? [explicit] : []),
    path.join(aerospikeInstallDir(location.configDir), 'node_modules', 'aerospike'),
    'aerospike',
  ];
}

/**
 * Load the client, or explain precisely how to get it.
 *
 * A `config` error rather than an `internal` one: nothing is broken, a
 * component simply has not been installed, and the hint says what to run.
 */
export async function loadAerospike(location: AerospikeLocation): Promise<AerospikeModule> {
  const attempts: string[] = [];

  for (const candidate of aerospikeSearchPaths(location)) {
    try {
      const require = createRequire(__filename);
      const loaded = require(candidate) as AerospikeModule;
      if (typeof loaded?.connect === 'function') return loaded;
      attempts.push(`${candidate}: loaded but has no connect()`);
    } catch (e) {
      attempts.push(`${candidate}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    }
  }

  throw new DbRexError('config', 'the Aerospike client is not installed, so records cannot be read', {
    hint: 'run `dbrex install-aerospike` once; browsing namespaces, sets and bins works without it',
    retryable: true,
  }, new Error(attempts.join('; ')));
}
