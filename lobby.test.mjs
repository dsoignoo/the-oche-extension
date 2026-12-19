import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { inviteNextFixture, lobbySender, planInvites } from "./lobby.mjs";

const fixture = { id: "D", names: ["Ann Ace", "Ben Hawk"] };
const roster = [
  { name: "Anne Ace", challonge: ["Ann Ace"], autodarts: ["ace"] },
  { name: "Ben Hawk", challonge: [], autodarts: ["hawk"] },
];
const account = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const lobbyId = "00000000-0000-4000-8000-000000000003";
const lobby = { id: lobbyId, host: { id: account, name: "Ace" }, players: [{ userId: account, name: "Ace" }] };
const friend = (id = other, name = "HAWK", status = "Online") => ({ user: { id, name }, requestStatus: "Accepted", status });

function inviteSetup(options = {}) {
  const calls = [];
  const inputs = {
    expected: "D", fixture, roster, lobbyId, account, ...options,
    async request(path, method = "GET") {
      calls.push([method, path]);
      if (path === "/as/v0/friends/") return options.friends ?? [friend()];
      if (method === "GET") return options.lobby ?? lobby;
      if (options.rejectInvite) throw options.rejectInvite;
    },
  };
  return { invite: () => inviteNextFixture(inputs), calls };
}

test("only the top-level Autodarts lobby can issue a request, including after SPA navigation", () => {
  const origin = "https://play.autodarts.com";
  const tab = { id: 3, url: `${origin}/lobby/${lobbyId}?tab=setup` };
  const sender = { id: "oche", frameId: 0, tab, url: `${origin}/lobby/local-${lobbyId}` };
  assert.equal(lobbySender(sender, "oche"), lobbyId);
  assert.equal(lobbySender({ ...sender, url: `${origin}/statistics` }, "oche"), lobbyId);
  for (const bad of [{ frameId: 1 }, { tab: undefined }, { id: "other" }, { tab: { id: 3 } },
    { tab: { ...tab, url: `${origin}/matches/${lobbyId}` } }, { tab: { ...tab, url: `https://other.test/lobby/${lobbyId}` } },
    { url: `https://other.test/lobby/${lobbyId}` }])
    assert.equal(lobbySender({ ...sender, ...bad }, "oche"), null);
});

test("the invitation works with redirects forbidden on authenticated requests", async (t) => {
  const sent = [];
  const base = `/gs/v0/lobbies/${lobbyId}`;
  const server = createServer((req, res) => {
    if (req.url === "/as/v0/friends") return res.writeHead(301, { location: "/as/v0/friends/" }).end();
    if (req.method === "POST" && req.url === `${base}/invitations/${other}`) {
      sent.push(req.url);
      return res.writeHead(204).end();
    }
    const data = req.url === "/as/v0/friends/" ? [friend()] : req.url === base ? lobby : null;
    if (!data) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function request(path, method = "GET") {
    const reply = await fetch(`${origin}${path}`, { method, redirect: "error" });
    assert.ok(reply.ok);
    if (method === "GET") return reply.json();
  }
  await assert.rejects(request("/as/v0/friends"), TypeError);
  assert.equal((await inviteNextFixture({ expected: "D", fixture, roster, lobbyId, account, request }))[1].status, "sent");
  assert.deepEqual(sent, [`${base}/invitations/${other}`]);
});

test("matches the saved aliases, skips the host, and sends the native invitation to the exact friend", async () => {
  const { invite, calls } = inviteSetup({ friends: [friend(), friend("unrelated", "Hawke")] });
  assert.deepEqual(await invite(), [{ name: fixture.names[0], status: "you" }, { name: fixture.names[1], status: "sent" }]);
  assert.deepEqual(calls.filter(([method]) => method === "POST"), [["POST", `/gs/v0/lobbies/${lobbyId}/invitations/${other}`]]);
});

test("a spectator host can invite both fixture players, but neither ambiguous nor unavailable friends are invited", async () => {
  const host = { ...lobby, host: { id: account, name: "Spectator" }, players: [] };
  const first = friend("ace-id", "ace");
  const { invite, calls } = inviteSetup({ lobby: host, friends: [first, friend()] });
  assert.deepEqual((await invite()).map(({ status }) => status), ["sent", "sent"]);
  assert.equal(calls.filter(([method]) => method === "POST").length, 2);
  assert.deepEqual(planInvites(fixture, roster, host, [first, friend(), friend("another")], account).map(({ status }) => status), ["ready", "ambiguous"]);
  for (const [unavailable, status] of [
    [friend(other, "hawk", "Offline"), "offline"],
    [{ ...friend(), activity: "playing-match" }, "busy"],
    [{ ...friend(), requestStatus: "Sent" }, "not-accepted"],
  ]) {
    const testCase = inviteSetup({ friends: [unavailable] });
    assert.equal((await testCase.invite())[1].status, status);
    assert.ok(testCase.calls.every(([method]) => method === "GET"));
  }
});

test("pending invites and local guests are not duplicated; a failure is not reported as sent", async () => {
  for (const [occupant, status] of [[{ userId: other, isPending: true }, "pending"], [{ name: "hawk" }, "present"]]) {
    const { invite, calls } = inviteSetup({ lobby: { ...lobby, players: [...lobby.players, occupant] } });
    assert.equal((await invite())[1].status, status);
    assert.ok(calls.every(([method]) => method === "GET"));
  }
  for (const rejectInvite of [new Error("network timeout"), Object.assign(new Error("Bad Gateway"), { httpStatus: 502 })]) {
    const { invite, calls } = inviteSetup({ rejectInvite });
    assert.equal((await invite())[1].status, "not-confirmed");
    assert.equal(calls.filter(([method]) => method === "POST").length, 1);
  }
});

test("HTTP rejections stay visible, and session expiry prevents another POST", async () => {
  const denial = inviteSetup({ rejectInvite: Object.assign(new Error("Forbidden"), { httpStatus: 403 }) });
  assert.deepEqual((await denial.invite())[1], { name: fixture.names[1], status: "rejected", httpStatus: 403 });

  const spectator = { ...lobby, host: { id: account, name: "Spectator" }, players: [] };
  const expiry = inviteSetup({
    lobby: spectator,
    friends: [friend("ace-id", "ace"), friend()],
    rejectInvite: Object.assign(new Error("Unauthorized"), { code: "SESSION_EXPIRED" }),
  });
  assert.deepEqual((await expiry.invite()).map(({ status }) => status), ["reconnect", "reconnect"]);
  assert.equal(expiry.calls.filter(([method]) => method === "POST").length, 1);
});

test("a local lobby is never submitted to the online invite API", async () => {
  const local = inviteSetup({ lobbyId: `local-${lobbyId}` });
  await assert.rejects(local.invite(), /Convert this local lobby/);
  assert.deepEqual(local.calls, []);
});

test("no invite is sent for a stale fixture, non-host, or Autodarts tournament lobby", async () => {
  const stale = inviteSetup({ expected: "C" });
  await assert.rejects(stale.invite(), /fixture changed/);
  assert.deepEqual(stale.calls, []);
  for (const [state, message] of [[{ ...lobby, host: { id: other } }, /host/], [{ ...lobby, tournamentId: "ad-league" }, /custom Autodarts lobby/]]) {
    const { invite, calls } = inviteSetup({ lobby: state });
    await assert.rejects(invite(), message);
    assert.ok(calls.every(([method]) => method === "GET"));
  }
});
