const dayMs = 86400000;
const offset = 330 * 60000; // Asia/Kolkata has no DST in the supported study history.
export const studyDay = (instant = new Date()) => new Date(Math.floor((Number(instant) + offset) / dayMs) * dayMs - offset);
export function recordedDay(record) {
  if (record.calendarZone === 'Asia/Kolkata') return record.date;
  if (record.sessionsCount === 1 && record.createdAt && +record.createdAt === +record.updatedAt) return studyDay(record.createdAt);
  return null;
}

export function studyStreaks(records, now = new Date()) {
  const days = new Set();
  let legacyDaysForReview = 0;
  for (const r of records) {
    if (r.totalMinutesStudied < 1) continue;
    const day = recordedDay(r);
    if (day) days.add(+day);
    else legacyDaysForReview++;
  }
  const today = +studyDay(now);
  let last, run = 0, longestStreak = 0;
  for (const day of [...days].filter(d => d <= today).sort((a,b) => a-b)) {
    run = last === day - dayMs ? run + 1 : 1;
    longestStreak = Math.max(longestStreak, run);
    last = day;
  }
  return { currentStreak: last >= today - dayMs ? run : 0, longestStreak, legacyDaysForReview };
}
