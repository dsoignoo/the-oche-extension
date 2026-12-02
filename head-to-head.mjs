export const RECENT_MATCHES = 10;
export const MATCH_FORM_WINDOW = 10;

// The match-history listing indexes winner and scores by position in players.
// A missing winner is not a loss or a draw; leg results cannot determine it.
export function normalizeMatchResult(match, userId) {
  const { id: matchId, finishedAt, players, winner } = match;
  if (!Array.isArray(players) || players.length !== 2 ||
      !Number.isFinite(Date.parse(finishedAt))) return null;
  const self = players.findIndex((player) => player?.userId === userId);
  if (self < 0) return null;
  const other = players[1 - self];
  if (typeof other?.userId !== "string" || !other.userId ||
      other.userId === userId || other.cpuPPR != null) return null;
  const unit = match.targetSets > 0 ? "sets" : "legs";
  const left = match.scores?.[self]?.[unit];
  const right = match.scores?.[1 - self]?.[unit];
  const score = Number.isInteger(left) && left >= 0 && Number.isInteger(right) && right >= 0
    ? { you: left, opponent: right, unit }
    : null;
  return {
    opponent: { id: other.userId, name: typeof other.name === "string" ? other.name : "" },
    matchId,
    finishedAt,
    won: winner === 0 || winner === 1 ? winner === self : null,
    score,
  };
}

// The listing arrives newest first and deduplicated by match ID.
export function groupHeadToHead(records) {
  const groups = new Map();
  for (const { opponent, ...result } of records) {
    let group = groups.get(opponent.id);
    if (!group) {
      group = { id: opponent.id, names: new Set(), results: [] };
      groups.set(opponent.id, group);
    }
    const name = typeof opponent.name === "string" ? opponent.name.trim() : "";
    if (name) group.names.add(name);
    group.results.push(result);
  }
  return Array.from(groups.values(), ({ id, names, results }) => ({
    id, names: [...names], results,
  })).sort((a, b) => b.results.length - a.results.length);
}

export function analyzeHeadToHead(results) {
  const form = [];
  let group;
  let wins = 0;
  let losses = 0;
  // Count back from the newest decided match so the latest group is full
  // whenever there are enough results. Only the oldest group can be shorter.
  for (const { won, finishedAt } of results) {
    if (won === null) continue;
    if (!group || group.wins + group.losses === MATCH_FORM_WINDOW) {
      group = { start: finishedAt, end: finishedAt, wins: 0, losses: 0 };
      form.push(group);
    } else {
      group.start = finishedAt;
    }
    if (won) {
      wins++;
      group.wins++;
    } else {
      losses++;
      group.losses++;
    }
  }
  return { wins, losses, form: form.reverse() };
}
