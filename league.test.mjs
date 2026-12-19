import assert from "node:assert/strict";
import test from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { createChallongeBridge } from "./challonge.mjs";
import { createChallongeKeyStore } from "./challonge-key.mjs";
import { cleanRoster, leagueTitle, participantFor, rememberPairing } from "./league.mjs";
import { fixtureScore, tournamentSummary } from "./league-stats.mjs";

function storage() {
  const map = new Map();
  return {
    async set(entries) { for (const [id, value] of Object.entries(entries)) map.set(id, structuredClone(value)); },
    async get(keys) { return Object.fromEntries([keys].flat().filter((key) => map.has(key)).map((key) => [key, structuredClone(map.get(key))])); },
    async remove(key) { map.delete(key); },
  };
}

const person = (id, name) => ({ id, attributes: { name } });
const historical = { id: "prior", attributes: { url: "past-league", name: "Café Darts League 5.12.2026.", tournament_type: "round robin", round_robin_options: { iterations: 2 }, state: "complete" } };
const match = (id, state, score = [], winner = null) => ({ id, attributes: { state, round: 1, score_in_sets: score, winner_id: winner }, relationships: {
  player1: { data: { id: "2" } }, player2: { data: { id: "1" } },
} });
const result = { id: "score-1", variant: "X01", finishedAt: "2026-12-18T19:00:00Z", winner: 0,
  players: [{ name: "Ace" }, { name: "Hawk" }], scores: [{ legs: 3 }, { legs: 1 }] };
function detail() {
  const leg = (gameId, playerId, score, dartsThrown, extra) => ({ gameId, playerId, score, dartsThrown, ...extra });
  return {
    variant: "X01", players: [{ id: "p2", name: "Hawk" }, { id: "p1", name: "ACE" }],
    games: ["g1", "g2", "ignored"].map((id) => ({ id, variant: "X01", finishedAt: result.finishedAt, winnerPlayerId: id === "ignored" ? "ghost" : "p1" })),
    legStats: [{ stats: [
      leg("g1", "p1", 501, 15, { checkouts: 2, checkoutsHit: 1, total180: 2 }),
      leg("g1", "p2", 404, 12),
      leg("g2", "p1", 501, 30, { checkouts: 5, checkoutsHit: 1, total180: 0 }),
      leg("g2", "p1", 501, 30, { checkouts: 5, checkoutsHit: 1, total180: 0 }),
      leg("g2", "p2", 388, 24),
      leg("ignored", "p1", 501, 9, { total180: 3 }),
    ] }],
  };
}

function server() {
  const sessionStore = storage(), localStore = storage();
  const records = new Map([["past-league", { tournament: structuredClone(historical), participants: [person("1", "Ann Ace"), person("2", "Ben Hawk")], matches: [match("m1", "open"), match("m2", "complete", [[1, 3]], "1"), match("m3", "open")] }]]);
  const changes = [];
  const fail = { add: false, create: false, start: false };
  const upstream = [];
  const dependencies = {
    sessionStore, localStore, keyStore: createChallongeKeyStore(new IDBFactory()), currentAccount: () => "user",
    async readAutodarts(path) {
      upstream.push(path);
      return { response: path.endsWith("/stats") ? detail() : { items: [result] }, account: "user" };
    },
    async fetchJson(input, options) {
      const url = new URL(input), path = url.pathname.replace(/^\/v2.1|\.json$/g, "");
      const [, , slug, route, target] = path.split("/");
      const response = (data) => Response.json({ data });
      const attrs = options.body && JSON.parse(options.body).data.attributes;
      if (options.method !== "GET") changes.push({ method: options.method, path, attrs });
      if (!slug) {
        if (options.method === "GET") return response([historical]);
        const tournament = { id: attrs.url, attributes: { ...attrs, state: "pending" } };
        records.set(attrs.url, { tournament, participants: [], matches: [] });
        if (fail.create) { fail.create = false; throw new Error("lost create reply"); }
        return response(tournament);
      }
      const data = records.get(slug);
      if (!data) return new Response(null, { status: 404 });
      if (!route) return response(data.tournament);
      if (route === "participants") {
        if (options.method !== "GET") {
          for (const [i, { name }] of attrs.participants.entries()) data.participants.push(person(String(i + 1), name));
          if (fail.add) { fail.add = false; throw new Error("lost bulk add reply"); }
        }
        return response(data.participants);
      }
      if (route === "change_state") {
        data.tournament.attributes.state = "underway";
        if (fail.start) { fail.start = false; throw new Error("lost start reply"); }
        return response(data.tournament);
      }
      if (!target) return response(data.matches.filter((row) => !url.searchParams.has("state") || row.attributes.state === url.searchParams.get("state")));
      const fixture = data.matches.find(({ id }) => id === target);
      if (options.method === "PUT") Object.assign(fixture.attributes, {
        state: "complete", winner_id: attrs.match.find(({ advancing }) => advancing).participant_id,
        score_in_sets: [["2", "1"].map((id) => Number(attrs.match.find(({ participant_id }) => participant_id === id).score_set))],
      });
      return response(fixture);
    },
  };
  return { restart: () => createChallongeBridge(dependencies), records, changes, fail, upstream };
}

