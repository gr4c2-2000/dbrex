/**
 * Installing the Aerospike client on demand.
 *
 * Reading records means speaking Aerospike's binary protocol, and the only
 * maintained implementation is a native module built against the C client.
 * Browsing a cluster — namespaces, sets, bins — runs on the info protocol and
 * needs none of this, so the command is for the point where someone actually
 * wants rows.
 */

import { installNativeModule } from './nativeModule';

export function installAerospike(configDir: string): Promise<number> {
  return installNativeModule(configDir, {
    package: 'aerospike',
    directory: 'aerospike',
    label: 'the Aerospike client',
    size: 'it compiles against the C client, so expect a few minutes',
    enables: 'Aerospike queries will work from the next query.',
    envVar: 'DBREX_AEROSPIKE',
  });
}
