import assert from "node:assert/strict";
import test from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { createHistoryReader } from "./history.mjs";
import { createHistoryStore } from "./history-store.mjs";
import { createStatsReader } from "./stats.mjs";

const finished = "2026-11-16T12:00:00.000Z";
function detail(completed = finished, missed = false) {
  return {
    id: "match-one", variant: "X01", type: "Online", finishedAt: completed,
    settings: { baseScore: 40, inMode: "Straight", outMode: "Double" },
    players: [{ id: "self", userId: "user-one" }],
    games: [{
      id: "leg-one", variant: "X01", winnerPlayerId: "self",
      createdAt: "2026-11-16T11:59:00.000Z", finishedAt: completed,
      turns: [{ playerId: "self", turn: 0, finishedAt: completed, score: 0, points: 40, busted: false,
        throws: [
          ...(missed ? [{ segment: { name: "Miss", number: 0, multiplier: 0 } }] : []),
          { segment: { name: "D20", number: 20, multiplier: 2 } },
        ],
      }],
    }],
    legStats: [{ stats: [{
      playerId: "self", gameId: "leg-one", score: 40, dartsThrown: missed ? 2 : 1,
      first9Score: 40, checkoutsHit: 1, checkouts: missed ? 2 : 1,
      less60: 1, plus60: 0, plus100: 0, plus140: 0, plus170: 0, total180: 0,
    }] }],
  };
}
const listing = (completed = finished) => ({
  items: [{ id: "match-one", variant: "X01", finishedAt: completed }], last: true,
});

test("completed match summaries survive a fresh reader and database connection", async () => {
  const factory = new IDBFactory();
  const firstStore = createHistoryStore(factory);
  const first = createHistoryReader(async (path) => path.includes("/filter?") ? listing() : detail(), firstStore).recent;
  await first("user-one", {}, 1);
  firstStore.close();
  const secondStore = createHistoryStore(factory);
  const second = createHistoryReader(async (path) => {
    if (path.includes("/filter?")) return listing();
    throw new Error("Saved completed match should not need another detail download");
  }, secondStore).recent;
  const result = await second("user-one", {}, 1);
  assert.equal(result.legs[0].gameId, "leg-one");
  assert.equal(result.legs[0].points, 40);
  assert.equal(result.legs[0].darts, 1);
  const summary = await secondStore.summary("user-one");
  assert.equal(summary.matches, 1);
  assert.equal(summary.legs, 1);
  secondStore.close();
});

test("a changed completion fingerprint replaces the saved match instead of returning stale darts", async () => {
  const store = createHistoryStore(new IDBFactory());
  let completed = finished;
  const read = createHistoryReader(async (path) => path.includes("/filter?")
    ? listing(completed) : detail(completed, completed !== finished), store).recent;
  assert.equal((await read("user-one", {}, 1)).legs[0].darts, 1);
  completed = "2026-11-16T13:00:00.000Z";
  assert.equal((await read("user-one", {}, 1)).legs[0].darts, 2);
  assert.equal(await store.get("user-one", "match-one", finished), null);
  assert.equal((await store.get("user-one", "match-one", completed)).legs[0].darts, 2);
  store.close();
});

test("clearing saved history while a detail download is pending cannot repopulate it", async () => {
  const store = createHistoryStore(new IDBFactory());
  let signalStarted;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  let finishDownload;
  const download = new Promise((resolve) => { finishDownload = resolve; });
  const second = detail();
  second.id = "match-two";
  second.games[0].id = "leg-two";
  second.legStats[0].stats[0].gameId = "leg-two";
  const read = createHistoryReader(async (path) => {
    if (path.includes("/filter?")) {
      const page = new URL(`https://test.invalid${path}`).searchParams.get("page");
      return page === "0"
        ? { ...listing(), last: false }
        : { items: [{ id: second.id, variant: "X01", finishedAt: finished }], last: true };
    }
    if (path.includes("/match-two/")) return second;
    signalStarted();
    return download;
  }, store).recent;
  const reading = read("user-one", {}, 1);
  await started;
  await store.clear();
  finishDownload(detail());
  const result = await reading;
  assert.equal(result.legs.length, 2);
  assert.equal(result.legs[0].points, 40);
  const summary = await store.summary("user-one");
  assert.equal(summary.matches, 0);
  assert.equal(summary.legs, 0);
  store.close();
});

