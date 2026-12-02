import assert from "node:assert/strict";
import test from "node:test";
import { analyzeHeadToHead, groupHeadToHead, normalizeMatchResult } from "./head-to-head.mjs";

function result(day, won) {
  return { matchId: `match-${day}`, finishedAt: `2026-11-${String(day).padStart(2, "0")}T12:00:00Z`, won };
}

test("head-to-head separates same-named accounts and searches prior names of a renamed player", () => {
  const recent = result(5, false);
  const other = result(3, true);
  const first = result(2, true);
  const groups = groupHeadToHead([
    { ...recent, opponent: { id: "rival-1", name: "Rival" } },
    { ...other, opponent: { id: "rival-2", name: "Rival" } },
    { ...first, opponent: { id: "rival-1", name: "Old Rival" } },
  ]);
  assert.deepEqual(groups, [
    { id: "rival-1", names: ["Rival", "Old Rival"], results: [recent, first] },
    { id: "rival-2", names: ["Rival"], results: [other] },
  ]);
});

test("match winner and set scores follow the listing's player order, never the leg score", () => {
  const match = {
    id: "match-one", finishedAt: "2019-11-12T12:00:00Z", winner: 0, targetSets: 2,
    players: [{ userId: "rival", name: "Rival", index: 1 }, { userId: "self", index: 0 }],
    scores: [{ sets: 2, legs: 4 }, { sets: 1, legs: 5 }],
  };
  assert.deepEqual(normalizeMatchResult(match, "self"), {
    opponent: { id: "rival", name: "Rival" },
    matchId: "match-one", finishedAt: match.finishedAt, won: false,
    score: { you: 1, opponent: 2, unit: "sets" },
  });
  assert.equal(normalizeMatchResult({ ...match, winner: 1 }, "self").won, true);
  assert.equal(normalizeMatchResult({ ...match, winner: -1 }, "self").won, null);
  assert.equal(normalizeMatchResult({ ...match, winner: null }, "self").won, null);
  assert.deepEqual(normalizeMatchResult({ ...match, targetSets: 0 }, "self").score,
    { you: 5, opponent: 4, unit: "legs" });
  assert.equal(normalizeMatchResult({ ...match, players: [...match.players, { userId: "third" }] }, "self"), null);
  assert.equal(normalizeMatchResult({ ...match, players: [{ ...match.players[0], cpuPPR: 60 }, match.players[1]] }, "self"), null);
  assert.equal(normalizeMatchResult({ ...match, finishedAt: null }, "self"), null);
});

test("form shows swings over disjoint decided-match groups, with a shorter oldest group", () => {
  const results = [
    false, false, true, true, true,
    ...Array.from({ length: 10 }, (_, index) => index < 2),
    null,
    ...Array.from({ length: 10 }, (_, index) => index < 8),
  ].map((won, index) => result(index + 1, won));
  const { wins, losses, form } = analyzeHeadToHead(results.toReversed());
  assert.deepEqual([wins, losses], [13, 12]);
  assert.deepEqual(form, [
    { start: results[0].finishedAt, end: results[4].finishedAt, wins: 3, losses: 2 },
    { start: results[5].finishedAt, end: results[14].finishedAt, wins: 2, losses: 8 },
    { start: results[16].finishedAt, end: results[25].finishedAt, wins: 8, losses: 2 },
  ]);
});

test("ties stay even and matches without a recorded winner do not create a form period", () => {
  const last = result(3, false);
  const unknown = result(2, null);
  const first = result(1, true);
  assert.deepEqual(analyzeHeadToHead([last, unknown, first]).form, [
    { start: first.finishedAt, end: last.finishedAt, wins: 1, losses: 1 },
  ]);
  assert.deepEqual(analyzeHeadToHead([unknown]), { wins: 0, losses: 0, form: [] });
});
