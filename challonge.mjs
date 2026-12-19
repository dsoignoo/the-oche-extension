import { BRACKET_REVISION, ChallongeError, createLeague, tournamentParticipants, tournamentSlug } from "./league.mjs";
import { fixtureScore, playerPerformance, tournamentSummary } from "./league-stats.mjs";
export { ChallongeError };

const API = "https://api.challonge.com/v2.1";
const SESSION = "challongePreview";
const AUTO_MATCHES = "/as/v0/matches/filter?size=50&page=0&sort=-finished_at&variant=X01";
const PAGE_SIZE = 25;

function sourceResult(match) {
  if (match?.variant !== "X01" || typeof match.id !== "string" || !match.id ||
      !Number.isFinite(Date.parse(match.finishedAt)) || !Array.isArray(match.players) || match.players.length !== 2 ||
      ![0, 1].includes(match.winner)) return null;
  const unit = match.targetSets > 0 ? "sets" : "legs";
  if (!Array.isArray(match.scores) || match.scores.length !== 2 ||
      !match.players.every((player) => typeof player?.name === "string" && player.name.trim() && player.cpuPPR == null)) return null;
  const scores = match.scores.map((score) => score?.[unit]);
  if (!scores.every((score) => Number.isSafeInteger(score) && score >= 0) ||
      scores[match.winner] <= scores[1 - match.winner]) return null;
  return {
    id: match.id, finishedAt: match.finishedAt, winner: match.winner, unit, scores,
    names: match.players.map((player) => player.name.trim()),
  };
}

function fixture(resource) {
  const fields = resource?.attributes;
  const links = resource?.relationships ?? fields?.relationships;
  const players = [links?.player1?.data?.id, links?.player2?.data?.id].map((id) => id == null ? "" : String(id));
  if (resource?.id == null || players.some((id) => !id) || players[0] === players[1]) return null;
  return { id: String(resource.id), players, round: fields?.round, label: fields?.identifier };
}

function unscored(resource) {
  const fields = resource?.attributes;
  return fields?.state === "open" && fields.winner_id == null &&
    (fields.score_in_sets == null || (Array.isArray(fields.score_in_sets) && !fields.score_in_sets.length)) &&
    (fields.points_by_participant == null || (Array.isArray(fields.points_by_participant) &&
      fields.points_by_participant.every(({ scores }) => Array.isArray(scores) && scores.length === 0))) &&
    (!fields.scores || /^\s*0\s*-\s*0\s*$/.test(fields.scores));
}

function reportedScore(resource, match = fixture(resource)) {
  const fields = resource?.attributes;
  const winner = String(fields?.winner_id ?? "");
  if (!match || fields.state !== "complete" || !match.players.includes(winner)) return null;
  let scores;
  if (Array.isArray(fields.score_in_sets) && fields.score_in_sets.length) {
    if (fields.score_in_sets.length === 1) scores = fields.score_in_sets[0];
  } else if (Array.isArray(fields.points_by_participant) && fields.points_by_participant.length) {
    scores = match.players.map((id) => {
      const values = fields.points_by_participant.find((row) => String(row.participant_id) === id)?.scores;
      return values?.length === 1 ? values[0] : undefined;
    });
  } else {
    scores = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(fields.scores)?.slice(1);
  }
  if (!Array.isArray(scores) || scores.length !== 2 || !scores.every((score) => /^\d+$/.test(score) && Number.isSafeInteger(Number(score))))
    return null;
  return { ...match, scores: scores.map(Number), winner };
}

function confirmed(resource, scores, winner) {
  const match = reportedScore(resource);
  return match?.winner === winner && match.players.every((id, i) =>
    scores.find(({ participant_id }) => participant_id === id)?.score_set === String(match.scores[i]));
}

function scoresFor(source, players) {
  return players.map((participant_id, i) => ({
    participant_id, score_set: String(source.scores[i]), advancing: i === source.winner,
  }));
}

function fixtureOrder(a, b) {
  return (a.round - b.round) || String(a.label).localeCompare(String(b.label), undefined, { numeric: true });
}

const receiptKey = (tournament, id) => `challongeReceipt:${tournament}:${id}`;
const linkKey = (tournament, fixtureId) => `challongeStatsLink:${tournament}:${fixtureId}`;

