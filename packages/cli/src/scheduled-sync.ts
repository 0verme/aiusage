export type ScheduledMode = 'closed' | 'live';

export interface ScheduledCheckpoint {
  /** Last closed local day attempted successfully (including empty, non-uploaded days). */
  through: string;
  timezone: string;
  deviceId: string;
}

export const MAX_CATCHUP_DAYS = 7;

export function calendarDate(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

// These are civil calendar labels, NOT UTC scan intervals. UTC arithmetic on
// the label avoids elapsed-time / DST bugs when walking local calendar dates.
export function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function planScheduledDates(
  mode: ScheduledMode,
  today: string,
  timezone: string,
  deviceId: string,
  previous?: ScheduledCheckpoint,
) {
  const yesterday = shiftDate(today, -1);
  const oldest = shiftDate(today, -MAX_CATCHUP_DAYS);
  const through = previous?.through;
  const valid = previous?.timezone === timezone && previous?.deviceId === deviceId && through != null
    && /^\d{4}-\d{2}-\d{2}$/.test(through) && Number.isFinite(Date.parse(through))
    && shiftDate(through, 0) === through && through <= yesterday;
  // Always revisit yesterday, even if already scanned today. This repairs late
  // local flushes. A live scan made before midnight never marks today closed.
  const wanted = valid && through < yesterday ? shiftDate(through, 1) : yesterday;
  const first = wanted < oldest ? oldest : wanted;
  const last = mode === 'live' ? today : yesterday;
  const dates: string[] = [];
  for (let date = first; date <= last; date = shiftDate(date, 1)) dates.push(date);
  return {
    dates,
    omitted: wanted < oldest ? { from: wanted, to: shiftDate(oldest, -1) } : undefined,
    reset: previous != null && !valid,
    // Persist a starting point BEFORE first scan so a failed first run (or kill)
    // can be retried after a missed trigger, without guessing older history.
    initial: valid ? undefined : { through: shiftDate(first, -1), timezone, deviceId },
    completed: { through: yesterday, timezone, deviceId },
  };
}
