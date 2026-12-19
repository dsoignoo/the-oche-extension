export class ChallongeError extends Error {}

export const ROSTER_KEY = "challongeFriends";
export const TOURNAMENT_KEY = "challongeTournament";
export const BRACKET_REVISION = "challongeBracketRevision";

export const normalizeName = (name) => name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const cleanName = (name) => typeof name === "string" ? name.trim().replace(/\s+/g, " ") : "";
const unique = (names) => [...new Map(names.map((name) => [normalizeName(name), name])).values()];
const bracketURL = (slug) => `https://challonge.com/${slug}`;

export function tournamentSlug(value) {
  let url;
  try { url = new URL(value); } catch { /* handled below */ }
  if (url?.origin !== "https://challonge.com" || url.username || url.password ||
      !/^\/[a-z0-9_-]+\/?$/i.test(url.pathname)) {
    throw new ChallongeError("Enter the main tournament URL, such as https://challonge.com/your-tournament.");
  }
  return url.pathname.split("/")[1].toLowerCase();
}

export function cleanRoster(rows) {
  const autodarts = new Set(), challonge = new Set();
  return rows.map((row) => {
    const name = cleanName(row.name);
    if (!name) throw new ChallongeError("Enter a Challonge name for every friend.");
    const aliases = (values) => unique(values.map(cleanName).filter(Boolean));
    const entry = { id: row.id, name, autodarts: aliases(row.autodarts), challonge: aliases([name, ...row.challonge]).filter((alias) => normalizeName(alias) !== normalizeName(name)) };
    for (const [names, seen] of [[entry.autodarts, autodarts], [[entry.name, ...entry.challonge], challonge]]) {
      for (const alias of names) {
        const key = normalizeName(alias);
        if (seen.has(key)) throw new ChallongeError(`“${alias}” is already saved for another friend.`);
        seen.add(key);
      }
    }
    return entry;
  });
}

export function participantFor(name, participants, roster) {
  const alias = normalizeName(name);
  const friend = roster.find((row) => row.autodarts.some((value) => normalizeName(value) === alias));
  const names = friend ? new Set([friend.name, ...friend.challonge].map(normalizeName)) : new Set([alias]);
  const matches = participants.filter((row) => names.has(normalizeName(row.name)));
  return matches.length === 1 ? matches[0].id : "";
}

export function rememberPairing(roster, names, participantNames) {
  const updated = roster.map((friend) => ({ ...friend, autodarts: [...friend.autodarts] }));
  for (let i = 0; i < names.length; i++) {
    const name = participantNames[i];
    const key = normalizeName(name);
    let friend = updated.find((row) => [row.name, ...row.challonge].some((value) => normalizeName(value) === key));
    if (!friend) {
      friend = { id: crypto.randomUUID(), name, autodarts: [], challonge: [] };
      updated.push(friend);
    }
    friend.autodarts.push(names[i]);
  }
  return cleanRoster(updated);
}

export function leagueTitle(prefix, date) {
  const title = cleanName(prefix);
  if (!title || title.length > 80) throw new ChallongeError("Enter a league name of up to 80 characters.");
  const formatted = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!formatted || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)
    throw new ChallongeError("Choose a valid tournament date.");
  const [, year, month, day] = formatted;
  return `${title} ${Number(day)}.${Number(month)}.${year}.`;
}

export function tournamentParticipants(rows) {
  return Array.from(rows, (row) => ({ id: String(row.id), name: cleanName(row.attributes?.name) })).filter(({ name }) => name);
}

function pastTournament(row) {
  const fields = row?.attributes;
  const raw = fields?.url;
  const name = cleanName(fields?.name);
  if (typeof raw !== "string" || !name) return null;
  let slug;
  try { slug = tournamentSlug(raw.includes(":") ? raw : bracketURL(raw)); } catch { return null; }
  const prefix = name.replace(/\s+\d{1,2}\.\d{1,2}\.\d{4}\.?($|\s.*$)/u, "").trim();
  const rounds = Number(fields.round_robin_options?.iterations);
  return { id: slug, name, url: bracketURL(slug), prefix, rounds: [1, 2, 3].includes(rounds) ? rounds : null };
}

const setupKey = (name) => `challongeSetup:${normalizeName(name)}`;
const payload = (type, attributes) => ({ data: { type, attributes } });

