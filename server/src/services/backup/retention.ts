// Retención de las copias en el almacenamiento (abuelo-padre-hijo). Función pura: no toca nada.
//
// Se conserva la copia más reciente de cada uno de los últimos `daily` días con copia, de cada una de las últimas
// `weekly` semanas (ISO, de lunes a domingo) y de cada uno de los últimos `monthly` meses. Días, semanas y meses se
// cuentan en la zona horaria de la peluquería y solo entre los que tienen alguna copia: si las copias fallan unos
// días, no se borran las antiguas por el paso del tiempo. La más reciente nunca se borra.

const fmtCache = new Map<string, Intl.DateTimeFormat>();

function parts(date: Date, tz: string) {
  if (!fmtCache.has(tz)) fmtCache.set(tz, new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }));
  const p = Object.fromEntries(fmtCache.get(tz)!.formatToParts(date).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day) };
}

/** Semana ISO ('2026-W48') de una fecha civil. */
function isoWeek({ y, m, d }: { y: number; m: number; d: number }) {
  const t = new Date(Date.UTC(y, m - 1, d));
  const dow = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dow);
  const year = t.getUTCFullYear();
  const week = Math.ceil(((t.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

export interface RetentionItem { key: string; date: Date | string }
export interface RetentionOpts { daily?: number; weekly?: number; monthly?: number; tz?: string }

/** Devuelve qué copias se conservan y cuáles se borran. */
export function planRetention(items: RetentionItem[], { daily = 14, weekly = 8, monthly = 12, tz = 'Europe/Madrid' }: RetentionOpts = {}) {
  const list = items
    .map((it) => ({ key: it.key, date: it.date instanceof Date ? it.date : new Date(it.date) }))
    .filter((it) => !Number.isNaN(it.date.getTime()))
    .sort((a, b) => b.date.getTime() - a.date.getTime() || (a.key < b.key ? 1 : -1));
  const keep = new Set<string>();
  const bucket = (n: number, keyOf: (p: { y: number; m: number; d: number }) => string) => {
    if (n <= 0) return;
    const seen = new Set<string>();
    for (const it of list) {
      const k = keyOf(parts(it.date, tz));
      if (seen.has(k)) continue;
      if (seen.size >= n) break;
      seen.add(k);
      keep.add(it.key); // la primera de cada periodo es la más reciente (la lista va de más nueva a más antigua)
    }
  };
  bucket(daily, (p) => `${p.y}-${p.m}-${p.d}`);
  bucket(weekly, isoWeek);
  bucket(monthly, (p) => `${p.y}-${p.m}`);
  if (list.length) keep.add(list[0].key);
  return {
    keep: list.filter((it) => keep.has(it.key)).map((it) => it.key),
    remove: list.filter((it) => !keep.has(it.key)).map((it) => it.key),
  };
}
