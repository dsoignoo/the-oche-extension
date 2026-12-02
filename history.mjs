import { normalizeMatchResult } from "./head-to-head.mjs";

const VISIT_FIELDS = [
  "less60",
  "plus60",
  "plus100",
  "plus140",
  "plus170",
  "total180",
];
const DOUBLE_TARGETS = [
  ...Array.from({ length: 20 }, (_, index) => `d${index + 1}`),
  "bull",
];
const PAGE_SIZE = 50;
const DETAIL_CONCURRENCY = 4;
const SYNC_BATCH_SIZE = DETAIL_CONCURRENCY * 4;
const MAX_CACHED_MATCHES = 500;
const finite = (value) => Number.isFinite(value) && value >= 0;
const optional = (value) => (finite(value) ? value : null);
const newestFirst = (a, b) =>
  b.finishedAt.localeCompare(a.finishedAt) || b.gameId.localeCompare(a.gameId);

// Throw segment shapes differ between API revisions. Derive the scored value
// and the double/bull nature from whichever fields are present, and treat a
// dart as unusable rather than guessing its value.
function dartInfo(thrw) {
  const segment = thrw?.segment;
  if (!segment || typeof segment !== "object") return null;
  const name = typeof segment.name === "string" ? segment.name : null;
  const number = Number.isFinite(segment.number) ? segment.number : null;
  const multiplier = Number.isFinite(segment.multiplier)
    ? segment.multiplier
    : null;
  let value = null;
  if (number !== null && multiplier !== null) value = number * multiplier;
  else if (name === "None" || name === "Miss") value = 0;
  else if (name === "Bull") value = 50;
  else if (name === "25") value = 25;
  else if (name !== null) {
    const parsed = /^([SDT])(\d{1,2})$/.exec(name);
    if (parsed) value = Number(parsed[2]) * { S: 1, D: 2, T: 3 }[parsed[1]];
  }
  if (value === null) return null;
  const isBull =
    value === 50 && (name === "Bull" || (number === 25 && multiplier === 2));
  const isDouble =
    isBull ||
    multiplier === 2 ||
    segment.bed === "Double" ||
    (name !== null && name.startsWith("D"));
  const isSingle = multiplier === 1 || name === "25" || (name !== null && /^S\d{1,2}$/.test(name));
  return { value, isDouble, isBull, isSingle, name };
}

