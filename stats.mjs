import { createHistoryReader } from "./history.mjs";
import { analyzeLegs } from "./insights.mjs";
import { analyzeHistory } from "./analytics.mjs";
import { groupHeadToHead } from "./head-to-head.mjs";

export function parseFilters(params = {}) {
  const limit = String(params.limit ?? "200");
  const start = params.start ?? null;
  const end = params.end ?? null;
  const interval = params.interval ?? "daily";
  const validDate = (value) =>
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
  if (
    !["25", "50", "100", "200", "250", "500"].includes(limit) ||
    !["daily", "weekly", "monthly"].includes(interval) ||
    ((start !== null || end !== null) &&
      (!validDate(start) || !validDate(end) || start > end))
  ) throw new Error("Choose a valid leg window, date range, and interval.");
  return { limit: Number(limit), start, end, interval };
}

function selectRange(records, { start, end }) {
  if (start === null) return Array.isArray(records) ? records : [...records];
  const from = Date.parse(start);
  const until = Date.parse(end) + 86_400_000;
  const selected = [];
  for (const record of records) {
    const finished = Date.parse(record.finishedAt);
    if (finished >= from && finished < until) selected.push(record);
  }
  return selected;
}

export function createStatsReader(upstream, historyStore) {
  const readHistory = createHistoryReader(upstream, historyStore);
  return async function readStats(kind, params = {}, token) {
    const filters = parseFilters(params);
    if (kind === "insights") {
      const { legs, coverage } = await readHistory.recent(token.userId, token, filters.limit);
      return {
        ...analyzeLegs(legs, filters.limit),
        coverage,
        fetchedAt: new Date().toISOString(),
      };
    }
    if (kind === "analytics") {
      const scan = await readHistory.sync(token.userId, token, params.refresh === true);
      const found = scan.matches.length;
      const complete = scan.listed && scan.processed === found;
      const indexKey = `${scan.id}:${scan.revision}:${filters.start}:${filters.end}`;
      const payload = {
        indexKey,
        progress: {
          found, total: scan.listed ? found : scan.total, processed: scan.processed,
          skippedMatches: scan.skippedMatches, listed: scan.listed, complete,
          oldest: scan.oldest === null ? null : new Date(scan.oldest).toISOString(),
          coverageLimited: scan.coverageLimited,
        },
      };
      if (params.indexKey !== indexKey)
        payload.headToHead = groupHeadToHead(selectRange(scan.matchups, filters));
      if (complete)
        payload.analytics = analyzeHistory(selectRange(scan.games.values(), filters), {
          historyExhausted: !scan.coverageLimited,
          skippedLegs: scan.skippedLegs,
          skippedMatches: scan.skippedMatches,
        });
      return payload;
    }
    if (kind !== "dashboard") throw new Error("Unsupported statistics request.");
    const [profile, recent] = await Promise.all([
      upstream("/user/v1/profile", token),
      upstream(`/us/v0/profile/stats/x01?limit=${filters.limit}`, token),
    ]);
    return {
      profile: {
        username: profile.username,
        firstName: profile.firstName,
        country: profile.country,
      },
      recent,
      filters,
      fetchedAt: new Date().toISOString(),
    };
  };
}
