import { normalizeName } from "./league.mjs";

const nonnegative = (value) => Number.isSafeInteger(value) && value >= 0;
const statLine = () => ({ legs: 0, points: 0, darts: 0, hits: 0, attempts: 0, maximums: null });

export function playerPerformance(match, names) {
  if (match?.variant !== "X01" || match.players?.length !== 2 ||
      !Array.isArray(match.games) || !Array.isArray(match.legStats)) return null;
  const playerIds = names.map((name) => {
    const players = match.players.filter((player) => typeof player.name === "string" && normalizeName(player.name) === normalizeName(name));
    return players.length === 1 ? players[0].id : null;
  });
  if (!playerIds.every(Boolean) || playerIds[0] === playerIds[1]) return null;
  const completed = new Set(match.games.filter((game) => game.variant === "X01" &&
    Number.isFinite(Date.parse(game.finishedAt)) && playerIds.includes(game.winnerPlayerId)).map((game) => game.id));
  const lines = playerIds.map(statLine);
  const seen = playerIds.map(() => new Set());
  for (const leg of match.legStats) {
    for (const stat of leg.stats ?? []) {
      const i = playerIds.indexOf(stat.playerId);
      if (i < 0 || !completed.has(stat.gameId) || seen[i].has(stat.gameId)) continue;
      if (!nonnegative(stat.score) || !nonnegative(stat.dartsThrown) || !stat.dartsThrown) continue;
      seen[i].add(stat.gameId);
      const row = lines[i];
      row.legs++;
      row.points += stat.score;
      row.darts += stat.dartsThrown;
      if (nonnegative(stat.checkouts) && nonnegative(stat.checkoutsHit) && stat.checkouts >= stat.checkoutsHit) {
        row.hits += stat.checkoutsHit;
        row.attempts += stat.checkouts;
      }
      if (nonnegative(stat.total180)) row.maximums = (row.maximums ?? 0) + stat.total180;
    }
  }
  return lines.some((row) => row.legs) ? lines : null;
}

export function fixtureScore(resource, match) {
  const fields = resource.attributes;
  let pairs = fields.score_in_sets;
  if (!Array.isArray(pairs) || !pairs.length) {
    const pointRows = fields.points_by_participant;
    if (Array.isArray(pointRows) && pointRows.length) {
      const scores = match.players.map((id) => pointRows.find((row) => String(row.participant_id) === id)?.scores);
      if (scores.every(Array.isArray) && scores[0].length && scores[0].length === scores[1].length)
        pairs = scores[0].map((score, i) => [score, scores[1][i]]);
    }
  }
  if (!Array.isArray(pairs) || !pairs.length) {
    const csv = typeof fields.scores === "string" && /^\s*\d+\s*-\s*\d+\s*(,\s*\d+\s*-\s*\d+\s*)*$/.test(fields.scores);
    pairs = csv ? fields.scores.split(",").map((pair) => pair.split("-").map(Number)) : [];
  }
  const totals = [0, 0];
  let difference = 0;
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(nonnegative)) return null;
    totals[0] += pair[0];
    totals[1] += pair[1];
    difference += Math.sign(pair[0] - pair[1]);
  }
  return pairs.length ? { totals, tied: difference === 0 } : null;
}

export function tournamentSummary(participants, fixtures) {
  const rows = new Map(participants.map(({ id, name }) => [id, {
    id, name, played: 0, wins: 0, losses: 0, ties: 0, remaining: 0, scoreFor: 0, scoreAgainst: 0, scored: 0,
    performance: statLine(),
  }]));
  let completed = 0, open = 0, pending = 0, linked = 0, measured = 0;
  for (const { state, players, score, winner, performance, hasLink } of fixtures) {
    const pair = players.map((id) => rows.get(id));
    if (!pair.every(Boolean)) continue;
    if (state !== "complete") {
      if (state === "open") open++;
      else pending++;
      for (const row of pair) row.remaining++;
      continue;
    }
    completed++;
    if (hasLink) linked++;
    if (performance) measured++;
    const decided = players.includes(winner);
    for (const [i, row] of pair.entries()) {
      row.played++;
      if (decided) row[players[i] === winner ? "wins" : "losses"]++;
      else if (score?.tied) row.ties++;
      if (score) {
        row.scored++;
        row.scoreFor += score.totals[i];
        row.scoreAgainst += score.totals[1 - i];
      }
      if (performance?.[i]) {
        const value = performance[i];
        for (const key of ["legs", "points", "darts", "hits", "attempts"]) row.performance[key] += value[key];
        if (value.maximums !== null) row.performance.maximums = (row.performance.maximums ?? 0) + value.maximums;
      }
    }
  }
  return {
    completed, open, pending, linked, measured,
    players: [...rows.values()].sort((a, b) => b.wins - a.wins || (b.scoreFor - b.scoreAgainst) - (a.scoreFor - a.scoreAgainst) || a.name.localeCompare(b.name)),
  };
}