// Replays the player's own visits dart by dart. A double chance is an exact
// finish opportunity: any dart starting on an even remainder of 2..40 or on
// 50, regardless of what the player aimed at. Only the legal winning double
// or bull counts as a hit. Double-in legs score nothing before the opening
// double. Simulation stops at a bust or the winning dart; each later visit
// restarts from the recorded turn score, so one inconsistent visit does not
// corrupt the rest. Unsupported or unknown throw data yields null instead of
// invented zeros.
//
// Finishing route data reuses the same replay. transitions pool identical
// (from, to, bust) outcomes of own darts starting on a remainder of 2..60
// after opening (to 0 for a legal checkout, to null with bust for a bust).
// Per-target counters record inside singles (the single of the available
// double, or the 25 inside bull), those leaving an odd remainder, the setup
// darts an odd inside single forces until the remainder is finishable again
// or a bust clears the debt, and full-visit samples (visits, visitCheckouts,
// bustVisits, oddLeaves) for completed own visits starting already open on a
// finishable double or bull. A visit sample needs three recorded darts, a
// legal checkout, or a bust; partial recorded visits still contribute darts
// to transitions but never to the visit counters.
function simulateThrows(turns, settings, won) {
  let checkout = null;
  if (won && turns.length) {
    const finalTurn = turns[turns.length - 1];
    if (
      finalTurn.busted !== true &&
      finalTurn.score === 0 &&
      finite(finalTurn.points) &&
      finalTurn.points > 0
    ) {
      const throws = Array.isArray(finalTurn.throws) ? finalTurn.throws : [];
      const names = throws.map((thrw) => thrw?.segment?.name);
      checkout = {
        score: finalTurn.points,
        targets:
          throws.length > 0 &&
          names.every((name) => typeof name === "string" && name.length > 0)
            ? names.join(" ")
            : null,
      };
    }
  }
  if (
    settings.outMode !== "Double" ||
    !["Straight", "Double"].includes(settings.inMode) ||
    !finite(settings.baseScore) ||
    settings.baseScore <= 1 ||
    turns.length === 0
  ) return { doubleChances: null, checkout, finishing: null };
  const targetAt = (start) =>
    start === 50
      ? "bull"
      : start % 2 === 0 && start >= 2 && start <= 40
        ? `d${start / 2}`
        : null;
  const chances = Object.fromEntries(
    DOUBLE_TARGETS.map((target) => [target, { hits: 0, total: 0 }]),
  );
  const transitions = new Map();
  const targets = Object.fromEntries(
    DOUBLE_TARGETS.map((target) => [
      target,
      {
        insideSingles: 0,
        oddInsideSingles: 0,
        setupDarts: 0,
        visits: 0,
        visitCheckouts: 0,
        bustVisits: 0,
        oddLeaves: 0,
      },
    ]),
  );
  let remaining = settings.baseScore;
  let opened = settings.inMode !== "Double";
  let ended = false;
  let usable = true;
  let routeUsable = true;
  // Target whose inside single left the current odd remainder. Its setup
  // darts keep accruing across own visits until the remainder is even again
  // or a bust clears the debt; a leg that ends first adds no imagined darts.
  let setupTarget = null;
  for (let index = 0; index < turns.length && !ended; index++) {
    const turn = turns[index];
    if (!Array.isArray(turn.throws)) {
      usable = false;
      break;
    }
    const visitOpened = opened;
    const visitStart = remaining;
    const visitKey = visitOpened ? targetAt(remaining) : null;
    let visitCheckout = false;
    let visitBust = false;
    for (const thrw of turn.throws) {
      const dart = dartInfo(thrw);
      if (!dart) {
        usable = false;
        break;
      }
      const start = remaining;
      const wasOpen = opened;
      // Before the opening double only doubles count at all; an exact double
      // still opens and finishes in one dart, so the chance is real.
      const counts = opened || dart.isDouble;
      const key = targetAt(start);
      const hit =
        counts &&
        dart.value === start &&
        (start === 50 ? dart.isBull : dart.isDouble);
      if (key) {
        chances[key].total += 1;
        if (hit) chances[key].hits += 1;
      }
      if (!counts) continue;
      opened = true;
      remaining = start - dart.value;
      const bust = !hit && remaining <= 1;
      if (wasOpen) {
        // Route transitions only cover the post-opening finish window; the
        // opening dart itself and unopened throws are not route samples.
        if (start >= 2 && start <= 60) {
          const to = hit ? 0 : bust ? null : remaining;
          const id = `${start}|${to}|${bust}`;
          const entry = transitions.get(id);
          if (entry) entry.count += 1;
          else transitions.set(id, { from: start, to, bust, count: 1 });
        }
        const target = key;
        const insideSingle =
          target !== null &&
          !dart.isDouble &&
          dart.isSingle &&
          !dart.isBull &&
          dart.value === (target === "bull" ? 25 : start / 2);
        if (setupTarget) targets[setupTarget].setupDarts += 1;
        if (insideSingle) {
          targets[target].insideSingles += 1;
          if (remaining % 2 === 1 && remaining > 1) {
            targets[target].oddInsideSingles += 1;
            setupTarget = target;
          }
        }
        if (bust || (setupTarget && remaining % 2 === 0)) setupTarget = null;
      }
      if (hit) {
        visitCheckout = true;
        ended = true;
        break;
      }
      if (bust) {
        visitBust = true;
        break; // Bust: 0 without a double, 1, or negative.
      }
    }
    if (usable) {
      const expectedEnd = visitBust ? visitStart : remaining;
      if (!finite(turn.score) || turn.score !== expectedEnd ||
          (typeof turn.busted === "boolean" && turn.busted !== visitBust))
        routeUsable = false;
    }
    if (usable && visitKey !== null) {
      const qualified = visitCheckout || visitBust || turn.throws.length >= 3;
      if (qualified) {
        const stats = targets[visitKey];
        stats.visits += 1;
        if (visitCheckout) stats.visitCheckouts += 1;
        else if (visitBust) stats.bustVisits += 1;
        else if (remaining % 2 === 1 && remaining > 1) stats.oddLeaves += 1;
      }
    }
    if (!usable || ended) break;
    if (index < turns.length - 1) {
      if (!finite(turn.score)) {
        usable = false;
        break;
      }
      remaining = turn.score;
      // A bust already cleared the setup debt; if an inconsistent recorded
      // restart score breaks the odd-remainder invariant, drop the debt
      // rather than attribute darts to a target that did not produce them.
      if (setupTarget && (remaining % 2 === 0 || remaining <= 1))
        setupTarget = null;
    }
  }
  const finishing = usable && routeUsable
    ? {
        transitions: [...transitions.values()].sort(
          (a, b) => a.from - b.from || (a.to ?? -1) - (b.to ?? -1),
        ),
        targets,
      }
    : null;
  return { doubleChances: usable ? chances : null, checkout, finishing };
}

