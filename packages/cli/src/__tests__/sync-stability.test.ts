import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { planScheduledDates, shiftDate } from '../scheduled-sync.js';
import { withSyncLock } from '../sync-lock.js';
import { appendSyncLog, withSyncLog } from '../sync-log.js';

let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'aiusage stability-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

describe('scheduled dates', () => {
  it('bounds after prolonged sleep and reports the omitted closed dates', () => {
    const plan = planScheduledDates('live', '2026-03-10', 'America/New_York', 'device', {
      through: '2026-02-28', timezone: 'America/New_York', deviceId: 'device',
    });
    // New York advances one hour on March 8. Neither 23h nor 25h days affect date labels.
    expect(plan.dates).toEqual(['2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06',
      '2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10']);
    expect(plan.omitted).toEqual({ from: '2026-03-01', to: '2026-03-02' });
    expect(plan.completed.through).toBe('2026-03-09');
    expect(shiftDate('2028-03-01', -1)).toBe('2028-02-29');
    expect(shiftDate('2027-01-01', -1)).toBe('2026-12-31');
  });

  it.each([
    { through: '2026-02-28', timezone: 'UTC', deviceId: 'device' },
    { through: '2026-02-28', timezone: 'America/New_York', deviceId: 'different' },
    { through: '2026-03-10', timezone: 'America/New_York', deviceId: 'device' },
    { through: '2026-02-30', timezone: 'America/New_York', deviceId: 'device' },
    { through: '2026-03-99', timezone: 'America/New_York', deviceId: 'device' },
  ])('resets unusable progress without guessing older data (%o)', checkpoint => {
    expect(planScheduledDates('closed', '2026-03-10', 'America/New_York', 'device', checkpoint)).toMatchObject({
      dates: ['2026-03-09'], initial: { through: '2026-03-08' }, reset: true,
    });
  });
});

describe('lock and managed log lifecycle', () => {
  it('updates the heartbeat, does not permit reentry, and removes marker on exception', async () => {
    const scope = join(home, 'config.json');
    const owners = `${scope}.sync-owners`;
    await expect(withSyncLock(scope, 'sync', async () => {
      const [file] = await readdir(owners);
      expect(await readFile(join(owners, file), 'utf8')).toMatch(/^sync\n/);
      const old = new Date('2020-01-01T00:00:00Z');
      await utimes(join(owners, file), old, old);
      await expect.poll(async () => (await stat(join(owners, file))).mtimeMs).toBeGreaterThan(old.getTime());
      await expect(withSyncLock(scope, 'import', async () => null)).rejects.toThrow('AIUSAGE_SYNC_BUSY');
      throw new Error('fixture failure');
    }, 20)).rejects.toThrow('fixture failure');
    await expect(readdir(owners)).resolves.toEqual([]);
  });

  it('rotates only strictly above the boundary, keeps one archive and bounds large messages', async () => {
    const path = join(home, 'sync-managed.log');
    const legacy = join(home, 'sync.log');
    await writeFile(legacy, 'old scheduler keeps writing this file');
    appendSyncLog(path, Buffer.from('1234'), 8);
    appendSyncLog(path, Buffer.from('5678'), 8);
    await expect(readFile(path)).resolves.toEqual(Buffer.from('12345678'));
    await expect(readFile(`${path}.1`)).rejects.toMatchObject({ code: 'ENOENT' });
    appendSyncLog(path, Buffer.from('a'), 8);
    await expect(readFile(`${path}.1`, 'utf8')).resolves.toBe('12345678');
    appendSyncLog(path, Buffer.from('long data to truncate'), 8);
    await expect(readFile(`${path}.1`, 'utf8')).resolves.toBe('a');
    await expect(readFile(path, 'utf8')).resolves.toBe('truncate');
    await expect(readFile(legacy, 'utf8')).resolves.toBe('old scheduler keeps writing this file');
  });

  it('log I/O failure does not fail the sync operation', async () => {
    await expect(withSyncLog(join(home, 'absent', 'sync-managed.log'), async () => 'uploaded')).resolves.toBe('uploaded');
  });
});