const user = { userId: "user-one" };
const oldDate = "2019-08-01T12:00:00.000Z";
const lastDate = "2020-11-16T12:00:00.000Z";
const newerDate = "2020-11-17T12:00:00.000Z";
const newestDate = "2020-11-18T12:00:00.000Z";
const matchRow = (id, finishedAt, winner = 0) => ({
  id, finishedAt, winner, variant: "X01",
  players: [
    { id: "self", userId: user.userId, name: "Fixture" },
    { id: "rival", userId: "user-rival", name: "Rival" },
  ],
});

function historyFixture(rows) {
  const requests = { listings: [], details: [] };
  const fixture = {
    requests,
    rows,
    listLimit: Infinity,
    hideOlderThan: null,
    failDetail: null,
    upstream: async (path, token) => {
      if (path === "/user/v1/profile") return { username: token.userId };
      if (path.startsWith("/us/v0/profile/stats/x01?")) return {};
      const rows = token.userId === user.userId ? fixture.rows : [];
      if (path.includes("/filter?")) {
        const query = new URL(`https://test.invalid${path}`).searchParams;
        const begin = query.get("begin");
        const end = query.get("end");
        const page = Number(query.get("page"));
        const oldestFirst = query.get("sort") === "finished_at";
        requests.listings.push({ begin, end, page, oldestFirst });
        const candidates = rows.filter(({ finishedAt }) =>
          (!begin || finishedAt > begin) && (!end || finishedAt <= end));
        candidates.sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
        const available = oldestFirst ? candidates.reverse() : candidates
          .filter(({ finishedAt }) => !fixture.hideOlderThan || finishedAt >= fixture.hideOlderThan)
          .slice(0, fixture.listLimit);
        const size = Math.min(2, Number(query.get("size")));
        return { items: available.slice(page * size, (page + 1) * size), total_pages: Math.ceil(available.length / size) };
      }
      const id = path.split("/").at(-2);
      requests.details.push(id);
      if (fixture.failDetail === id) throw new Error("Fixture detail unavailable");
      const row = rows.find((match) => match.id === id);
      if (!row) return null;
      const data = detail(row.finishedAt);
      data.id = id;
      data.players = row.players;
      data.games[0].id = data.legStats[0].stats[0].gameId = `${id}-leg`;
      data.games[0].createdAt = new Date(Date.parse(row.finishedAt) - 60_000).toISOString();
      return data;
    },
  };
  return fixture;
}

async function completeHistory(read, params = {}, token = user) {
  for (let i = 0; i < 20; i++) {
    const result = await read("analytics", i === 0 ? params : { ...params, recheck: false }, token);
    if (result.progress.complete) return result;
  }
  assert.fail("History did not complete");
}

test("refresh and recent form share only the new listings, including a tied timestamp after restart", async () => {
  const factory = new IDBFactory();
  const fixture = historyFixture([matchRow("old", oldDate), matchRow("last", lastDate)]);
  const firstStore = createHistoryStore(factory);
  const initial = await completeHistory(createStatsReader(fixture.upstream, firstStore));
  assert.equal(initial.progress.oldest, oldDate);
  assert.equal(initial.analytics.numLegsPlayed, 2);
  assert.ok(fixture.requests.listings.every(({ begin }) => begin === null));
  firstStore.close();

  fixture.rows.push(matchRow("tie", lastDate, 1), matchRow("new", newerDate));
  const secondStore = createHistoryStore(factory);
  const read = createStatsReader(fixture.upstream, secondStore);
  fixture.requests.listings.length = fixture.requests.details.length = 0;
  await read("dashboard", { refresh: true }, user);
  const [recent, updated] = await Promise.all([read("insights", {}, user), completeHistory(read)]);
  assert.equal(recent.current.n, 4);
  assert.equal(updated.progress.newMatches, 2);
  assert.equal(updated.progress.oldest, oldDate);
  assert.equal(updated.analytics.numLegsPlayed, 4);
  assert.equal(updated.headToHead[0].results[0].matchId, "new");
  assert.deepEqual(updated.headToHead[0].results.filter(({ matchId }) => matchId === "tie"), [
    { matchId: "tie", finishedAt: lastDate, won: false, score: null },
  ]);
  assert.deepEqual(fixture.requests.listings.map(({ begin, page }) => [begin, page]), [
    ["2020-11-16T11:59:59.999Z", 0], ["2020-11-16T11:59:59.999Z", 1],
  ]);
  assert.deepEqual(fixture.requests.details.sort(), ["new", "tie"]);

  fixture.requests.listings.length = fixture.requests.details.length = 0;
  const earlier = await read("analytics", { start: "2019-08-01", end: "2019-08-01" }, user);
  assert.equal(earlier.analytics.numLegsPlayed, 1);
  assert.deepEqual(earlier.headToHead[0].results.map(({ matchId }) => matchId), ["old"]);
  assert.deepEqual(fixture.requests.listings, []);
  await read("dashboard", { refresh: true }, user);
  assert.equal((await completeHistory(read)).progress.newMatches, 0);
  assert.deepEqual(fixture.requests.details, []);
  assert.deepEqual(fixture.requests.listings.map(({ begin }) => begin), ["2020-11-17T11:59:59.999Z"]);
  secondStore.close();
});

