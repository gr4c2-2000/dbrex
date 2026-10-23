/**
 * `dbrex health`, `dbrex restart`, `dbrex watch`.
 *
 * The daemon is not a service in the usual sense: it starts when a client needs
 * it and exits when it has been idle, so "not running" is its resting state and
 * not a fault. That single fact decides everything here.
 *
 *   health   says which of the three states it is in, and nothing more
 *   restart  stops whatever is there and starts a fresh one, now
 *   watch    looks every so often and restarts ONLY a wedged daemon
 *
 * What `watch` deliberately does not do is start an absent daemon. Doing so
 * would defeat the idle exit, hold a session pool open against every configured
 * database overnight, and keep a vault unlocked that nobody is using.
 */

import {
  describeHealth,
  ensureDaemon,
  isAlive,
  probeDaemon,
  readPidFile,
  stopDaemon,
  type DaemonHealth,
} from '@dbrex/client';

export interface SuperviseOptions {
  readonly socketPath: string;
  readonly daemonPath: string;
  /** How long a probe may take before the daemon counts as wedged. */
  readonly timeoutMs?: number;
}

/** 0 running · 1 wedged · 3 absent. Absent is not a failure, so it is not 1. */
export const EXIT_RUNNING = 0;
export const EXIT_WEDGED = 1;
export const EXIT_ABSENT = 3;

export async function health(options: SuperviseOptions): Promise<number> {
  const result = await probe(options);
  process.stdout.write(`daemon: ${describeHealth(result)}\n`);
  return exitCodeFor(result.state);
}

export function exitCodeFor(state: DaemonHealth['state']): number {
  switch (state) {
    case 'running': return EXIT_RUNNING;
    case 'wedged': return EXIT_WEDGED;
    case 'absent': return EXIT_ABSENT;
  }
}

function probe(options: SuperviseOptions): Promise<DaemonHealth> {
  return probeDaemon({
    socketPath: options.socketPath,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}

/**
 * Stop whatever daemon is there and start a new one.
 *
 * The pid comes from the file the daemon writes beside its socket. A daemon
 * from a build that predates that file leaves nothing to signal, and this says
 * so rather than guessing: `pkill -f dbrexd` on a machine where more than one
 * person works is a way to end somebody else's daemon.
 */
export async function restart(options: SuperviseOptions): Promise<number> {
  const before = await probe(options);
  process.stdout.write(`daemon: ${describeHealth(before)}\n`);

  const pid = before.pid ?? readPidFile(options.socketPath);
  if (pid !== undefined && isAlive(pid)) {
    const outcome = await stopDaemon({ pid });
    process.stdout.write(outcome === 'killed'
      ? `  stopped pid ${String(pid)} — it ignored SIGTERM and was killed\n`
      : `  stopped pid ${String(pid)}\n`);
  } else if (before.state === 'absent') {
    process.stdout.write('  nothing was running\n');
  } else {
    process.stderr.write(
      '  no pid file, so there is nothing safe to signal\n' +
      '  this daemon predates the pid file; it will be replaced the next time it exits\n',
    );
    return EXIT_WEDGED;
  }

  try {
    await ensureDaemon({ socketPath: options.socketPath, daemonPath: options.daemonPath });
  } catch (e) {
    process.stderr.write(`dbrex: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_WEDGED;
  }

  // Started is not the same as working, and the whole point of the probe is
  // that the difference is invisible from the outside.
  const after = await probe(options);
  process.stdout.write(`  now: ${describeHealth(after)}\n`);
  return exitCodeFor(after.state);
}

export interface WatchOptions extends SuperviseOptions {
  /** Seconds between checks. */
  readonly intervalMs?: number;
  /** Check once and exit, for a cron or systemd timer driving the schedule. */
  readonly once?: boolean;
}

/**
 * Watch the daemon, and restart it when it stops answering.
 *
 * Every line goes to stdout as it happens, so running this under systemd puts
 * the history in the journal without this file knowing anything about systemd.
 *
 * A restart that does not produce a working daemon is reported and then left
 * alone until the next interval. Hammering a daemon that will not come up turns
 * one broken thing into a loop that fills a disk with logs.
 */
export async function watch(options: WatchOptions): Promise<number> {
  const intervalMs = options.intervalMs ?? 30_000;
  const say = (message: string): void => {
    process.stdout.write(`${new Date().toISOString()} ${message}\n`);
  };

  let previous: DaemonHealth['state'] | undefined;

  const check = async (): Promise<void> => {
    const result = await probe(options);

    // Only transitions, or the journal becomes one line every thirty seconds
    // saying nothing happened.
    if (result.state !== previous) {
      say(`daemon: ${describeHealth(result)}`);
      previous = result.state;
    }

    if (result.state !== 'wedged') return;

    say(`restarting: ${result.detail ?? 'it stopped answering'}`);
    const code = await restartQuietly(options, say);
    previous = undefined;
    if (code !== EXIT_RUNNING) say('the restart did not produce a working daemon; waiting for the next check');
  };

  await check();
  if (options.once === true) return EXIT_RUNNING;

  for (;;) {
    await new Promise(resolve => setTimeout(resolve, intervalMs));
    try {
      await check();
    } catch (e) {
      // A watcher that dies on an error is a watcher that was not watching.
      say(`check failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

async function restartQuietly(
  options: SuperviseOptions,
  say: (message: string) => void,
): Promise<number> {
  const pid = readPidFile(options.socketPath);
  if (pid !== undefined && isAlive(pid)) {
    const outcome = await stopDaemon({ pid });
    say(`stopped pid ${String(pid)}${outcome === 'killed' ? ' (SIGKILL, it ignored SIGTERM)' : ''}`);
  }

  try {
    await ensureDaemon({ socketPath: options.socketPath, daemonPath: options.daemonPath });
  } catch (e) {
    say(`could not start a daemon: ${e instanceof Error ? e.message : String(e)}`);
    return EXIT_WEDGED;
  }

  const after = await probe(options);
  say(`after the restart: ${describeHealth(after)}`);
  return exitCodeFor(after.state);
}
