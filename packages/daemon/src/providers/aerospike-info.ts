/**
 * Aerospike's info protocol.
 *
 * The cluster answers two kinds of question on two different protocols. Records
 * come back over the binary one, which needs the native client; everything
 * *about* the cluster — namespaces, sets, bins, secondary indexes, versions —
 * comes back over this one, which is a length-prefixed header followed by
 * newline-separated text commands.
 *
 * That split is why this file exists separately. The schema tree runs entirely
 * on what is below: a socket, eight bytes of header, and some string splitting.
 * So a connection is browsable the moment it is added, before anything native
 * has been installed — the same promise the object store and Kafka providers
 * make, for the same reason.
 *
 * The framing is fixed and has been for the life of the protocol: one version
 * byte, one type byte, then the payload length as a 48-bit big-endian integer.
 * Replies are `command<TAB>value` lines, and a value is usually a `;`-separated
 * list of `:`-separated `key=value` pairs — a shape regular enough to parse
 * once here rather than at each call site.
 */

import * as net from 'node:net';
import { DbRexError } from '@dbrex/core';

const PROTO_VERSION = 2;
const INFO_MESSAGE_TYPE = 1;
const HEADER_BYTES = 8;

/**
 * Largest reply we will assemble.
 *
 * `statistics` on a busy node is tens of kilobytes and `sets` on a namespace
 * with many sets can be larger. The cap is here so a malformed length field
 * cannot make the daemon allocate indefinitely, not because a real reply ever
 * approaches it.
 */
const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;

export interface InfoTarget {
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

/** Frame one or more info commands. */
export function encodeInfoRequest(commands: readonly string[]): Buffer {
  const body = Buffer.from(commands.map(command => `${command}\n`).join(''), 'utf8');
  const header = Buffer.alloc(HEADER_BYTES);
  header[0] = PROTO_VERSION;
  header[1] = INFO_MESSAGE_TYPE;
  // Six bytes, big endian. Not a 64-bit field: the top two bytes are the
  // version and the type, which is why this cannot be a plain readBigUInt64.
  header.writeUIntBE(body.length, 2, 6);
  return Buffer.concat([header, body]);
}

/** Payload length declared by a reply header, or undefined if it is not here yet. */
export function payloadLength(header: Buffer): number | undefined {
  if (header.length < HEADER_BYTES) return undefined;
  return header.readUIntBE(2, 6);
}

/**
 * Split a reply into the commands that were asked and the values that came
 * back.
 *
 * A command with no value answers with the name and nothing after the tab;
 * some older builds omit the tab entirely. Both mean the same thing — asked,
 * answered with nothing — so both land as an empty string rather than as a
 * missing key, which would make "no such namespace" indistinguishable from
 * "never asked".
 */
export function decodeInfoPayload(text: string): Map<string, string> {
  const answers = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (line.length === 0) continue;
    const tab = line.indexOf('\t');
    if (tab === -1) answers.set(line, '');
    else answers.set(line.slice(0, tab), line.slice(tab + 1));
  }
  return answers;
}

/**
 * `ns=test:set=demo:objects=5;ns=test:set=other:objects=1;`
 *
 * Unknown keys are kept rather than mapped onto a declared shape: the set of
 * counters differs between server versions, and a provider that only reads
 * three of them should not be the reason the other twenty are dropped.
 */
export function parseInfoRecords(value: string): Record<string, string>[] {
  const records: Record<string, string>[] = [];
  for (const entry of value.split(';')) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const record: Record<string, string> = {};
    for (const pair of trimmed.split(':')) {
      const equals = pair.indexOf('=');
      if (equals === -1) continue;
      record[pair.slice(0, equals)] = pair.slice(equals + 1);
    }
    if (Object.keys(record).length > 0) records.push(record);
  }
  return records;
}

