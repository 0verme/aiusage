import { Console } from 'node:console';
import { appendFileSync, renameSync, statSync } from 'node:fs';
import { Writable } from 'node:stream';

export const SYNC_LOG_NAME = 'sync-managed.log';
export const SYNC_LOG_LIMIT = 2 * 1024 * 1024;

/** Called only under the sync lock. No persistent descriptor points at either log. */
export function appendSyncLog(path: string, chunk: Buffer, limit = SYNC_LOG_LIMIT): void {
  const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  // Bound even an unusually large single console message. Keep its last bytes.
  const data = chunk.subarray(Math.max(0, chunk.length - limit));
  if (size > 0 && size + data.length > limit) renameSync(path, `${path}.1`);
  appendFileSync(path, data, { mode: 0o600 });
}

export async function withSyncLog<T>(path: string, action: () => Promise<T>): Promise<T> {
  const original = globalThis.console;
  let failed = false;
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (!failed) {
        try {
          appendSyncLog(path, chunk);
        } catch (error) {
          failed = true;
          original.warn(`Managed sync log unavailable (${path}); using stderr: ${(error as NodeJS.ErrnoException).code ?? 'unknown'}`);
        }
      }
      if (failed) process.stderr.write(chunk);
      callback();
    },
  });
  globalThis.console = new Console(stream);
  try {
    console.log(`[aiusage] ${new Date().toISOString()} scheduled sync`);
    return await action();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    globalThis.console = original;
    stream.end();
  }
}
