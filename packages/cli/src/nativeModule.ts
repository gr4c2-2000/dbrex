/**
 * Installing a native module on demand.
 *
 * Two providers now need a compiled dependency that is too big to ship: DuckDB,
 * which is how object stores and Kafka run a statement, and the Aerospike
 * client, which is the only thing that speaks that cluster's binary protocol.
 * Bundling either means every user downloads it, including the ones who never
 * touch that kind of connection — which is the 195 MB mistake the DuckDB note
 * describes paying for once already.
 *
 * So each one is a command, run once, by the people who need it. They land in
 * the config directory rather than beside the extension, which replaces its own
 * directory wholesale on upgrade.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface NativeModuleSpec {
  /** npm package to install. */
  readonly package: string;
  /** Directory under the config directory to install into. */
  readonly directory: string;
  /** What it is called in a sentence. */
  readonly label: string;
  /** Rough download size, for the line printed before npm starts. */
  readonly size: string;
  /** What starts working once it is there. */
  readonly enables: string;
  /** Environment variable that points at an existing installation instead. */
  readonly envVar: string;
}

export async function installNativeModule(configDir: string, spec: NativeModuleSpec): Promise<number> {
  const target = path.join(configDir, spec.directory);
  fs.mkdirSync(target, { recursive: true });

  const installed = path.join(target, 'node_modules', spec.package);
  if (fs.existsSync(installed)) {
    process.stdout.write(`${spec.label} is already installed: ${installed}\n`);
    return 0;
  }

  process.stdout.write(`Installing ${spec.package} into ${target} (${spec.size})…\n`);

  const code = await new Promise<number>(resolve => {
    const child = spawn('npm', ['install', '--prefix', target, '--no-audit', '--no-fund', spec.package], {
      stdio: 'inherit',
    });
    child.on('error', () => resolve(127));
    child.on('exit', status => resolve(status ?? 1));
  });

  if (code !== 0) {
    process.stderr.write(
      `dbrex: npm could not install ${spec.label}.\n` +
      `  You can do it by hand: npm install --prefix ${target} ${spec.package}\n` +
      `  Or point ${spec.envVar} at an existing installation.\n`,
    );
    return code;
  }

  process.stdout.write(`${spec.label} installed. ${spec.enables}\n`);
  return 0;
}
