import assert from "node:assert/strict";
import test from "node:test";
import { createStatsReader } from "./stats.mjs";
import { IDBFactory } from "fake-indexeddb";
import { createHistoryStore } from "./history-store.mjs";

const token = { userId: "test-user" };
const recent = { numLegs: 200, average: { average: 42 } };
const dates = ["2026-06-01T00:00:00.000Z", "2026-06-30T23:59:59.999Z", "2026-07-01T00:00:00.000Z"];
const settings = { baseScore: 101, inMode: "Straight", outMode: "Double" };
const segment = (name, number, multiplier) => ({ segment: { name, number, multiplier } });
const match = {
  id: "sample", variant: "X01", type: "Online", settings,
  players: [
    { id: "self", userId: token.userId },
    { id: "rival", userId: "rival-user", name: "Rival" },
  ],
  games: dates.map((finishedAt, index) => ({
    id: `game-${index}`, variant: "X01", settings, winnerPlayerId: "self",
    createdAt: new Date(Date.parse(finishedAt) - 60_000).toISOString(), finishedAt,
    turns: [
      { playerId: "self", turn: 0, finishedAt, score: 41, points: 60, busted: false,
        throws: [segment("S20", 20, 1), segment("S20", 20, 1), segment("S20", 20, 1)] },
      { playerId: "self", turn: 1, finishedAt, score: 0, points: 41, busted: false,
        throws: [segment("S1", 1, 1), segment("D20", 20, 2)] },
    ],
  })),
  legStats: dates.map((_, index) => ({ stats: [{
    playerId: "self", gameId: `game-${index}`, score: 101, dartsThrown: 5,
    first9Score: 101, checkouts: 1, checkoutsHit: 1,
    less60: 1, plus60: 1, plus100: 0, plus140: 0, plus170: 0, total180: 0,
  }, { playerId: "rival", gameId: `game-${index}` }] })),
};

function reader(failurePath, failure) {
  return createStatsReader(async (path) => {
    if (path === failurePath) throw failure;
    if (path === "/user/v1/profile") return { username: "test-player" };
    if (path === "/us/v0/profile/stats/x01?limit=200") return recent;
    if (path.startsWith("/as/v0/matches/filter?")) {
      if (failurePath === "history") throw failure;
      return { items: [{
        id: match.id, variant: "X01", finishedAt: dates[2], players: match.players, winner: 1,
      }], last: true };
    }
    if (path === "/as/v0/matches/sample/stats") return match;
    throw new Error(`Unexpected API request: ${path}`);
  }, createHistoryStore(new IDBFactory()));
}

test("date-range analytics use completed match legs rather than the recent aggregate sample", async () => {
  const read = reader();
  const june = { start: "2026-06-01", end: "2026-06-30", limit: "25" };
  const indexed = await read("analytics", june, token);
  assert.deepEqual(indexed.headToHead, []);
  const { analytics: result } = await read("analytics", june, token);
  assert.equal(result.numLegsPlayed, 2);
  assert.equal(result.numLegsWon, 2);
  assert.equal(result.numDarts, 10);
  assert.equal(result.numGames, 1);
  assert.equal(result.fun.playtime, 120);
  assert.equal(result.highVisits.plus60, 2);
  assert.deepEqual(result.doublePerformance.d20, { hits: 2, total: 2, percent: 1 });
  assert.equal(result.bestCheckouts[0].score, 41);
  assert.equal(result.bestCheckouts[0].targets, "S1 D20");
  const empty = await read("analytics", { start: "2026-08-01", end: "2026-08-31" }, token);
  assert.equal(empty.analytics.numLegsPlayed, 0);
  assert.equal(empty.analytics.numDarts, 0);
  assert.deepEqual(empty.analytics.bestGames, []);
  assert.deepEqual(empty.headToHead, []);
  const july = await read("analytics", { start: "2026-07-01", end: "2026-07-01" }, token);
  assert.equal(july.analytics.numLegsWon, 1);
  assert.deepEqual(july.headToHead[0].results, [{
    matchId: "sample", finishedAt: dates[2], won: false, score: null,
  }]);
});

test("match winners are searchable before any detailed legs load and retry resumes backfill", async () => {
  const oldDate = "2019-06-02T12:00:00Z";
  const items = Array.from({ length: 18 }, (_, i) => ({
    id: i === 17 ? "ancient" : `match-${i}`, variant: "X01",
    finishedAt: i === 17 ? oldDate : dates[2], players: match.players, winner: i % 2,
  }));
  const requests = [];
  let failOld = true;
  const read = createStatsReader(async (path) => {
    if (path.includes("/filter?")) {
      const params = new URL(`https://test.invalid${path}`).searchParams;
      if (params.get("sort") === "finished_at") return { items: [items.at(-1)] };
      const page = Number(params.get("page"));
      return { items: page === 0 ? items.slice(0, 11) : items.slice(11), total: 18, total_pages: 2 };
    }
    const id = path.split("/").at(-2);
    requests.push(id);
    if (id === "ancient" && failOld) throw new Error("Old detail unavailable");
    if (id === "match-15") return null;
    return { ...match, id, games: [], legStats: [] };
  }, createHistoryStore(new IDBFactory()));
  const first = await read("analytics", {}, token);
  assert.equal(first.progress.listed, false);
  assert.equal(first.headToHead[0].results.length, 11);
  assert.equal(first.analytics, undefined);
  const indexed = await read("analytics", { indexKey: first.indexKey }, token);
  assert.equal(indexed.progress.listed, true);
  assert.equal(indexed.headToHead[0].results.at(-1).finishedAt, oldDate);
  assert.deepEqual(requests, []);
  const batch = await read("analytics", { indexKey: indexed.indexKey }, token);
  assert.ok(batch.progress.processed > 0 && batch.progress.processed < items.length);
  assert.equal(batch.headToHead, undefined);
  await assert.rejects(read("analytics", {}, token), /Old detail unavailable/);
  failOld = false;
  const completed = await read("analytics", {}, token);
  assert.equal(completed.progress.complete, true);
  assert.equal(completed.progress.processed, items.length);
  assert.equal(completed.progress.skippedMatches, 1);
  assert.equal(requests.filter((id) => id === "match-16").length, 1);
  assert.equal(requests.filter((id) => id === "ancient").length, 2);
  requests.length = 0;
  await read("analytics", { refresh: true }, token);
  await read("analytics", {}, token);
  await read("analytics", {}, token);
  const refreshed = await read("analytics", {}, token);
  assert.equal(refreshed.progress.complete, true);
  assert.deepEqual(requests, []);
});

test("history failures remain explicit without preventing recent form from loading", async () => {
  const failure = Object.assign(new Error("History unavailable"), { code: "ACCESS_DENIED" });
  const read = reader("history", failure);
  const dashboard = await read("dashboard", {}, token);
  assert.equal(dashboard.profile.username, "test-player");
  assert.equal(dashboard.recent.average.average, 42);
  await assert.rejects(read("analytics", {}, token), (error) => error === failure);
  const again = await read("dashboard", {}, token);
  assert.equal(again.recent.numLegs, 200);
});

test("missing required profile or recent statistics never produces a partial dashboard", async () => {
  for (const path of ["/user/v1/profile", "/us/v0/profile/stats/x01?limit=200"]) {
    const error = Object.assign(new Error("Denied"), { code: "ACCESS_DENIED" });
    await assert.rejects(reader(path, error)("dashboard", {}, token), (actual) => actual === error);
  }
});
