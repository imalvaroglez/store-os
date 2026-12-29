// Date formatting helpers (Spanish, Mexico).

export function formatDate(iso?: string): string {
  if (!iso) return "";
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(iso);
  // Calendar dates have no instant or offset. Parse them at local noon so
  // neither UTC conversion nor a midnight transition changes their day.
  const d = new Date(dateOnly ? `${iso}T12:00:00` : iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("es-MX", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export function todayIso(now = new Date()): string {
  return isoOf(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

// #980: one full-month vocabulary for the app — "diciembre 2026" reads as a
// period, never as a single day.
export const MONTH_NAMES_FULL = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"] as const;

/** "2026-12" → "diciembre 2026". Not a date label: a period label. */
export function monthLabelOf(monthKey: string): string {
  if (!/^\d{4}-\d{2}$/.test(monthKey)) return monthKey;
  const [year, month] = monthKey.split("-").map(Number);
  return `${MONTH_NAMES_FULL[month - 1]} ${year}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * #652: a YYYY-MM-DD string must be a REAL calendar date — a well-formed
 * "2026-02-31" is not a valid economic date. Round-trips through the UTC
 * constructor so timezone never shifts the day. (Firestore rules still
 * enforce shape; this is the full-calendar client-side gate.)
 */
export function isValidCalendarDate(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const [year, month, day] = iso.split("-").map(Number);
  if (month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = [31, (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1];
}

// Spanish-month date labels ("ago 19", "12 may 25") → ISO dates.
// Single client-side authority: the parser only emits the raw label.
// No Date.parse — Spanish month names are not reliably locale-parsed.
const MONTHS: Record<string, number> = {
  ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6,
  jul: 7, ago: 8, sep: 9, oct: 10, nov: 11, dic: 12,
};

/**
 * Parse "ago 19" / "12 may 25" / "ene 15 2024" style labels.
 * Without a year, picks the MOST RECENT PAST occurrence in the device's local time
 * (supplier receipts are for goods already purchased).
 * Returns ISO "YYYY-MM-DD" and whether the year was inferred.
 */
export function parseSpanishDate(label: string, now = new Date()): { iso: string; inferredYear: boolean } | null {
  // Day may precede or follow the month; a trailing 2-4 digit number after
  // a day is the year.
  const m = label.trim().match(/^(?:(\d{1,2})\s+)?(ene|feb|mar|abr|may|jun|jul|ago|sep|oct|nov|dic)[a-z]*\.?\s*(?:(\d{1,2})\s+)?(?:(\d{2,4}))?\s*$/i);
  if (!m) return null;
  const month = MONTHS[m[2].toLowerCase()];
  // A lone trailing number is the day ("ago 19"); it only counts as the year
  // when a day already appeared before/after the month ("12 may 25").
  const day = m[1] ? parseInt(m[1], 10) : m[3] ? parseInt(m[3], 10) : m[4] ? parseInt(m[4], 10) : NaN;
  if (!month || !(day >= 1 && day <= 31)) return null;
  // Reject impossible dates (31 feb, 29 feb non-leap…) with a native UTC
  // round-trip: rebuilding the date must land on the same year/month/day.
  const probe = (y: number) => {
    if (!Number.isFinite(y)) return false;
    const d = new Date(Date.UTC(y, month - 1, day));
    return d.getUTCFullYear() === y && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
  };
  let year = m[4] && (m[1] || m[3]) ? parseInt(m[4], 10) : undefined;
  const inferredYear = year === undefined;
  if (year !== undefined && year < 100) year += 2000;

  const yNow = now.getFullYear();

  if (!inferredYear) {
    if (!probe(year!)) return null;
    return { iso: isoOf(year!, month, day), inferredYear };
  }
  // Most recent past: this year if not in the future, else the previous year.
  if (!probe(yNow)) {
    if (!probe(yNow - 1)) return null;
    return { iso: isoOf(yNow - 1, month, day), inferredYear };
  }
  const thisYear = isoOf(yNow, month, day);
  const today = todayIso(now);
  if (thisYear <= today) return { iso: thisYear, inferredYear };
  return { iso: isoOf(yNow - 1, month, day), inferredYear };
}

function isoOf(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
