// Five-field cron (minute hour day-of-month month day-of-week) evaluated in an IANA time zone, without
// dependencies. Fields take *, numbers, ranges (a-b), steps (*/n, a-b/n) and lists; day-of-week 0 and 7 are Sunday.
// As in Vixie cron, when both day-of-month and day-of-week are restricted, a day matching either one fires.
// Daylight-saving gaps skip local times that do not exist; a repeated local hour fires once per real minute.

export interface Cron { minute: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>; domStar: boolean; dowStar: boolean }

const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const NAMES = ['minute', 'hour', 'day-of-month', 'month', 'day-of-week'];

function field(src: string, i: number): Set<number> {
  const [lo, hi] = RANGES[i];
  const out = new Set<number>();
  for (const part of src.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`invalid ${NAMES[i]} field "${src}"`);
    const step = m[4] ? Number(m[4]) : 1;
    let a = lo, b = hi;
    if (m[1] !== '*') { a = Number(m[2]); b = m[3] !== undefined ? Number(m[3]) : (m[4] ? hi : a); }
    if (step < 1 || a < lo || b > hi || a > b) throw new Error(`invalid ${NAMES[i]} field "${src}" (allowed ${lo}-${hi})`);
    for (let v = a; v <= b; v += step) out.add(i === 4 && v === 7 ? 0 : v);
  }
  return out;
}

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('cron must have 5 fields: minute hour day-of-month month day-of-week');
  const [minute, hour, dom, month, dow] = parts.map(field);
  return { minute, hour, dom, month, dow, domStar: parts[2] === '*', dowStar: parts[4] === '*' };
}

export function assertTimeZone(tz: string): void {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { throw new Error(`unknown time zone "${tz}"`); }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function localParts(d: Date, tz: string): { month: number; day: number; hour: number; minute: number; dow: number } {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' });
    formatters.set(tz, f);
  }
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(d)) p[x.type] = x.value;
  return { month: Number(p.month), day: Number(p.day), hour: Number(p.hour), minute: Number(p.minute), dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}

function dayMatches(c: Cron, l: { day: number; dow: number }): boolean {
  if (c.domStar && c.dowStar) return true;
  if (c.domStar) return c.dow.has(l.dow);
  if (c.dowStar) return c.dom.has(l.day);
  return c.dom.has(l.day) || c.dow.has(l.dow);
}

/** The first time strictly after `after` that matches, or null within ~1 year (e.g. "0 0 30 2 *"). */
export function nextRun(c: Cron, tz: string, after: Date): Date | null {
  const MIN = 60_000, HOUR = 60 * MIN;
  let t = Math.floor(after.getTime() / MIN) * MIN + MIN;
  const limit = t + 370 * 24 * HOUR;
  while (t < limit) {
    const l = localParts(new Date(t), tz);
    // When the day or hour cannot match, jump to the start of the next local hour (60 - local minute away,
    // which also holds for zones offset by 30 or 45 minutes).
    if (!c.month.has(l.month) || !dayMatches(c, l) || !c.hour.has(l.hour)) { t += (60 - l.minute) * MIN; continue; }
    if (c.minute.has(l.minute)) return new Date(t);
    t += MIN;
  }
  return null;
}
