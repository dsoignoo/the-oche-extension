import assert from "node:assert/strict";
import test from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { createChallongeBridge } from "./challonge.mjs";
import { createChallongeKeyStore } from "./challonge-key.mjs";

const url = "https://challonge.com/example-league";
const done = {
  id: "darts-1", variant: "X01", finishedAt: "2026-12-18T19:00:00Z", winner: 1,
  players: [{ name: "Guest A" }, { userId: "self", name: "Guest B" }], scores: [{ legs: 1, sets: 0 }, { legs: 3, sets: 2 }],
};
const fixture = (id, round) => ({
  id, attributes: { state: "open", round, identifier: id, score_in_sets: [], scores: "" },
  relationships: { player1: { data: { id: "22" } }, player2: { data: { id: "11" } } },
});
const participants = [
  { id: "11", attributes: { name: "Person A" } }, { id: "22", attributes: { name: "Person B" } },
];
const load = { kind: "load", url, key: "local-only-test-key" };
const report = {
  kind: "report", tournament: "example-league", sourceId: done.id, fixtureId: "F3", players: ["11", "22"],
};
const retry = { kind: "report", tournament: report.tournament, sourceId: report.sourceId };

function storage() {
  const state = {};
  return {
    async set(patch) { Object.assign(state, structuredClone(patch)); },
    async get(keys) {
      return Object.fromEntries([keys].flat().filter((key) => Object.hasOwn(state, key)).map((key) => [key, structuredClone(state[key])]));
    },
    async remove(key) { delete state[key]; },
  };
}

function setup(items = [done], inputParticipants = participants) {
  const sessionStore = storage(), localStore = storage(), indexedDB = new IDBFactory();
  const fixtures = new Map(["F1", "F2", "F3"].map((id, i) => [id, fixture(id, i + 1)]));
  const posts = [];
  const control = { account: "self", disconnect: false, key: load.key };
  const requests = [];
  const dependencies = {
    sessionStore, localStore, keyStore: createChallongeKeyStore(indexedDB),
    currentAccount: () => control.account,
    readAutodarts: async () => ({ response: { items }, account: control.account }),
    async fetchJson(input, options) {
      const url = new URL(input);
      const route = url.pathname.split("/").at(-1);
      requests.push(input);
      if (options.headers.Authorization !== control.key) return new Response(null, { status: 401 });
      const json = (data) => Response.json({ data });
      if (route === "tournaments.json") return json([]);
      if (route === "participants.json") {
        const start = 25 * (Number(url.searchParams.get("page")) - 1);
        return json(inputParticipants.slice(start, start + 25));
      }
      if (route === "matches.json") return json([...fixtures.values()]);
      const id = route.slice(0, -5);
      const match = fixtures.get(id);
      if (options.method !== "PUT") return json(match);
      const body = JSON.parse(options.body);
      posts.push({ id, body });
      const scores = body.data.attributes.match;
      match.attributes.state = "complete";
      match.attributes.winner_id = Number(scores.find((score) => score.advancing).participant_id);
      match.attributes.score_in_sets = [["22", "11"].map((id) => Number(scores.find((score) => score.participant_id === id).score_set))];
      if (control.disconnect) throw new TypeError("connection lost after write");
      return json(match);
    },
  };
  const restart = (freshSession = false) => createChallongeBridge({
    ...dependencies,
    sessionStore: freshSession ? storage() : sessionStore,
    keyStore: createChallongeKeyStore(indexedDB),
  });
  return { bridge: restart(), restart, fixtures, posts, control, requests };
}

test("a verified organizer key works after Chrome session loss and is never returned to a page", async () => {
  const { bridge, restart, posts, control } = setup();
  assert.deepEqual(await bridge({ kind: "key-status" }), { saved: false });
  assert.deepEqual(await bridge({ kind: "save-key", key: load.key }), { saved: true });
  const reopened = restart(true);
  assert.deepEqual(await reopened({ kind: "key-status" }), { saved: true });
  assert.equal((await reopened({ kind: "next", url })).fixture.id, "F1");
  await assert.rejects(reopened({ kind: "save-key", key: "invalid-replacement" }), /rejected this API key/);
  assert.equal((await reopened({ kind: "load", url })).recent[0].id, done.id);
  assert.deepEqual(posts, []);

  control.key = "new-organizer-key";
  await reopened({ kind: "save-key", key: control.key });
  await assert.rejects(reopened(report), /Load fresh matches/);
  assert.equal((await restart(true)({ kind: "next", url })).fixture.id, "F1");
  await reopened({ kind: "forget-key" });
  const afterRemoval = restart(true);
  assert.deepEqual(await afterRemoval({ kind: "key-status" }), { saved: false });
  await assert.rejects(afterRemoval({ kind: "next", url }), /save the Challonge organizer key/);
});