export function createChallongeBridge({ sessionStore, localStore, keyStore, currentAccount, readAutodarts, fetchJson = fetch }) {
  let busy = false;
  let nextCache;

  async function request(path, key, body, method = body ? "PUT" : "GET") {
    let response;
    try {
      response = await fetchJson(`${API}${path}`, {
        method,
        headers: {
          "Authorization-Type": "v1", Authorization: key,
          Accept: "application/json", "Content-Type": "application/vnd.api+json",
        },
        body: body ? JSON.stringify(body) : undefined,
        credentials: "omit", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12_000),
      });
    } catch {
      throw new ChallongeError("Challonge could not be reached. Check your connection and retry.");
    }
    if (!response.ok) {
      const status = response.status;
      const message = {
        401: "Challonge rejected this API key. Enter a valid key for the organizer account.",
        403: "This Challonge account cannot access or edit that tournament.",
        404: "Challonge could not find that tournament or fixture.",
        422: "Challonge rejected that change. Check the bracket before trying again.",
        429: "The Challonge API request limit was reached. Try again when the limit resets.",
      }[status] ?? `Challonge returned HTTP ${status}.`;
      const error = new ChallongeError(message);
      error.status = status;
      throw error;
    }
    try { return (await response.json()).data; } catch {
      throw new ChallongeError("Challonge returned unreadable match data.");
    }
  }

  async function list(path, key, filters = {}) {
    const rows = new Map();
    for (let page = 1; ; page++) {
      const query = new URLSearchParams({ ...filters, page, per_page: PAGE_SIZE });
      const batch = await request(`${path}?${query}`, key);
      if (!Array.isArray(batch) || batch.some((row) => row?.id == null || rows.has(String(row.id))))
        throw new ChallongeError("Challonge returned an invalid or repeated bracket page.");
      for (const row of batch) rows.set(String(row.id), row);
      if (batch.length < PAGE_SIZE) return rows.values();
    }
  }

  const league = createLeague({ request, list, store: localStore });

  async function nextFixture(url, key, refresh) {
    const tournament = tournamentSlug(url);
    if (!refresh && nextCache?.tournament === tournament && nextCache.key === key && nextCache.expires > Date.now())
      return nextCache.data;
    const base = `/tournaments/${encodeURIComponent(tournament)}`;
    const [participantRows, rows] = await Promise.all([
      list(`${base}/participants.json`, key), list(`${base}/matches.json`, key, { state: "open" }),
    ]);
    const participants = new Map(tournamentParticipants(participantRows).map(({ id, name }) => [id, name]));
    const candidates = [];
    for (const row of rows) {
      const match = fixture(row);
      if (!match || !unscored(row) || !match.players.every((id) => participants.has(id))) continue;
      const order = row.attributes.suggested_play_order;
      candidates.push({ match, order: Number.isInteger(order) && order > 0 ? order : Infinity });
    }
    candidates.sort((a, b) => (a.order - b.order) || fixtureOrder(a.match, b.match));
    const match = candidates[0]?.match;
    const data = { url, fixture: match ? {
      id: match.id, label: match.label, round: match.round, names: match.players.map((id) => participants.get(id)),
    } : null };
    nextCache = { tournament, key, expires: Date.now() + 25_000, data };
    return data;
  }

  async function load(message, key) {
    const tournament = tournamentSlug(message.url);
    const base = `/tournaments/${encodeURIComponent(tournament)}`;
    const [{ response, account }, participantRows, matchRows] = await Promise.all([
      readAutodarts(AUTO_MATCHES), list(`${base}/participants.json`, key), list(`${base}/matches.json`, key),
    ]);
    if (!Array.isArray(response?.items)) throw new ChallongeError("Autodarts did not return match history.");
    const results = Object.create(null);
    for (const row of response.items) {
      const result = sourceResult(row);
      if (result) results[result.id] = result;
    }
    const participants = tournamentParticipants(participantRows);
    const participantIds = new Set(participants.map(({ id }) => id));
    const fixtures = [];
    const completed = [];
    for (const row of matchRows) {
      const match = fixture(row);
      if (!match?.players.every((id) => participantIds.has(id))) continue;
      if (unscored(row)) fixtures.push(match);
      else {
        const reported = reportedScore(row, match);
        if (reported) completed.push(reported);
      }
    }
    fixtures.sort(fixtureOrder);
    const receipts = await localStore.get([
      ...Object.keys(results).map((id) => receiptKey(tournament, id)),
      ...completed.map(({ id }) => linkKey(tournament, id)),
    ]);
    const linkedSources = new Set(completed.map(({ id }) => receipts[linkKey(tournament, id)]?.sourceId));
    const linkable = completed.filter(({ id }) => !receipts[linkKey(tournament, id)]).sort(fixtureOrder);
    const recent = Object.values(results).map((result) => {
      const receipt = receipts[receiptKey(tournament, result.id)];
      const linked = linkedSources.has(result.id);
      const state = receipt?.state;
      return { ...result, ...(receipt && { receipt: { state, label: receipt.label,
        ...(state === "posted" && !linked ? { canLink: true } : {}),
      } }) };
    });
    return {
      preview: { tournament, base, account, results, fixtures, linkable },
      data: { tournament, recent, participants, fixtures, linkable },
    };
  }

  async function selectedSource(message, preview) {
    if (!preview || preview.tournament !== message.tournament || preview.account !== await currentAccount())
      throw new ChallongeError("Load fresh matches for this tournament and Autodarts account first.");
    if (!Object.hasOwn(preview.results, message.sourceId)) throw new ChallongeError("Choose an Autodarts result.");
    return preview.results[message.sourceId];
  }

  function selectedFixture(message, available, source) {
    const match = available?.find(({ id }) => id === message.fixtureId);
    const players = message.players;
    if (!match || !Array.isArray(players) || players.length !== 2 || players[0] === players[1] ||
        !players.every((id) => match.players.includes(id))) {
      throw new ChallongeError("Choose the two corresponding players and their exact Challonge fixture.");
    }
    return { matchId: match.id, label: match.label || match.id, winner: players[source.winner], scores: scoresFor(source, players) };
  }

  async function link(message, preview, key) {
    const source = await selectedSource(message, preview);
    const { matchId, label, winner, scores } = selectedFixture(message, preview.linkable, source);
    const id = receiptKey(preview.tournament, source.id);
    const linked = linkKey(preview.tournament, matchId);
    const receipts = await localStore.get([id, linked]);
    const receipt = receipts[id];
    if (receipt?.state === "linked" && receipt.matchId === matchId && receipts[linked]?.sourceId === source.id) return { label };
    if (receipts[linked] || (receipt && (receipt.state !== "posted" || receipt.matchId || receipt.label !== label)))
      throw new ChallongeError("That result or fixture already has a submission. Load recent matches again.");
    const current = await request(`${preview.base}/matches/${encodeURIComponent(matchId)}.json`, key);
    if (String(current?.id) !== matchId || !confirmed(current, scores, winner))
      throw new ChallongeError("The winner or score does not match the completed Challonge fixture. Nothing was changed.");
    await localStore.set({
      [id]: { state: "linked", label, matchId },
      [linked]: { sourceId: source.id, names: source.names, scores, winner },
    });
    return { label };
  }

  async function report(message, preview, key) {
    const source = await selectedSource(message, preview);
    const id = receiptKey(preview.tournament, source.id);
    let { [id]: receipt } = await localStore.get(id);
    if (["posted", "linked"].includes(receipt?.state)) return { label: receipt.label };
    const retry = Boolean(receipt);
    if (retry) {
      if (message.fixtureId || JSON.stringify(source) !== receipt.source)
        throw new ChallongeError("This result has an unresolved submission. Reload recent matches and check the original fixture in Challonge.");
    } else {
      receipt = { state: "pending", source: JSON.stringify(source), ...selectedFixture(message, preview.fixtures, source) };
    }
    const { matchId, label, scores, winner } = receipt;
    const path = `${preview.base}/matches/${encodeURIComponent(matchId)}.json`;
    const current = await request(path, key);
    const target = fixture(current);
    if (target?.id !== matchId || !scores.every(({ participant_id }) => target.players.includes(participant_id)))
      throw new ChallongeError("The fixture’s players changed. Check the Challonge bracket before reporting.");
    if (!unscored(current)) {
      if (!retry || !confirmed(current, scores, winner))
        throw new ChallongeError("That fixture is no longer open and unscored. No score was changed. Check Challonge and reload recent matches.");
    } else {
      if (preview.account !== await currentAccount())
        throw new ChallongeError("Autodarts account changed. Load recent matches again.");
      await localStore.set({ [id]: receipt });
      let updated;
      try {
        updated = await request(path, key, { data: { type: "Match", attributes: { match: scores } } });
      } catch (error) {
        if (!retry && [400, 401, 403, 404, 406, 415, 422].includes(error.status)) await localStore.remove(id);
        throw error;
      }
      if (fixture(updated)?.id !== matchId || !confirmed(updated, scores, winner))
        throw new ChallongeError("Challonge did not confirm the score. Recheck this submission before using another fixture.");
    }
    nextCache = undefined;
    await localStore.set({
      [id]: { state: "posted", label, matchId },
      [linkKey(preview.tournament, matchId)]: { sourceId: source.id, names: source.names, scores, winner },
      [BRACKET_REVISION]: Date.now(),
    });
    return { label };
  }

  async function statistics(url, key) {
    const tournament = tournamentSlug(url);
    const base = `/tournaments/${encodeURIComponent(tournament)}`;
    const [participantRows, matchRows] = await Promise.all([
      list(`${base}/participants.json`, key), list(`${base}/matches.json`, key),
    ]);
    const participants = tournamentParticipants(participantRows);
    const fixtures = [];
    const complete = [];
    for (const resource of matchRows) {
      const match = fixture(resource);
      if (!match) continue;
      const state = resource.attributes.state;
      const row = {
        players: match.players, state,
        score: state === "complete" ? fixtureScore(resource, match) : null,
        winner: String(resource.attributes.winner_id ?? ""),
      };
      fixtures.push(row);
      if (state === "complete") complete.push({ key: linkKey(tournament, match.id), resource, row });
    }
    const links = await localStore.get(complete.map((entry) => entry.key));
    const recorded = complete.filter((entry) => {
      const link = links[entry.key];
      entry.row.hasLink = Boolean(link && confirmed(entry.resource, link.scores, link.winner));
      return entry.row.hasLink;
    });
    for (let i = 0; i < recorded.length; i += 4) {
      await Promise.allSettled(recorded.slice(i, i + 4).map(async (entry) => {
        const link = links[entry.key];
        const { response } = await readAutodarts(`/as/v0/matches/${encodeURIComponent(link.sourceId)}/stats`);
        const performance = playerPerformance(response, link.names);
        if (performance) entry.row.performance = entry.row.players.map((id) => performance[link.scores.findIndex(({ participant_id }) => participant_id === id)]);
      }));
    }
    return tournamentSummary(participants, fixtures);
  }

  return async (message) => {
    if (message.kind === "key-status") return { saved: Boolean(await keyStore.read()) };
    if (message.kind === "next") {
      const key = await keyStore.read();
      if (!key) throw new ChallongeError("Open Oche’s Tournaments page and save the Challonge organizer key.");
      return nextFixture(message.url, key, message.refresh === true);
    }
    if (busy) throw new ChallongeError("Another Challonge request is in progress. Try again when it finishes.");
    busy = true;
    try {
      if (message.kind === "forget-key") {
        await sessionStore.remove(SESSION);
        await keyStore.clear();
        nextCache = undefined;
        await localStore.set({ [BRACKET_REVISION]: Date.now() });
        return { saved: false };
      }
      const storedKey = await keyStore.read();
      if (message.kind === "report" || message.kind === "link") {
        const { [SESSION]: previous } = await sessionStore.get(SESSION);
        if (!storedKey) throw new ChallongeError("Save the Challonge organizer key and load recent matches first.");
        return await (message.kind === "report" ? report : link)(message, previous, storedKey);
      }
      const key = typeof message.key === "string" && message.key.trim() || storedKey;
      if (!key) throw new ChallongeError("Enter the tournament organizer’s Challonge API key.");
      let data, preview;
      switch (message.kind) {
        case "save-key":
          await request("/tournaments.json?page=1&per_page=1", key);
          data = { saved: true };
          break;
        case "load": ({ data, preview } = await load(message, key)); break;
        case "history": data = await league.history(key); break;
        case "lineup": data = await league.lineup(message.url, key); break;
        case "setup": data = await league.setup(message, key); break;
        case "start":
          data = await league.start(message, key);
          nextCache = undefined;
          await localStore.set({ [BRACKET_REVISION]: Date.now() });
          break;
        case "statistics": data = await statistics(message.url, key); break;
        default: throw new ChallongeError("Unsupported Challonge request.");
      }
      if (key !== storedKey) {
        await sessionStore.remove(SESSION);
        await keyStore.save(key);
        nextCache = undefined;
        await localStore.set({ [BRACKET_REVISION]: Date.now() });
      }
      if (preview) await sessionStore.set({ [SESSION]: preview });
      return data;
    } finally {
      busy = false;
    }
  };
}
