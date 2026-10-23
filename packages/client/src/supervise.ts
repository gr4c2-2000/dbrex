/**
 * Telling a live daemon from a wedged one, and from one that is simply absent.
 *
 * Three states, and conflating any two of them produces a supervisor that does
 * the wrong thing:
 *
 *   running   the socket answers a request — nothing to do
 *   wedged    the process exists and the socket accepts a connection, but
 *             nothing comes back — the one state worth restarting
 *   absent    no daemon — which is NORMAL. The daemon exits once it has been
 *             idle and every client starts one on demand, so a supervisor that
 *             "fixes" absence defeats the idle exit and holds a session pool
 *             open against every database all night.
 *
 * Why `isListening` next door cannot answer this: the kernel accepts a Unix
 * socket connection into the listen backlog whether or not the process behind
 * it is doing anything. A daemon with a blocked event loop accepts the
 * connection and never replies, so "connects" means the socket exists, not that
 * the daemon works. The only honest check is a round trip with a deadline.
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import { PROTOCOL_VERSION, pidFileFor } from '@dbrex/core';

export type DaemonState = 'running' | 'wedged' | 'absent';

export interface DaemonHealth {
  readonly state: DaemonState;
  /** The daemon's process id, when one could be established. */
  readonly pid?: number;
  /** Round trip in milliseconds, when it answered. */
  readonly elapsedMs?: number;
  /** Version it reported, when it answered. */
  readonly version?: string;
  /** Why it is not plainly running, in a line fit for a log or a terminal. */
  readonly detail?: string;
}

export function readPidFile(socketPath: string): number | undefined {
  try {
    const pid = Number.parseInt(fs.readFileSync(pidFileFor(socketPath), 'utf8').trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** True when a process with this id exists and we may signal it. */
export function isAlive(pid: number): boolean {
  try {
    // Signal 0 checks for existence and permission without delivering anything.
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means it exists and belongs to somebody else, which is still alive.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface ProbeOptions {
  readonly socketPath: string;
  /** How long the whole round trip may take. */
  readonly timeoutMs?: number;
}

/**
 * Ask the daemon whether it is actually working.
 *
 * `hello` is the request because it is the cheapest one that proves the event
 * loop is turning: it touches no provider, opens no session and reaches no
 * database, so a slow answer means the daemon is in trouble rather than that
 * some database is.
 *
 * The role is `headless` deliberately. That role can never be asked to answer a
 * secret prompt, so a probe cannot become the client a password box is shown
 * to.
 */
export function probeDaemon(options: ProbeOptions): Promise<DaemonHealth> {
  const { socketPath } = options;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const pid = readPidFile(socketPath);
  const started = Date.now();

  return new Promise<DaemonHealth>(resolve => {
    let settled = false;
    let buffer = '';
    const socket = net.connect(socketPath);

    const finish = (health: DaemonHealth): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(health);
    };

    const withPid = (health: DaemonHealth): DaemonHealth =>
      pid === undefined ? health : { ...health, pid };

    const timer = setTimeout(() => {
      // The distinction this whole file exists for: the socket took the
      // connection and the daemon never answered.
      finish(withPid({ state: 'wedged', detail: `no answer within ${String(timeoutMs)} ms` }));
    }, timeoutMs);
    timer.unref?.();

    socket.on('connect', () => {
      socket.write(`${JSON.stringify({
        id: 1,
        op: 'hello',
        protocol: PROTOCOL_VERSION,
        role: 'headless',
        client: 'dbrex-health',
      })}\n`);
    });

    socket.on('data', chunk => {
      buffer += String(chunk);
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;

      const elapsedMs = Date.now() - started;
      try {
        const reply = JSON.parse(buffer.slice(0, newline)) as {
          ok?: boolean;
          value?: { daemonVersion?: string };
          error?: { message?: string };
        };
        if (reply.ok === true) {
          finish(withPid({
            state: 'running',
            elapsedMs,
            ...(reply.value?.daemonVersion === undefined ? {} : { version: reply.value.daemonVersion }),
          }));
          return;
        }
        // It answered, so it is working. A refusal is a protocol disagreement
        // between this build and the daemon's, and killing a daemon that other
        // clients are happily talking to does not resolve that.
        finish(withPid({
          state: 'running',
          elapsedMs,
          detail: `refused the handshake: ${reply.error?.message ?? 'no reason given'}`,
        }));
      } catch {
        finish(withPid({ state: 'wedged', detail: 'answered something that is not the protocol' }));
      }
    });

    socket.on('error', (e: NodeJS.ErrnoException) => {
      // ENOENT: no socket file. ECONNREFUSED: the file outlived its daemon.
      // Both mean no daemon, which is a resting state rather than a fault.
      if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') {
        finish({ state: 'absent', detail: 'no daemon is listening' });
        return;
      }
      finish(withPid({ state: 'wedged', detail: `the socket failed: ${e.code ?? e.message}` }));
    });

    // Closed without a reply, having accepted the connection.
    socket.on('close', () => finish(withPid({
      state: 'wedged',
      detail: 'closed the connection without answering',
    })));
  });
}

export type StopOutcome = 'terminated' | 'killed' | 'gone';

/**
 * Stop a daemon and wait for it to let go of the socket.
 *
 * SIGTERM first, because the daemon handles it: closes sessions, locks the
 * vault, flushes the log. SIGKILL only after the grace period, and only because
 * a daemon that ignored SIGTERM is the wedged one this exists for.
 *
 * Note where this is not reachable from: the protocol. The daemon deliberately
 * has no stop request, so that one client cannot end another client's session —
 * an agent over MCP must never be able to do this. Signalling the process is
 * something the owner of the machine does from their own shell, which is a
 * different act with a different authority behind it.
 */
export async function stopDaemon(options: {
  readonly pid: number;
  readonly graceMs?: number;
}): Promise<StopOutcome> {
  const graceMs = options.graceMs ?? 5_000;
  if (!isAlive(options.pid)) return 'gone';

  try {
    process.kill(options.pid, 'SIGTERM');
  } catch {
    return 'gone';
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
    if (!isAlive(options.pid)) return 'terminated';
  }

  try {
    process.kill(options.pid, 'SIGKILL');
  } catch {
    return 'terminated';
  }
  // Give the kernel a moment to reap it before anyone looks again.
  await new Promise(resolve => setTimeout(resolve, 200));
  return 'killed';
}

/** One line describing a health result, for a terminal and for a log. */
export function describeHealth(health: DaemonHealth): string {
  const parts: string[] = [health.state];
  if (health.pid !== undefined) parts.push(`pid ${String(health.pid)}`);
  if (health.version !== undefined) parts.push(`version ${health.version}`);
  if (health.elapsedMs !== undefined) parts.push(`answered in ${String(health.elapsedMs)} ms`);
  if (health.detail !== undefined) parts.push(health.detail);
  return parts.join(' · ');
}