test("a capped incremental listing retries its date range without moving the checkpoint past a gap", async () => {
  const fixture = historyFixture([matchRow("last", lastDate)]);
  const store = createHistoryStore(new IDBFactory());
  const read = createStatsReader(fixture.upstream, store);
  await completeHistory(read);
  fixture.rows.push(matchRow("middle", newerDate), matchRow("latest", newestDate));
  fixture.requests.listings.length = 0;
  fixture.listLimit = 2;
  fixture.hideOlderThan = newerDate;
  await read("dashboard", { refresh: true }, user);
  const partial = await completeHistory(read);
  assert.equal(partial.progress.coverageLimited, true);
  assert.equal(partial.analytics.numLegsPlayed, 3);
  assert.ok(fixture.requests.listings.some(({ end }) => end === newerDate));

  fixture.rows.push(matchRow("missing", "2020-11-17T02:00:00.000Z"));
  fixture.hideOlderThan = null;
  fixture.requests.listings.length = fixture.requests.details.length = 0;
  await read("dashboard", { refresh: true }, user);
  const recovered = await completeHistory(read);
  assert.equal(recovered.progress.coverageLimited, false);
  assert.equal(recovered.analytics.numLegsPlayed, 4);
  assert.ok(fixture.requests.listings.every(({ begin }) => begin === "2020-11-16T11:59:59.999Z"));
  assert.deepEqual(fixture.requests.details, ["missing"]);
  store.close();
});

test("the listing checkpoint survives a detail failure, and recheck finds older corrections without clearing details", async () => {
  const factory = new IDBFactory();
  const fixture = historyFixture([matchRow("old", oldDate), matchRow("last", lastDate)]);
  const firstStore = createHistoryStore(factory);
  const first = createStatsReader(fixture.upstream, firstStore);
  fixture.failDetail = "old";
  assert.equal((await first("analytics", {}, user)).progress.listed, true);
  await assert.rejects(first("analytics", {}, user), /Fixture detail unavailable/);
  assert.equal((await firstStore.summary(user.userId)).matches, 1);
  firstStore.close();

  fixture.failDetail = null;
  fixture.requests.listings.length = fixture.requests.details.length = 0;
  const store = createHistoryStore(factory);
  const read = createStatsReader(fixture.upstream, store);
  const resumed = await completeHistory(read);
  assert.equal(resumed.analytics.numLegsPlayed, 2);
  assert.deepEqual(fixture.requests.listings.map(({ begin }) => begin), ["2020-11-16T11:59:59.999Z"]);
  assert.deepEqual(fixture.requests.details, ["old"]);

  const older = "2017-05-05T00:00:00.000Z";
  fixture.rows = [matchRow("earlier", older), matchRow("last", lastDate, 1)];
  fixture.requests.listings.length = fixture.requests.details.length = 0;
  const rechecked = await completeHistory(read, { recheck: true });
  assert.equal(rechecked.progress.oldest, older);
  assert.deepEqual(rechecked.headToHead[0].results.map(({ matchId, won }) => [matchId, won]), [
    ["last", false], ["earlier", true],
  ]);
  assert.ok(fixture.requests.listings.every(({ begin }) => begin === null));
  assert.deepEqual(fixture.requests.details, ["earlier"]);

  fixture.requests.listings.length = 0;
  const other = await completeHistory(read, {}, { userId: "someone-else" });
  assert.equal(other.analytics.numLegsPlayed, 0);
  assert.deepEqual(fixture.requests.listings.map(({ begin }) => begin), [null]);
  await store.clear();
  fixture.requests.listings.length = 0;
  const rebuilt = await completeHistory(read);
  assert.equal(rebuilt.analytics.numLegsPlayed, 2);
  assert.ok(fixture.requests.listings.every(({ begin }) => begin === null));
  store.close();
});