/**
 * True when the node refused the command rather than answering it.
 *
 * Any command can come back as `ERROR:4:unrecognized command`, and several do:
 * `bins` was removed in server 7.0 along with bin-name quotas, so a cluster
 * answers it with an error rather than with nothing. Parsed as a value that
 * would become a namespace called `ERROR`, which is how a removed command turns
 * into a tree node that looks like data.
 */
export function isInfoError(value: string): boolean {
  return value.startsWith('ERROR') || value.startsWith('FAIL');
}

/** `test;bar` — the one info value that is a bare list. */
export function parseNamespaceList(value: string): string[] {
  return value.split(';').map(name => name.trim()).filter(name => name.length > 0);
}

/**
 * `test:bin_names=3,bin_names_quota=65535,age,name,email;bar:bin_names=0;`
 *
 * The counters and the bin names share one comma-separated list, distinguished
 * only by the counters being assignments. Aerospike also allows a bin called
 * anything, so a bin genuinely named `x=y` would be read as a counter — which
 * is a trade the protocol forces, not a choice made here.
 */
export function parseBinNames(value: string): Map<string, string[]> {
  const byNamespace = new Map<string, string[]>();
  for (const entry of value.split(';')) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const colon = trimmed.indexOf(':');
    if (colon === -1) continue;
    const names = trimmed.slice(colon + 1)
      .split(',')
      .map(token => token.trim())
      .filter(token => token.length > 0 && !token.includes('='));
    byNamespace.set(trimmed.slice(0, colon), names);
  }
  return byNamespace;
}

/**
 * Ask the cluster, once.
 *
 * A connection per request rather than a pooled one: info calls happen when a
 * tree node is expanded, seconds apart at most, and a socket held open for that
 * is a socket to notice dying. The native client keeps its own pool for the
 * path where that matters.
 */
export async function info(
  target: InfoTarget,
  commands: readonly string[],
): Promise<Map<string, string>> {
  const payload = await request(target, encodeInfoRequest(commands));
  return decodeInfoPayload(payload);
}

function request(target: InfoTarget, message: Buffer): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = net.connect({ host: target.host, port: target.port });
    const chunks: Buffer[] = [];
    let received = 0;
    let expected: number | undefined;
    let settled = false;

    const finish = (error?: Error, value?: string): void => {
      if (settled) return;
      settled = true;
      target.signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      if (error) reject(error);
      else resolve(value ?? '');
    };

    function onAbort(): void {
      finish(new DbRexError('cancelled', 'cancelled', { connection: target.host }));
    }

    socket.setTimeout(target.timeoutMs, () => {
      finish(new DbRexError('timeout', `Aerospike did not answer within ${String(target.timeoutMs)} ms`, {
        hint: `check that ${target.host}:${String(target.port)} is the info port, which is usually 3000`,
        retryable: true,
      }));
    });

    socket.on('error', error => {
      finish(new DbRexError('network', `cannot reach Aerospike at ${target.host}:${String(target.port)}`, {
        hint: 'the info port is 3000 by default and is not the same as the service port in a TLS setup',
        retryable: true,
      }, error));
    });

    socket.on('connect', () => socket.write(message));

    socket.on('data', chunk => {
      chunks.push(chunk);
      received += chunk.length;

      if (expected === undefined) {
        if (received < HEADER_BYTES) return;
        expected = payloadLength(Buffer.concat(chunks));
        if (expected === undefined) return;
        if (expected > MAX_PAYLOAD_BYTES) {
          finish(new DbRexError('network', 'Aerospike declared an info reply larger than we will assemble', {
            hint: 'this is almost always something other than an Aerospike node on that port',
          }));
          return;
        }
      }

      if (received < HEADER_BYTES + expected) return;
      finish(undefined, Buffer.concat(chunks).subarray(HEADER_BYTES, HEADER_BYTES + expected).toString('utf8'));
    });

    // A node that closes without answering is a node that answered nothing.
    socket.on('close', () => finish(undefined, ''));

    if (target.signal?.aborted) onAbort();
    else target.signal?.addEventListener('abort', onAbort, { once: true });
  });
}
