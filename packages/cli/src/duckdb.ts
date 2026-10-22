/**
 * Installing DuckDB on demand.
 *
 * DuckDB's native binding is roughly 70 MB per platform, and the old extension
 * depended on all seven at once — that is where its 195 MB download came from,
 * paid by every user whether or not they ever opened a bucket. Here it is one
 * command, run once, only by people who query object stores.
 *
 * The mechanics are shared with the other on-demand native module; what is
 * specific to DuckDB is the package and what it switches on.
 */

import { installNativeModule } from './nativeModule';

export function installDuckDB(configDir: string): Promise<number> {
  return installNativeModule(configDir, {
    package: '@duckdb/node-api',
    directory: 'duckdb',
    label: 'DuckDB',
    size: 'about 70 MB',
    enables: 'Object-store queries will work from the next query.',
    envVar: 'DBREX_DUCKDB',
  });
}
