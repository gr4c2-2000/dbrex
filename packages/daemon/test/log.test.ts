import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Logger } from '../src/log';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbrex-log-'));
  dirs.push(dir);
  return dir;
}

function logger(dir: string): Logger {
  return new Logger({ dir, level: 'info', retentionDays: 7, maxTotalBytes: 1_000_000, echo: false });
}

function linesIn(dir: string): Record<string, unknown>[] {
  return fs.readdirSync(dir)
    .filter(name => name.endsWith('.log'))
    .flatMap(name => fs.readFileSync(path.join(dir, name), 'utf8').split('\n'))
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

describe('the crash line', () => {
  it('reaches disk without waiting for a flush', () => {
    // The ordinary path queues a line and writes it on a later tick, which is
    // right until the process is about to stop existing. An uncaughtException
    // handler that logs the reason asynchronously and then exits takes the
    // reason with it — which is how this daemon died eight times in one morning
    // leaving nothing but eight "listening" lines behind.
    const dir = scratch();
    const log = logger(dir);

    log.info('queued, not yet on disk');
    log.fatalSync('daemon stopping on an uncaught exception', { error: 'boom' });

    // No await anywhere: this is what the crash handler gets.
    const written = linesIn(dir);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      level: 'error',
      message: 'daemon stopping on an uncaught exception',
      error: 'boom',
    });
  });

  it('is written whatever the level filter says', () => {
    // A daemon configured to log only errors still has to record why it died,
    // and a daemon at `error` level would be the one you most want it from.
    const dir = scratch();
    const quiet = new Logger({ dir, level: 'error', retentionDays: 7, maxTotalBytes: 1_000, echo: false });
    quiet.fatalSync('daemon stopping on an unhandled rejection');
    expect(linesIn(dir)).toHaveLength(1);
  });

  it('survives fields that will not serialise', () => {
    const dir = scratch();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    expect(() => logger(dir).fatalSync('stopping', { cyclic })).not.toThrow();
    expect(linesIn(dir)[0]).toMatchObject({ message: 'stopping' });
  });

  it('does not take the process down when the file cannot be written', () => {
    // Logging must never be the reason a daemon fails — least of all on its way
    // out, where the alternative is crashing inside the crash handler. Here the
    // log directory is really a file, so every write fails with ENOTDIR.
    const blocked = path.join(scratch(), 'not-a-directory');
    fs.writeFileSync(blocked, 'this is a file');

    const log = logger(blocked);
    expect(() => log.fatalSync('stopping')).not.toThrow();
  });
});

describe('the ordinary path', () => {
  it('still queues rather than blocking the event loop per line', async () => {
    const dir = scratch();
    const log = logger(dir);
    log.info('one');
    log.info('two');
    await log.drain();
    expect(linesIn(dir).map(line => line['message'])).toEqual(['one', 'two']);
  });

  it('drops a line below the configured level', async () => {
    const dir = scratch();
    const log = new Logger({ dir, level: 'warn', retentionDays: 7, maxTotalBytes: 1_000, echo: false });
    log.info('ignored');
    log.warn('kept');
    await log.drain();
    expect(linesIn(dir).map(line => line['message'])).toEqual(['kept']);
  });
});
