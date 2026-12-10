import {EventEmitter} from "node:events";
import {PassThrough} from "node:stream";
import {vi} from "vitest";

export type FakeDaemon = EventEmitter & Record<string, any>;

/** What the real daemon prints once its delegate is compiled and it reads requests. */
export const READY_LINE = `${JSON.stringify({ready: true})}\n`;

export function createFakeDaemon(onRequest?: (request: Record<string, unknown>, daemon: FakeDaemon) => void): FakeDaemon {
  const daemon = new EventEmitter() as FakeDaemon;
  daemon.killed = false;
  daemon.stdout = new PassThrough();
  daemon.stderr = new PassThrough();
  // Like a real process, a daemon that was told to stop reports its exit once.
  daemon.kill = vi.fn(() => {
    if (!daemon.killed) {
      daemon.killed = true;
      queueMicrotask(() => daemon.emit("exit", null));
    }
    return true;
  });
  daemon.stdin = Object.assign(new EventEmitter(), {
    write(line: string) {
      onRequest?.(JSON.parse(line) as Record<string, unknown>, daemon);
      return true;
    },
  });
  return daemon;
}

/** Makes `spawnMock` hand out the daemon from `make()` and announce it like the real one: spawn, then the ready line. */
export function spawnFakes(spawnMock: ReturnType<typeof vi.fn>, make: (index: number) => FakeDaemon, options: {ready?: boolean} = {}) {
  let index = 0;
  spawnMock.mockImplementation(() => {
    const daemon = make(index++);
    queueMicrotask(() => {
      daemon.emit("spawn");
      if (options.ready !== false) daemon.stdout.write(READY_LINE);
    });
    return daemon;
  });
}

export const OK = JSON.stringify({ok: true, issues: []});

/** A fake daemon that answers every request with `ok`. */
export function answeringDaemon(response: (request: Record<string, unknown>) => string = () => OK) {
  return createFakeDaemon((request, fake) => queueMicrotask(() => fake.stdout.write(`${response(request)}\n`)));
}