const key = "test-key";
const oldURL = "https://challonge.com/past-league";
const setup = { kind: "setup", prefix: "Café Darts League", date: "2026-12-18", rounds: 3, players: ["Ann Ace", "Ben Hawk", "Carol"] };

test("remembered aliases match fresh participant IDs while conflicting names stay manual", () => {
  let roster = cleanRoster([{ id: "friend", name: "Ann Ace", autodarts: [], challonge: ["Anne Oldname"] }]);
  roster = rememberPairing(roster, ["ACE", "hawk"], ["Anne Oldname", "Ben Hawk"]);
  assert.equal(participantFor(" ace ", [{ id: "new-42", name: "Ann Ace" }], roster), "new-42");
  assert.equal(participantFor("HAWK", [{ id: "new-60", name: "Ben Hawk" }], roster), "new-60");
  assert.equal(participantFor("ACE", [{ id: "1", name: "Ann Ace" }, { id: "2", name: "Anne Oldname" }], roster), "");
  assert.throws(() => rememberPairing(roster, ["ACE", "other"], ["Ben Hawk", "New Person"]), /already saved/);
  assert.equal(leagueTitle("Café Darts League", "2026-12-05"), "Café Darts League 5.12.2026.");
  assert.throws(() => leagueTitle("League", "2026-02-30"), /valid tournament date/);
});

test("reads past lineups, creates a dated darts bracket with the chosen roster, and starts only on request", async () => {
  const { restart, changes, records } = server();
  const bridge = restart();
  assert.deepEqual(await bridge({ kind: "history", key }), [{ id: "past-league", url: oldURL, name: historical.attributes.name, prefix: "Café Darts League", rounds: 2 }]);
  const old = await bridge({ kind: "lineup", url: oldURL });
  assert.deepEqual(old.names, ["Ann Ace", "Ben Hawk"]);
  const ready = await bridge(setup);
  assert.equal(ready.state, "pending");
  assert.equal(ready.name, "Café Darts League 18.12.2026.");
  assert.equal(changes[0].attrs.round_robin_options.iterations, 3);
  assert.equal(changes[0].attrs.game_name, "Darts");
  assert.deepEqual(records.get(new URL(ready.url).pathname.slice(1)).participants.map(({ attributes }) => attributes.name), setup.players);
  assert.equal(changes.length, 2);
  assert.equal((await bridge({ kind: "start", ...{ name: ready.name, url: ready.url } })).state, "underway");
  assert.deepEqual(changes.at(-1).attrs, { state: "start" });
});

test("eight selected friends are added in one request, with no friends carried over implicitly", async () => {
  const { restart, changes } = server();
  const players = Array.from({ length: 8 }, (_, index) => `Friend ${index + 1}`);
  await restart()({ ...setup, key, rounds: 2, players });
  assert.deepEqual(changes[1].attrs.participants.map(({ name }) => name), players);
  assert.equal(changes[0].attrs.round_robin_options.iterations, 2);
  assert.equal(changes.length, 2);
});

test("lost create, bulk-add and start replies reconcile without repeating writes across a restart", async () => {
  const { restart, changes, fail } = server();
  fail.create = fail.add = fail.start = true;
  await assert.rejects(restart()({ ...setup, key }), /could not be reached/);
  await assert.rejects(restart()({ ...setup, key }), /could not be reached/);
  const ready = await restart()({ ...setup, key });
  await assert.rejects(restart()({ ...setup, key, players: ["Ann Ace", "Different"] }), /already have a setup/);
  const start = { kind: "start", name: ready.name, url: ready.url };
  await assert.rejects(restart()(start), /could not be reached/);
  assert.equal((await restart()(start)).state, "underway");
  assert.deepEqual(changes.map(({ method }) => method), ["POST", "POST", "PUT"]);
});

