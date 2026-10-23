import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pidFileFor } from '@dbrex/core';
import { describeHealth, isAlive, probeDaemon, readPidFile } from '../src/supervise';

const servers: net.Server[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbrex-supervise-'));
  dirs.push(dir);
  return dir;
}

/** A fake daemon that behaves however the test needs it to. */
function listen(socketPath: string, behaviour: (socket: net.Socket) => void): Promise<void> {
  return new Promise(resolve => {
    const server = net.createServer(behaviour);
    servers.push(server);
    server.listen(socketPath, () => resolve());
  });
}

describe('probing a daemon', () => {
  it('reports a daemon that answers the handshake as running', async () => {
    const socketPath = path.join(scratch(), 'd.sock');
    await listen(socketPath, socket => {
      socket.on('data', () => {
        socket.write(`${JSON.stringify({ id: 1, ok: true, value: { daemonVersion: '0.1.0', protocol: 1 } })}\n`);
      });
    });

    const health = await probeDaemon({ socketPath });
    expect(health.state).toBe('running');
    expect(health.version).toBe('0.1.0');
    expect(health.elapsedMs).toBeTypeOf('number');
  });

  it('reports a socket that accepts and never answers as wedged', async () => {
    // The state the whole module exists for. The kernel takes the connection
    // into the listen backlog whether or not the process behind it is doing
    // anything, so this is indistinguishable from a healthy daemon until a
    // request goes unanswered.
    const socketPath = path.join(scratch(), 'd.sock');
    await listen(socketPath, () => { /* accept, then nothing at all */ });

    const health = await probeDaemon({ socketPath, timeoutMs: 150 });
    expect(health.state).toBe('wedged');
    expect(health.detail).toContain('no answer');
  });

  it('reports a missing socket as absent, not as a fault', async () => {
    // Absence is the daemon's resting state: it exits when idle and starts on
    // demand. A supervisor that treats this as breakage defeats the idle exit.
    const health = await probeDaemon({ socketPath: path.join(scratch(), 'nothing.sock') });
    expect(health.state).toBe('absent');
  });

  it('reports a daemon that hangs up without answering as wedged', async () => {
    const socketPath = path.join(scratch(), 'd.sock');
    await listen(socketPath, socket => socket.destroy());

    const health = await probeDaemon({ socketPath, timeoutMs: 1_000 });
    expect(health.state).toBe('wedged');
  });

  it('reports a refusal as running, because a daemon that argues is a daemon that works', async () => {
    // A protocol mismatch is this build disagreeing with that daemon. Killing a
    // daemon other clients are talking to does not resolve that.
    const socketPath = path.join(scratch(), 'd.sock');
    await listen(socketPath, socket => {
      socket.on('data', () => {
        socket.write(`${JSON.stringify({ id: 1, ok: false, error: { message: 'protocol mismatch' } })}\n`);
      });
    });

    const health = await probeDaemon({ socketPath });
    expect(health.state).toBe('running');
    expect(health.detail).toContain('protocol mismatch');
  });

  it('reports a non-protocol answer as wedged', async () => {
    const socketPath = path.join(scratch(), 'd.sock');
    await listen(socketPath, socket => {
      socket.on('data', () => socket.write('not json at all\n'));
    });

    const health = await probeDaemon({ socketPath, timeoutMs: 1_000 });
    expect(health.state).toBe('wedged');
  });

  it('carries the pid from the file, so a wedged daemon can be signalled', async () => {
    const dir = scratch();
    const socketPath = path.join(dir, 'd.sock');
    fs.writeFileSync(pidFileFor(socketPath), `${String(process.pid)}\n`);
    await listen(socketPath, () => { /* wedged */ });

    const health = await probeDaemon({ socketPath, timeoutMs: 150 });
    expect(health.pid).toBe(process.pid);
  });
});

describe('the pid file', () => {
  it('reads the pid the daemon wrote', () => {
    const socketPath = path.join(scratch(), 'd.sock');
    fs.writeFileSync(pidFileFor(socketPath), '4242\n');
    expect(readPidFile(socketPath)).toBe(4242);
  });

  it('is undefined when there is no file', () => {
    expect(readPidFile(path.join(scratch(), 'd.sock'))).toBeUndefined();
  });

  it('refuses a file that does not hold a pid', () => {
    // A truncated or half-written file must not become pid 0, which on Linux
    // signals the whole process group.
    const socketPath = path.join(scratch(), 'd.sock');
    fs.writeFileSync(pidFileFor(socketPath), 'nonsense\n');
    expect(readPidFile(socketPath)).toBeUndefined();

    fs.writeFileSync(pidFileFor(socketPath), '0\n');
    expect(readPidFile(socketPath)).toBeUndefined();
  });

  it('sits beside the socket it belongs to', () => {
    expect(pidFileFor('/run/user/1000/dbrexd.sock')).toBe('/run/user/1000/dbrexd.pid');
  });
});

describe('aliveness', () => {
  it('sees this very process', () => {
    expect(isAlive(process.pid)).toBe(true);
  });

  it('does not see a pid nothing owns', () => {
    // Above the default pid_max, so it cannot have been handed out.
    expect(isAlive(0x7fff_ffff)).toBe(false);
  });
});

describe('describing a result', () => {
  it('puts the state first and the reason last', () => {
    expect(describeHealth({ state: 'wedged', pid: 7, detail: 'no answer within 5000 ms' }))
      .toBe('wedged · pid 7 · no answer within 5000 ms');
  });

  it('says only what it knows', () => {
    expect(describeHealth({ state: 'absent' })).toBe('absent');
  });
});
