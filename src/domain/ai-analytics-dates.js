export const dayKey = (date, utc = false) => utc ? date.toISOString().slice(0, 10) :
  [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');

const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const calendarDate = value => datePattern.test(value ?? '') ? new Date(value + 'T00:00:00Z') : new Date(NaN);
const valid = date => Number.isFinite(+date);
const dayMillis = 86400000;

export function offsetDay(key, days) {
  const date = calendarDate(key);
  date.setUTCDate(date.getUTCDate() + days);
  return dayKey(date, true);
}

export function previousDates({ from, to }) {
  const length = Math.round((calendarDate(to) - calendarDate(from)) / dayMillis) + 1;
  return { from: offsetDay(from, -length), to: offsetDay(from, -1) };
}

export const presets = [['today','Today'],['yesterday','Yesterday'],['thisWeek','This week'],['lastWeek','Last week'],
  ['thisMonth','This month'],['lastMonth','Last month'],['last7','Last 7 days'],['last30','Last 30 days'],['custom','Custom range']];

export function periodDates(preset, now = new Date(), utc = false) {
  const today = dayKey(now, utc);
  const date = calendarDate(today);
  const monday = offsetDay(today, -((date.getUTCDay() + 6) % 7));
  const first = today.slice(0, 7) + '-01';
  switch (preset) {
    case 'today': return { from: today, to: today };
    case 'yesterday': return { from: offsetDay(today, -1), to: offsetDay(today, -1) };
    case 'thisWeek': return { from: monday, to: today };
    case 'lastWeek': return { from: offsetDay(monday, -7), to: offsetDay(monday, -1) };
    case 'thisMonth': return { from: first, to: today };
    case 'lastMonth': {
      const end = offsetDay(first, -1);
      return { from: end.slice(0, 7) + '-01', to: end };
    }
    case 'last7': return { from: offsetDay(today, -6), to: today };
    default: return { from: offsetDay(today, -29), to: today };
  }
}

export function dateWindow({ from, to }, utc = false) {
  const a = calendarDate(from), b = calendarDate(to);
  if (!valid(a) || !valid(b) || dayKey(a, true) !== from || dayKey(b, true) !== to ||
      from < '1970-01-02' || to > '9998-12-30' || a > b || b - a >= 366 * dayMillis) return null;
  const suffix = 'T00:00:00' + (utc ? 'Z' : '');
  return { start: +new Date(from + suffix), end: +new Date(offsetDay(to, 1) + suffix) };
}

export function dateBuckets(dates, utc, grain) {
  const result = [];
  for (let from = dates.from; from <= dates.to;) {
    const date = calendarDate(from);
    const month = date.getUTCMonth();
    const nextMonth = dayKey(new Date(Date.UTC(date.getUTCFullYear(), month + 1, 1)), true);
    const next = grain === 'month' ? nextMonth :
      offsetDay(from, grain === 'week' ? 7 - ((date.getUTCDay() + 6) % 7) : 1);
    const to = next <= dates.to ? offsetDay(next, -1) : dates.to;
    result.push({ from, to, ...dateWindow({ from, to }, utc) });
    from = next;
  }
  return result;
}