export function createLeague({ request, list, store }) {
  const endpoint = (slug) => `/tournaments/${encodeURIComponent(slug)}`;
  const read = (slug, key) => request(`${endpoint(slug)}.json`, key);
  const lineup = async (slug, key) => tournamentParticipants(await list(`${endpoint(slug)}/participants.json`, key));

  function checkBracket(tournament, setup) {
    const info = pastTournament(tournament);
    if (!info || info.id !== setup.slug || info.name !== setup.name ||
        String(tournament.attributes.tournament_type).replaceAll("_", " ") !== "round robin" ||
        tournament.attributes.group_stage_enabled === true || (info.rounds != null && info.rounds !== setup.rounds)) {
      throw new ChallongeError(`Check ${bracketURL(setup.slug)} in Challonge: its name or format does not match this setup.`);
    }
    return tournament.attributes.state;
  }

  function missingPlayers(participants, setup) {
    const expected = new Map(setup.players.map((name) => [normalizeName(name), name]));
    for (const { name } of participants) {
      if (!expected.delete(normalizeName(name)))
        throw new ChallongeError(`Check ${bracketURL(setup.slug)} in Challonge: it has a different or duplicate participant.`);
    }
    return [...expected.values()];
  }

  const summary = (setup, state) => ({ name: setup.name, url: bracketURL(setup.slug), state });

  return {
    async history(key) {
      const rows = await request("/tournaments.json?page=1&per_page=25", key);
      if (!Array.isArray(rows)) throw new ChallongeError("Challonge did not return tournament history.");
      return rows.map(pastTournament).filter(Boolean);
    },
    async lineup(url, key) {
      const slug = tournamentSlug(url);
      const [tournament, participants] = await Promise.all([read(slug, key), lineup(slug, key)]);
      const history = pastTournament(tournament);
      if (!history) throw new ChallongeError("Challonge did not return the selected tournament.");
      return { ...history, names: unique(participants.map(({ name }) => name)) };
    },
    async setup({ prefix, date, rounds, players }, key) {
      const name = leagueTitle(prefix, date);
      if (![1, 2, 3].includes(rounds)) throw new ChallongeError("Choose one, two, or three games per pairing.");
      if (!Array.isArray(players) || players.length < 2 || players.length > 20 ||
          players.some((player) => !cleanName(player) || cleanName(player).length > 80))
        throw new ChallongeError("Select 2–20 friends with valid Challonge names.");
      players = players.map(cleanName);
      if (unique(players).length !== players.length) throw new ChallongeError("Select distinct friends for the lineup.");
      const id = setupKey(name);
      let { [id]: setup } = await store.get(id);
      const retry = Boolean(setup);
      if (retry) {
        const prior = new Set(setup.players.map(normalizeName));
        if (rounds !== setup.rounds || prior.size !== players.length || !players.every((player) => prior.has(normalizeName(player))))
          throw new ChallongeError(`This date and name already have a setup. Open ${bracketURL(setup.slug)} to change it in Challonge.`);
      } else {
        const slug = `oche-${date.replaceAll("-", "")}-${crypto.randomUUID().slice(0, 8)}`;
        setup = { name, rounds, players, slug };
        await store.set({ [id]: setup });
      }
      let tournament;
      try {
        if (retry) tournament = await read(setup.slug, key);
      } catch (error) {
        if (error.status !== 404) throw error;
      }
      if (!tournament) {
        try {
          tournament = await request("/tournaments.json", key, payload("Tournament", {
            name, url: setup.slug, tournament_type: "round robin", game_name: "Darts",
            round_robin_options: { iterations: rounds },
          }), "POST");
        } catch (error) {
          if (!retry && [400, 401, 403, 406, 415, 422].includes(error.status)) await store.remove(id);
          throw error;
        }
      }
      const state = checkBracket(tournament, setup) ?? "pending";
      let missing = missingPlayers(await lineup(setup.slug, key), setup);
      if (missing.length && state === "pending") {
        await request(`${endpoint(setup.slug)}/participants/bulk_add.json`, key,
          payload("Participants", { participants: missing.map((name) => ({ name })) }), "POST");
        missing = missingPlayers(await lineup(setup.slug, key), setup);
      }
      if (missing.length) throw new ChallongeError(`Not all friends were added to ${bracketURL(setup.slug)}. Check Challonge and retry the same setup.`);
      return summary(setup, state);
    },
    async start({ name, url }, key) {
      const slug = tournamentSlug(url);
      const id = setupKey(name);
      const { [id]: setup } = await store.get(id);
      if (!setup || setup.slug !== slug) throw new ChallongeError("Prepare this tournament in Oche before starting it.");
      const tournament = await read(slug, key);
      const state = checkBracket(tournament, setup);
      if (["underway", "awaiting_review", "complete"].includes(state)) return summary(setup, state);
      if (state !== "pending") throw new ChallongeError("This tournament must be started from its Challonge bracket.");
      if (missingPlayers(await lineup(slug, key), setup).length)
        throw new ChallongeError("Not all friends are on the bracket. Retry Create tournament first.");
      const updated = await request(`${endpoint(slug)}/change_state.json`, key, payload("TournamentState", { state: "start" }));
      const newState = checkBracket(updated, setup);
      if (!["underway", "awaiting_review"].includes(newState)) throw new ChallongeError("Challonge did not confirm the start. Recheck the same tournament.");
      return summary(setup, newState);
    },
  };
}