// Game winner indices and player ordering differ between API representations.
// Join using stable game/player IDs, never an array index or a display name.
export function normalizeMatch(match, userId) {
  if (
    !Array.isArray(match.players) ||
    !Array.isArray(match.games) ||
    !Array.isArray(match.legStats)
  ) {
    throw new Error(
      "Autodarts match history has an unsupported response shape.",
    );
  }
  const self = match.players.find((player) => player.userId === userId);
  if (!self || match.variant !== "X01")
    return { legs: [], skippedLegs: 0, skippedMatches: 1 };
  const statsByGame = new Map();
  const participants = new Map();
  for (const leg of match.legStats) {
    for (const stats of leg.stats || []) {
      if (stats.playerId === self.id) statsByGame.set(stats.gameId, stats);
      if (!participants.has(stats.gameId))
        participants.set(stats.gameId, new Set());
      participants.get(stats.gameId).add(stats.playerId);
    }
  }
  const legs = [];
  let skippedLegs = 0;
  for (const game of match.games) {
    if (game.variant !== "X01") continue;
    const stats = statsByGame.get(game.id);
    if (!stats) {
      // A player can join only some legs. Do not count legs they never played.
      if ((game.turns || []).some((turn) => turn.playerId === self.id))
        skippedLegs++;
      continue;
    }
    if (
      !game.finishedAt ||
      !Number.isFinite(Date.parse(game.finishedAt)) ||
      !game.winnerPlayerId ||
      game.winnerPlayerId === "00000000-0000-0000-0000-000000000000" ||
      !finite(stats.score) ||
      !finite(stats.dartsThrown) ||
      stats.dartsThrown === 0
    ) {
      skippedLegs++;
      continue;
    }
    const played = participants.get(game.id);
    const other =
      played?.size === 2
        ? match.players.find(
            (player) =>
              player.id !== self.id &&
              played.has(player.id) &&
              player.userId &&
              player.userId !== userId &&
              player.cpuPPR == null,
          )
        : null;
    const settings = game.settings || match.settings || {};
    const turns = Array.isArray(game.turns)
      ? game.turns
          .filter((turn) => turn.playerId === self.id && turn.finishedAt)
          .sort((a, b) => a.turn - b.turn)
      : null;
    let remaining = settings.baseScore;
    let scoringVisits = turns ? 0 : null;
    let lowScoringVisits = turns ? 0 : null;
    let busts = turns ? 0 : null;
    for (const turn of turns || []) {
      if (turn.busted) busts++;
      const points = turn.busted ? 0 : turn.points;
      if (remaining > 170 && turn.throws?.length === 3 && finite(points)) {
        scoringVisits++;
        if (points < 30) lowScoringVisits++;
      }
      remaining = turn.score;
    }
    const validVisits = VISIT_FIELDS.every((key) => finite(stats[key]));
    const won = game.winnerPlayerId === self.id;
    const { doubleChances, checkout, finishing } = turns
      ? simulateThrows(turns, settings, won)
      : { doubleChances: null, checkout: null, finishing: null };
    legs.push({
      gameId: game.id,
      matchId: match.id,
      finishedAt: game.finishedAt,
      startedAt:
        typeof game.createdAt === "string" &&
        Number.isFinite(Date.parse(game.createdAt))
          ? game.createdAt
          : null,
      set: game.set,
      leg: game.leg,
      format: `${settings.baseScore ?? "Unknown score"} · ${settings.inMode ?? "Unknown"} in / ${settings.outMode ?? "Unknown"} out`,
      matchType: match.type,
      won,
      opponent: other ? { id: other.userId, name: other.name } : null,
      darts: stats.dartsThrown,
      points: stats.score,
      first9Points: optional(stats.first9Score),
      first9Darts: finite(stats.first9Score)
        ? Math.min(9, stats.dartsThrown)
        : null,
      scoringPoints: optional(stats.scoreUntil170),
      scoringDarts: optional(stats.dartsUntil170),
      checkoutHits: optional(stats.checkoutsHit),
      checkoutAttempts: optional(stats.checkouts),
      visits: validVisits
        ? VISIT_FIELDS.reduce((sum, key) => sum + stats[key], 0)
        : null,
      tons: validVisits
        ? VISIT_FIELDS.slice(2).reduce((sum, key) => sum + stats[key], 0)
        : null,
      busts,
      scoringVisits,
      lowScoringVisits,
      highVisits: validVisits
        ? Object.fromEntries(VISIT_FIELDS.map((key) => [key, stats[key]]))
        : null,
      doubleOut: settings.outMode === "Double",
      doubleChances,
      checkout,
      finishing,
    });
  }
  return { legs, skippedLegs, skippedMatches: 0 };
}

