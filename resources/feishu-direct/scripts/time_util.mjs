export const DEFAULT_TZ = 'Asia/Shanghai';

export function parseFixedOffsetMs(tz) {
  const m = String(tz || '').match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!m) return null;
  const mins = Number(m[2]) * 60 + Number(m[3]);
  if (Number(m[2]) > 23 || Number(m[3]) > 59) return null;
  return (m[1] === '-' ? -1 : 1) * mins * 60000;
}

export function isValidTimeZone(tz) {
  if (!tz) return false;
  if (parseFixedOffsetMs(tz) !== null) return true;
  try { new Intl.DateTimeFormat('en-US', { timeZone: String(tz) }); return true; } catch { return false; }
}

function tzOffsetMsAt(tz, utcMs) {
  const fixed = parseFixedOffsetMs(tz);
  if (fixed !== null) return fixed;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(utcMs)).map(p => [p.type, p.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) === 24 ? 0 : Number(parts.hour), Number(parts.minute), Number(parts.second));
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

function wallTimeToUtcMs(y, mo, d, h, mi, s, ms, tz) {
  const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth || h > 23 || mi > 59 || s > 59 || ms > 999) return null;
  const guess = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  const off1 = tzOffsetMsAt(tz, guess);
  let utc = guess - off1;
  const off2 = tzOffsetMsAt(tz, utc);
  if (off2 !== off1) utc = guess - off2;
  return utc;
}

export function parseTimeMs(input, { endOfDay = false, timeZone = DEFAULT_TZ } = {}) {
  if (input === undefined || input === null || input === '' || input === true) return null;
  const tz = timeZone || DEFAULT_TZ;
  if (typeof input === 'number') return Number.isFinite(input) ? (input < 1e11 ? Math.round(input * 1000) : Math.round(input)) : null;
  const s0 = String(input).trim();
  if (!s0) return null;
  if (/^\d+(\.\d+)?$/.test(s0)) {
    const n = Number(s0);
    return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
  }
  const tzSuffix = s0.match(/(z|[+-]\d{2}:?\d{2})$/i);
  let m = s0.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (m) {
    const [_, y, mo, d] = m;
    return wallTimeToUtcMs(Number(y), Number(mo), Number(d), endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0, tz);
  }
  m = s0.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(\.\d{1,3})?/);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]), h = Number(m[4]), mi = Number(m[5]), se = m[6] !== undefined ? Number(m[6]) : (endOfDay ? 59 : 0);
    const frac = m[7] ? Number((m[7] + '00').slice(1, 4)) : (endOfDay && m[6] === undefined ? 999 : 0);
    if (h > 23 || mi > 59 || se > 59) return null;
    if (tzSuffix) {
      const base = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}T${String(h).padStart(2, '0')}:${m[5]}:${String(se).padStart(2, '0')}`;
      let suffix = tzSuffix[1];
      if (!/^[zZ]$/.test(suffix) && !suffix.includes(':')) suffix = suffix.slice(0, 3) + ':' + suffix.slice(3);
      const t = Date.parse(base + (/^[zZ]$/.test(suffix) ? 'Z' : suffix));
      return Number.isNaN(t) ? null : t;
    }
    return wallTimeToUtcMs(y, mo, d, h, mi, se, frac, tz);
  }
  if (tzSuffix || /^\d{4}-\d{2}-\d{2}T/.test(s0)) {
    const t = Date.parse(s0);
    return Number.isNaN(t) ? null : t;
  }
  const t = Date.parse(s0);
  return Number.isNaN(t) ? null : t;
}

export function fmtTimeMs(ms, timeZone = DEFAULT_TZ) {
  if (ms === undefined || ms === null || Number.isNaN(Number(ms))) return null;
  const tz = timeZone || DEFAULT_TZ;
  const fixed = parseFixedOffsetMs(tz);
  if (fixed !== null) {
    const d = new Date(Number(ms) + fixed);
    const p = n => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
  }
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(Number(ms))).map(p => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}:${parts.second}`;
  } catch {
    return new Date(Number(ms)).toISOString();
  }
}
