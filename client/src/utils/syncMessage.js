export function sanitizeSyncMessage(message) {
  if (!message || typeof message !== 'string') return null;
  const trimmed = message.trim();
  if (!trimmed) return null;
  if (/github_token/i.test(trimmed)) {
    return 'Public GitHub metrics synced; contribution calendar and PR analytics are currently unavailable.';
  }
  return trimmed;
}

export function getEffectiveGithubWeight(scoreBreakdown = {}) {
  const explicitWeight = Number(scoreBreakdown?.githubWeight || 0);
  if (explicitWeight > 0) return explicitWeight;
  return Number((
    (scoreBreakdown?.engActivityWeight || 0) +
    (scoreBreakdown?.repoQualityWeight || 0) +
    (scoreBreakdown?.breadthWeight || 0)
  ).toFixed(4));
}

export function isGithubCalendarAvailable(profile) {
  const cal = profile?.githubContributionCalendar;
  const raw = profile?.codingStats?.rawMetrics?.github;
  if (raw?.calendarAvailable === false) return false;
  if (cal?.syncStatus === 'UNAVAILABLE') return false;
  return Boolean(
    (Array.isArray(cal?.weeks) && cal.weeks.length > 0) ||
    cal?.lastSuccessfulSync ||
    (raw?.activeDaysLast365 !== null && raw?.activeDaysLast365 !== undefined && !raw?.calendarError)
  );
}

export function isGithubPrSearchAvailable(profile) {
  const raw = profile?.codingStats?.rawMetrics?.github;
  if (!raw) return false;
  if (raw.prsError || raw.prSearchAvailable === false) return false;
  return raw.qualifiedMergedPRsCount !== null && raw.qualifiedMergedPRsCount !== undefined;
}