export function createHistoryReader(fetchJson, historyStore) {
  // Completed summaries persist per account and completion fingerprint.
  // The bounded memory layer also deduplicates concurrent detail downloads.
  const matches = new Map();
  const pending = new Map();
  let scan;
  const ttl = 5 * 60_000;

  function pruneCache() {
    const now = Date.now();
    for (const [key, value] of matches)
      if (value.expires <= now) matches.delete(key);
    // Bound memory even when multiple local accounts/windows are used or a
    // date-range scan touches many matches. Evicting an idle entry only costs
    // a refetch; in-flight results are held by their own promises.
    while (matches.size > MAX_CACHED_MATCHES)
      matches.delete(matches.keys().next().value);
  }

  async function matchLegs(match, userId, token, generation) {
    const key = `${userId}:${match.id}`;
    const cached = matches.get(key);
    if (cached && cached.generation === generation &&
        cached.finishedAt === match.finishedAt && cached.expires > Date.now())
      return cached.value;
    const promise = (async () => {
      const saved = generation === historyStore.generation
        ? await historyStore.get(userId, match.id, match.finishedAt)
        : null;
      if (saved) return saved;
      const detail = await fetchJson(
        `/as/v0/matches/${encodeURIComponent(match.id)}/stats`, token,
      );
      if (detail === null) return { legs: [], skippedLegs: 0, skippedMatches: 1 };
      const value = normalizeMatch(detail, userId);
      await historyStore.put(userId, match.id, match.finishedAt, value, generation);
      return value;
    })();
    matches.set(key, {
      expires: Date.now() + ttl, finishedAt: match.finishedAt, generation, value: promise,
    });
    try {
      return await promise;
    } catch (error) {
      if (matches.get(key)?.value === promise) matches.delete(key);
      throw error;
    }
  }

  async function listPage(token, page, { begin, end, variant, sort = "-finished_at", size = PAGE_SIZE } = {}) {
    const query = new URLSearchParams({ size, page, sort });
    if (variant) query.set("variant", variant);
    if (begin) query.set("begin", begin);
    if (end) query.set("end", end);
    const response = await fetchJson(`/as/v0/matches/filter?${query}`, token);
    if (!Array.isArray(response.items))
      throw new Error("Autodarts match listing has an unsupported response shape.");
    return response;
  }

  function lastPage(response, page) {
    return Number.isInteger(response.total_pages) && response.total_pages >= 0
      ? page + 1 >= response.total_pages
      : response.last === true;
  }

  function markSeen(response, seenMatches) {
    const unseen = [];
    for (const match of response.items) {
      if (seenMatches.has(match.id)) continue;
      seenMatches.add(match.id);
      unseen.push(match);
    }
    if (!unseen.length)
      throw new Error("Autodarts match pagination did not advance.");
    return unseen;
  }

  async function fetchDetails(eligible, load, onResult, offset = 0, end = eligible.length) {
    for (; offset < end; offset += DETAIL_CONCURRENCY) {
      const batch = eligible.slice(offset, Math.min(offset + DETAIL_CONCURRENCY, end));
      const results = await Promise.all(batch.map(load));
      for (let i = 0; i < batch.length; i++) onResult(results[i], batch[i]);
    }
  }

  async function* recentPages(token, index, coverageLimited) {
    if (index) {
      const ordered = [...index.matches.values()].sort((a, b) => b.time - a.time);
      for (let offset = 0; offset < ordered.length || offset === 0; offset += PAGE_SIZE) {
        const eligible = ordered.slice(offset, offset + PAGE_SIZE);
        yield {
          eligible,
          oldest: eligible.at(-1)?.time,
          exhausted: !coverageLimited && offset + PAGE_SIZE >= ordered.length,
        };
      }
      return;
    }
    // Recent form need not wait for the first historical backfill to finish.
    const seen = new Set();
    for (let page = 0; ; page++) {
      const response = await listPage(token, page);
      const exhausted = !response.items.length || lastPage(response, page);
      yield {
        eligible: response.items.length
          ? markSeen(response, seen).filter((match) => match.variant === "X01") : [],
        oldest: Date.parse(response.items.at(-1)?.finishedAt),
        exhausted,
      };
      if (exhausted) return;
    }
  }

  async function collectRecent(target, token, limit) {
    pruneCache();
    await loadIndex(target);
    // On a normal refresh both callers share the new-match listing. Use the
    // local index for the rest of the recent window, regardless of its size.
    while (target.incremental && !target.listed) await step(target, token);
    const index = target.listed ? target.index : target.previousIndex;
    const count = limit * 2;
    const games = new Map();
    let ordered = [];
    let skippedLegs = 0;
    let skippedMatches = 0;
    let historyExhausted = false;
    for await (const { eligible, oldest, exhausted } of recentPages(
      token, index, target.listed ? target.coverageLimited : index?.coverageLimited,
    )) {
      await fetchDetails(eligible, (entry) => target.details.get(entry.id) ??
        matchLegs(entry, target.userId, token, target.generation), (result) => {
        skippedLegs += result.skippedLegs;
        skippedMatches += result.skippedMatches;
        for (const leg of result.legs) games.set(leg.gameId, leg);
      });
      pruneCache();
      historyExhausted = exhausted;
      ordered = [...games.values()].sort(newestFirst);
      // A long match can contain legs older than those in later pages.
      if (exhausted || (ordered.length >= count && oldest <= Date.parse(ordered[count - 1].finishedAt)))
        break;
    }
    return {
      legs: ordered.slice(0, count),
      coverage: { historyExhausted, skippedLegs, skippedMatches },
    };
  }

  function useIndex(target, saved) {
    target.previousIndex = target.recheck ? saved : null;
    target.index = (!target.recheck && saved) ||
      { matches: new Map(), cursor: null, oldest: null, coverageLimited: false };
    target.incremental = !!saved && !target.recheck;
    target.initialCount = target.index.matches.size;
    target.dirty = !target.incremental;
    target.coverageLimited = target.index.coverageLimited;
  }

  async function loadIndex(target) {
    if (!target.index) {
      target.opening ??= historyStore.getIndex(target.userId)
        .then((saved) => useIndex(target, saved))
        .finally(() => { target.opening = undefined; });
      await target.opening;
    }
  }

  async function advanceListing(target, token) {
    const { index, page } = target;
    const end = target.end ??= new Date().toISOString();
    const floor = index.cursor;
    // Begin just before the saved timestamp, even if the API excludes the
    // boundary. Deduplicate by ID, not by time: several matches can tie.
    const begin = floor === null ? undefined : new Date(floor - 1).toISOString();
    const bounds = { variant: "X01", begin, end };
    const response = await listPage(token, page, bounds);
    const reachedStart = floor !== null &&
      response.items.some(({ finishedAt }) => Date.parse(finishedAt) < floor);
    const finalPage = reachedStart || !response.items.length || lastPage(response, page);
    if (finalPage && !reachedStart && target.oldestAvailable === undefined &&
        (target.rangeOldest !== null || response.items.length)) {
      // A descending page can be marked last before it reaches the oldest
      // result in the requested range. A known boundary needs no extra check.
      if (floor !== null && (target.rangeOldest === floor ||
          response.items.some(({ finishedAt }) => Date.parse(finishedAt) === floor))) {
        target.oldestAvailable = floor;
      } else {
        const { items: [oldest] } = await listPage(token, 0, { ...bounds, sort: "finished_at", size: 1 });
        const time = oldest?.variant === "X01" ? Date.parse(oldest.finishedAt) : NaN;
        target.oldestAvailable = Number.isFinite(time) && (floor === null || time >= floor)
          ? time : null;
      }
    }
    if (response.items.length) {
      for (const match of markSeen(response, target.windowSeen ?? target.seenMatches)) {
        const time = Date.parse(match.finishedAt);
        if (match.variant !== "X01" || typeof match.id !== "string" || !match.id ||
            typeof match.finishedAt !== "string" || !Number.isFinite(time) ||
            (floor !== null && time < floor)) continue;
        if (target.windowSeen) {
          if (target.seenMatches.has(match.id)) continue;
          target.seenMatches.add(match.id);
        }
        if (target.rangeOldest === null || time < target.rangeOldest) target.rangeOldest = time;
        if (target.rangeNewest === null || time > target.rangeNewest) target.rangeNewest = time;
        if (index.matches.get(match.id)?.finishedAt === match.finishedAt) continue;
        index.matches.set(match.id, {
          id: match.id, finishedAt: match.finishedAt, time,
          matchup: normalizeMatchResult(match, target.userId),
        });
        const previous = target.details.get(match.id);
        if (previous) {
          target.details.delete(match.id);
          target.skippedLegs -= previous.skippedLegs;
          target.skippedMatches -= previous.skippedMatches;
        }
        target.dirty = true;
      }
    }
    if (!target.incremental && !target.windowSeen)
      target.total = Number.isInteger(response.total) ? response.total : null;
    target.page++;
    target.revision++;
    if (!finalPage) return;

    const limited = !reachedStart && target.oldestAvailable != null &&
      (target.rangeOldest === null || target.rangeOldest > target.oldestAvailable);
    if (limited && target.rangeOldest !== null && target.rangeOldest < Date.parse(end)) {
      // Re-include the boundary time; deduplicate overlaps across date windows.
      target.end = new Date(target.rangeOldest).toISOString();
      target.page = 0;
      target.total = null;
      target.windowSeen = new Set();
      return;
    }
    // A capped recheck must not erase older history already saved on disk.
    if (limited && target.previousIndex)
      for (const [id, entry] of target.previousIndex.matches)
        if (!index.matches.has(id)) index.matches.set(id, entry);
    target.previousIndex = null;
    // Do not advance the checkpoint across a gap in an incremental listing.
    if (!target.incremental || !limited) {
      const cursor = target.rangeNewest ?? floor;
      if (cursor !== index.cursor) target.dirty = true;
      index.cursor = cursor;
    }
    if (!target.incremental) index.coverageLimited = limited;
    target.coverageLimited = index.coverageLimited || limited;
    target.listingDone = true;
    target.seenMatches = target.windowSeen = undefined;
  }

  // Each request advances a listing page or a bounded detail batch. This
  // checkpoints the listing separately so a failed detail doesn't cause a
  // second historical scan when Chrome restarts the worker.
  async function advanceScan(target, token) {
    await loadIndex(target);
    if (!target.listed) {
      if (!target.listingDone) await advanceListing(target, token);
      if (!target.listingDone) return;
      const { index, details } = target;
      if (target.dirty) {
        index.oldest = null;
        for (const { time } of index.matches.values())
          if (index.oldest === null || time < index.oldest) index.oldest = time;
        await historyStore.putIndex(target.userId, index, target.generation);
      }
      if (details.size !== index.matches.size)
        for (const entry of index.matches.values())
          if (!details.has(entry.id)) target.toRead.push(entry);
      target.listed = true;
      return;
    }
    pruneCache();
    const { toRead, offset, userId, generation } = target;
    await fetchDetails(toRead,
      (entry) => matchLegs(entry, userId, token, generation),
      (result, entry) => {
        target.details.set(entry.id, result);
        target.offset++;
        target.skippedLegs += result.skippedLegs;
        target.skippedMatches += result.skippedMatches;
      },
      offset, Math.min(offset + SYNC_BATCH_SIZE, toRead.length),
    );
    if (target.offset === toRead.length) toRead.length = 0;
    pruneCache();
  }

  const complete = (target) => target.listed && target.details.size === target.index.matches.size;

  function newScan(userId, generation, recheck = false, previous) {
    const reuse = recheck ? undefined : previous;
    const target = {
      id: crypto.randomUUID(), userId, generation, recheck,
      page: 0, revision: 0, seenMatches: new Set(), rangeOldest: null, rangeNewest: null,
      listed: false, total: null, toRead: [], offset: 0,
      details: reuse?.details ?? new Map(),
      skippedLegs: reuse?.skippedLegs ?? 0,
      skippedMatches: reuse?.skippedMatches ?? 0,
    };
    if (previous?.listed) useIndex(target, previous.index);
    return target;
  }

  function currentScan(userId) {
    const generation = historyStore.generation;
    if (!scan || scan.userId !== userId || scan.generation !== generation)
      scan = newScan(userId, generation);
    return scan;
  }

  function refresh(userId) {
    const target = currentScan(userId);
    if (complete(target)) scan = newScan(userId, target.generation, false, target);
  }

  function step(target, token) {
    target.pending ??= advanceScan(target, token).finally(() => {
      target.pending = undefined;
    });
    return target.pending;
  }

  async function sync(userId, token, recheck) {
    let target = currentScan(userId);
    if (recheck) {
      // Never run two listing writes concurrently for the same account.
      if (target.pending) await target.pending;
      if (target === scan) scan = newScan(userId, target.generation, true, target);
      target = currentScan(userId);
    }
    if (!complete(target)) await step(target, token);
    return target;
  }

  function recent(userId, token, limit) {
    const target = currentScan(userId);
    const key = `${target.id}:${limit}`;
    if (!pending.has(key)) {
      pending.set(key, collectRecent(target, token, limit).finally(() => pending.delete(key)));
    }
    return pending.get(key);
  }

  return { recent, sync, refresh };
}
