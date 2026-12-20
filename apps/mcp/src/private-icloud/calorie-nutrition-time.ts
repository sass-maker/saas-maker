// Calorie's day boundaries and fasting summaries, carried over from the native journal's original MCP.

function validDateKey(value: unknown) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

export function dateKey(timestamp: number, timezone: string) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(timestamp);
}

export function addUtcDays(date: string, amount: number) {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + amount)).toISOString().slice(0, 10);
}

function timezoneOffset(timestamp: number, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(timestamp);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  return (
    Date.UTC(
      value('year'),
      value('month') - 1,
      value('day'),
      value('hour'),
      value('minute'),
      value('second')
    ) - timestamp
  );
}

export function localMidnight(date: string, timezone: string): number | null {
  if (!validDateKey(date)) return null;
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const approximate = Date.UTC(year, month - 1, day);
  try {
    let result = approximate - timezoneOffset(approximate, timezone);
    result = approximate - timezoneOffset(result, timezone);
    return dateKey(result, timezone) === date ? result : null;
  } catch {
    return null;
  }
}

export function round(value: number, precision = 0): number {
  const multiplier = 10 ** precision;
  return Math.round(value * multiplier) / multiplier;
}

type FastWindow = { startAt: number; endAt: number; durationHours: number };

export function calculateCompletedFasts(
  entries: Array<{ eatenAt: number }>,
  timezone: string
): FastWindow[] {
  const sorted = [...entries].sort((a, b) => a.eatenAt - b.eatenAt);
  const dayFormatter = new Intl.DateTimeFormat('en', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const eatingDays = new Map<string, { firstAt: number; lastAt: number }>();

  for (const entry of sorted) {
    const parts = dayFormatter.formatToParts(entry.eatenAt);
    const part = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((item) => item.type === type)?.value ?? '';
    const key = `${part('year')}-${part('month')}-${part('day')}`;
    const day = eatingDays.get(key);
    if (day) {
      day.lastAt = entry.eatenAt;
    } else {
      eatingDays.set(key, { firstAt: entry.eatenAt, lastAt: entry.eatenAt });
    }
  }

  const days = [...eatingDays.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, day]) => day);
  const windows: FastWindow[] = [];

  for (let index = 1; index < days.length; index += 1) {
    const startAt = days[index - 1]!.lastAt;
    const endAt = days[index]!.firstAt;
    const gap = endAt - startAt;
    if (gap > 0) {
      windows.push({
        startAt,
        endAt,
        durationHours: round(gap / (60 * 60 * 1000), 1),
      });
    }
  }

  return windows;
}