test("three rematches require an exact fixture and score follows the selected participant, not bracket order", async () => {
  const { bridge, posts } = setup();
  const { recent, fixtures } = await bridge(load);
  assert.deepEqual(recent.map(({ names, scores }) => [names, scores]), [[done.players.map(({ name }) => name), [1, 3]]]);
  assert.deepEqual(fixtures.map(({ id }) => id), ["F1", "F2", "F3"]);
  await assert.rejects(bridge(retry), /exact Challonge fixture/);
  await assert.rejects(bridge({ ...report, players: ["22", "33"] }), /exact Challonge fixture/);
  assert.deepEqual(posts, []);
  assert.deepEqual(await bridge(report), { label: "F3" });
  assert.deepEqual(posts, [{ id: "F3", body: { data: { type: "Match", attributes: { match: [
    { participant_id: "11", score_set: "1", advancing: false }, { participant_id: "22", score_set: "3", advancing: true },
  ] } } } }]);
  assert.deepEqual(await bridge({ ...report, fixtureId: "F2" }), { label: "F3" });
  assert.equal(posts.length, 1);
});

test("set-based results send sets, and bots, incomplete, tied and multiplayer results are unavailable", async () => {
  const items = [
    { ...done, targetSets: 2 },
    { ...done, id: "a", finishedAt: null }, { ...done, id: "b", winner: -1 },
    { ...done, id: "c", players: [{ name: "CPU", cpuPPR: 40 }, done.players[1]] },
    { ...done, id: "d", scores: [{ legs: 3 }, { legs: 3 }] },
    { ...done, id: "e", players: [...done.players, { name: "Third" }] },
  ];
  const { bridge, posts } = setup(items);
  const { recent } = await bridge(load);
  assert.deepEqual(recent.map(({ unit, scores }) => [unit, scores]), [["sets", [0, 2]]]);
  await bridge(report);
  assert.deepEqual(posts[0].body.data.attributes.match.map(({ score_set }) => score_set), ["0", "2"]);
});

test("does not overwrite fixtures already scored after preview, even when the score matches", async () => {
  const { bridge, fixtures, posts } = setup();
  await bridge(load);
  Object.assign(fixtures.get("F3").attributes, { state: "complete", winner_id: 22, score_in_sets: [[3, 1]] });
  await assert.rejects(bridge(report), /no longer open and unscored/);
  Object.assign(fixtures.get("F3").attributes, { state: "open", winner_id: null });
  await assert.rejects(bridge(report), /no longer open and unscored/);
  assert.equal(posts.length, 0);
});

test("an interrupted write is reconciled against the original fixture after a worker restart", async () => {
  const { bridge, restart, control, posts } = setup();
  await bridge(load);
  control.disconnect = true;
  await assert.rejects(bridge(report), /could not be reached/);
  const restarted = restart();
  const { recent } = await restarted({ ...load, key: "" });
  assert.deepEqual(recent[0].receipt, { state: "pending", label: "F3" });
  await assert.rejects(restarted({ ...report, fixtureId: "F2" }), /unresolved submission/);
  assert.deepEqual(await restarted(retry), { label: "F3" });
  assert.equal(posts.length, 1);
});

test("fetches later participant pages and denies a stale preview after an account switch", async () => {
  const all = [...Array.from({ length: 25 }, (_, i) => ({ id: String(i + 100), attributes: { name: `Guest ${i}` } })), ...participants];
  const { bridge, control, posts, requests } = setup([done], all);
  await assert.rejects(bridge({ ...load, url: "https://challonge.com.evil.test/example-league" }), /main tournament URL/);
  assert.equal(requests.length, 0);
  const preview = await bridge(load);
  assert.equal(preview.participants.length, 27);
  assert.equal(preview.fixtures.length, 3);
  control.account = "someone-else";
  await assert.rejects(bridge(report), /fresh matches/);
  assert.equal(posts.length, 0);
});