test("only linked scores count toward detailed match stats; standings include manually reported fixtures", async () => {
  const { restart, upstream, changes } = server();
  const bridge = restart();
  await bridge({ kind: "load", url: oldURL, key });
  await bridge({ kind: "report", tournament: "past-league", sourceId: result.id, fixtureId: "m1", players: ["1", "2"] });
  const data = await bridge({ kind: "statistics", url: oldURL });
  assert.deepEqual([data.completed, data.open, data.pending, data.linked, data.measured], [2, 1, 0, 1, 1]);
  assert.deepEqual(data.players.map(({ scoreFor, scoreAgainst, wins, losses, remaining }) => [scoreFor, scoreAgainst, wins, losses, remaining]), [[6, 2, 2, 0, 1], [2, 6, 0, 2, 1]]);
  assert.deepEqual(data.players[0].performance, { legs: 2, points: 1002, darts: 45, hits: 2, attempts: 7, maximums: 2 });
  assert.deepEqual(data.players[1].performance, { legs: 2, points: 792, darts: 36, hits: 0, attempts: 0, maximums: null });
  assert.deepEqual(upstream.filter((path) => path.endsWith("/stats")), ["/as/v0/matches/score-1/stats"]);
  assert.equal(changes.length, 1);
});

test("links an existing score in reverse fixture order without changing Challonge or double-counting a source", async () => {
  const { restart, changes, records, upstream } = server();
  const bridge = restart();
  const { linkable } = await bridge({ kind: "load", url: oldURL, key });
  assert.deepEqual(linkable.map(({ id, scores }) => [id, scores]), [["m2", [1, 3]]]);
  const fields = { kind: "link", tournament: "past-league", sourceId: result.id, fixtureId: "m2", players: ["1", "2"] };
  await assert.rejects(bridge({ ...fields, players: ["2", "1"] }), /winner or score does not match/);
  await assert.rejects(bridge({ ...fields, fixtureId: "m1" }), /exact Challonge fixture/);
  const saved = records.get("past-league").matches[1].attributes.score_in_sets;
  saved[0][0] = 0;
  await assert.rejects(bridge(fields), /winner or score does not match/);
  saved[0][0] = 1;
  await bridge(fields);
  await bridge(fields);
  const refreshed = await restart()({ kind: "load", url: oldURL });
  assert.equal(refreshed.recent[0].receipt.state, "linked");
  assert.equal(refreshed.linkable.length, 0);
  const statistics = await restart()({ kind: "statistics", url: oldURL });
  assert.deepEqual([statistics.completed, statistics.linked, statistics.measured], [1, 1, 1]);
  assert.equal(statistics.players[0].performance.maximums, 2);
  assert.equal(upstream.filter((path) => path.endsWith("/stats")).length, 1);
  assert.deepEqual(changes, []);
});

test("next fixture skips completed and scored matches and follows the bracket's suggested order", async () => {
  const { restart, records, changes } = server();
  const bridge = restart();
  const fixtures = records.get("past-league").matches;
  fixtures[0].attributes.suggested_play_order = 4;
  fixtures[1].attributes.suggested_play_order = 1;
  fixtures[2].attributes.suggested_play_order = 2;
  fixtures[2].attributes.round = 9;
  const scored = match("already-scored", "open", [[2, 1]], "2");
  scored.attributes.suggested_play_order = 1;
  fixtures.push(scored);
  await bridge({ kind: "history", key });
  const command = { kind: "next", url: oldURL, refresh: true };
  assert.deepEqual((await bridge(command)).fixture, { id: "m3", round: 9, label: undefined, names: ["Ben Hawk", "Ann Ace"] });
  fixtures[2].attributes.state = "complete";
  assert.equal((await bridge(command)).fixture.id, "m1");
  fixtures[0].attributes.state = "complete";
  assert.equal((await bridge(command)).fixture, null);
  assert.deepEqual(changes, []);
});

test("complete draws count as ties; an opaque final score never invents wins or points", () => {
  const resource = { attributes: { scores: "3-1, 1-3" } };
  const players = ["1", "2"];
  const score = fixtureScore(resource, { players });
  const totals = tournamentSummary([{ id: "1", name: "A" }, { id: "2", name: "B" }], [
    { state: "complete", players, score }, { state: "complete", players, score: null },
  ]);
  assert.deepEqual(totals.players.map(({ played, wins, ties, scored, scoreFor }) => [played, wins, ties, scored, scoreFor]), [[2, 0, 1, 1, 4], [2, 0, 1, 1, 4]]);
});
