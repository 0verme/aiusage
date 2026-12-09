import { createHash, randomUUID } from 'node:crypto';
import { utimesSync } from 'node:fs';
import { mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';

const host = createHash('sha256').update(hostname()).digest('hex').slice(0, 16);
const ownerName = /^([a-f0-9]{16})\.(\d+)\.[a-f0-9-]+$/;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM (or an unknown error) is not evidence of a dead owner.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** One lock per local config, across all targets/date ranges. Not a distributed lock. */
export async function withSyncLock<T>(
  configPath: string,
  command: string,
  operation: () => Promise<T>,
  heartbeatMs = 10_000,
): Promise<T> {
  const parent = dirname(configPath);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const path = join(await realpath(parent), `${basename(configPath)}.sync-owners`);
  await mkdir(path, { recursive: true, mode: 0o700 });
  const name = `${host}.${process.pid}.${randomUUID()}`;
  const marker = join(path, name);

  // Publish our unique intent BEFORE listing. A contender arriving after we list
  // must see our intent; contenders that see each other can both back off safely.
  // Never reuse a marker name: two reapers can remove a dead owner's marker
  // without either accidentally removing a replacement owner's lock (ABA).
  try {
    await writeFile(marker, `${command}\n${new Date().toISOString()}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await rm(marker, { force: true }).catch(() => {});
    throw error;
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    for (const peer of await readdir(path)) {
      if (peer === name) continue;
      const match = ownerName.exec(peer);
      const pid = Number(match?.[2]);
      if (!match || match[1] !== host || !Number.isSafeInteger(pid) || pid <= 0 || isAlive(pid)) {
        throw new Error(`同步/配置忙 (AIUSAGE_SYNC_BUSY; ${match ? `PID ${match[2]}` : 'unknown owner'}). ` +
          `Wait for the other command to finish and retry. Owner marker: ${join(path, peer)}`);
      }
      await rm(join(path, peer), { force: true });
    }

    // Heartbeat is diagnostic ONLY. A paused process, long synchronous scan or
    // suspended machine must never lose ownership solely due to an old mtime.
    timer = setInterval(() => {
      const now = new Date();
      try { utimesSync(marker, now, now); } catch (error) {
        console.warn(`Sync lock heartbeat failed (${marker}): ${(error as NodeJS.ErrnoException).code ?? 'unknown'}`);
      }
    }, heartbeatMs);
    timer.unref();
    return await operation();
  } finally {
    if (timer) clearInterval(timer);
    await rm(marker, { force: true }).catch((error: NodeJS.ErrnoException) => {
      console.warn(`Sync lock cleanup failed (${marker}): ${error.code ?? 'unknown'}`);
    });
  }
}
