import { onSessionChanged } from "./api.js";
import { participantFor, ROSTER_KEY, TOURNAMENT_KEY } from "../league.mjs";
import { attachLeague } from "./league.js";

const $ = (id) => document.getElementById(`challonge${id ? `-${id}` : ""}`);
const loadForm = $("load");
const loadMatches = $("load-matches");
const saveKey = $("save-key");
const forgetKey = $("forget-key");
const keyStatus = $("key-status");
const keyInput = loadForm.elements.key;
const tournamentInput = loadForm.elements.tournament;
const reportForm = $("report");
const source = $("source");
const left = $("left");
const right = $("right");
const fixture = $("fixture");
const submit = $("submit");
const remember = $("remember");
const status = $("status");
const review = $("review");
const mapping = $("mapping");
const mode = $("mode");
const origin = "https://api.challonge.com/*";
let preview;
let generation = 0;

const saved = globalThis.chrome?.storage?.local ? await chrome.storage.local.get([ROSTER_KEY, TOURNAMENT_KEY]) : {};
const migrated = {};
if (!(ROSTER_KEY in saved) && localStorage.getItem(ROSTER_KEY))
  migrated[ROSTER_KEY] = JSON.parse(localStorage.getItem(ROSTER_KEY));
if (!(TOURNAMENT_KEY in saved) && localStorage.getItem(TOURNAMENT_KEY))
  migrated[TOURNAMENT_KEY] = localStorage.getItem(TOURNAMENT_KEY);
if (globalThis.chrome?.storage?.local && Object.keys(migrated).length) {
  await chrome.storage.local.set(migrated);
  for (const key of Object.keys(migrated)) localStorage.removeItem(key);
}
loadForm.elements.tournament.value = saved[TOURNAMENT_KEY] ?? migrated[TOURNAMENT_KEY] ?? "";

async function request(kind, fields) {
  if (!globalThis.chrome?.runtime?.id) throw new Error("Open The Oche from Chrome’s extension toolbar.");
  let reply;
  try { reply = await chrome.runtime.sendMessage({ type: "challonge", kind, ...fields }); } catch {
    throw new Error("Could not reach The Oche. Reload the extension and retry.");
  }
  if (!reply?.ok) throw new Error(reply?.error || "Reload The Oche and retry.");
  return reply.data;
}

function showSavedKey(saved) {
  keyInput.placeholder = saved ? "Saved · enter to replace" : "";
  forgetKey.hidden = !saved;
  keyStatus.textContent = saved ? "Organizer key saved on this device." : "";
}

request("key-status").then(({ saved }) => showSavedKey(saved), (error) => { keyStatus.textContent = error.message; });

async function withKey(kind, fields = {}) {
  if (!globalThis.chrome?.permissions) throw new Error("Open The Oche from Chrome’s extension toolbar.");
  // Chrome requires the permission request to run directly from a user gesture.
  if (!await chrome.permissions.request({ origins: [origin] })) throw new Error("Allow access to the Challonge API to continue.");
  const data = await request(kind, { ...fields, key: keyInput.value });
  keyInput.value = "";
  showSavedKey(true);
  return data;
}

async function changeKey(save) {
  if (save && !keyInput.value.trim()) {
    keyStatus.textContent = "Enter the organizer key to save it.";
    keyInput.focus();
    return;
  }
  const controls = [keyInput, saveKey, forgetKey, loadMatches];
  for (const control of controls) control.disabled = true;
  keyStatus.textContent = save ? "Checking your Challonge key…" : "Removing your saved key…";
  try {
    if (save) await withKey("save-key");
    else {
      await request("forget-key");
      keyInput.value = "";
      showSavedKey(false);
      keyStatus.textContent = "Saved organizer key removed.";
    }
    reset();
    league.invalidateStatistics();
    status.textContent = "";
  } catch (error) {
    keyStatus.textContent = error.message;
  } finally {
    for (const control of controls) control.disabled = false;
  }
}

saveKey.addEventListener("click", () => changeKey(true));
forgetKey.addEventListener("click", () => changeKey(false));

const league = attachLeague({
  request: withKey,
  tournament: () => loadForm.elements.tournament.value,
  initialRoster: saved[ROSTER_KEY] ?? migrated[ROSTER_KEY] ?? [],
  async setTournament(url) {
    await chrome.storage.local.set({ [TOURNAMENT_KEY]: url });
    loadForm.elements.tournament.value = url;
    league.invalidateStatistics();
    reset();
    status.textContent = "";
  },
  onRosterChanged() {
    if (preview) chooseResult(true);
  },
});

function options(select, placeholder, rows, label) {
  select.replaceChildren(new Option(placeholder, ""), ...rows.map((row) => new Option(label(row), row.id)));
}

function matchLabel(result) {
  return `${result.names[0]} ${result.scores.join("–")} ${result.names[1]} (${result.unit})`;
}

function fixtureLabel(row) {
  return `Round ${row.round ?? "—"} · Match ${row.label || row.id}`;
}

const selectedResult = () => preview?.recent.find(({ id }) => id === source.value);
const linking = () => mode.value === "link";
const candidates = () => linking() ? preview?.linkable : preview?.fixtures;

function updateReview() {
  const result = selectedResult();
  const chosen = candidates()?.find(({ id }) => id === fixture.value);
  const pending = result?.receipt?.state === "pending";
  submit.textContent = pending ? "Recheck submission" : linking() ? "Link for statistics" : "Confirm and post score";
  submit.disabled = !result || (!pending && (mapping.hidden || !chosen));
  if (!result) review.textContent = "";
  else if (pending) review.textContent = `Submission to match ${result.receipt.label} was interrupted. Recheck that same fixture before reporting elsewhere.`;
  else if (mapping.hidden) review.textContent = result.receipt?.state === "linked"
    ? `Linked to match ${result.receipt.label} for statistics.`
    : `Already reported to match ${result.receipt.label}.`;
  else if (chosen) {
    const names = [left, right].map((select) => select.selectedOptions[0].textContent);
    review.textContent = `${fixtureLabel(chosen)}: ${names[0]} ${result.scores.join("–")} ${names[1]} (${result.unit}). Winner: ${names[result.winner]}.${linking() ? " The existing Challonge score will not change." : ""}`;
  } else if (left.value && right.value) {
    review.textContent = fixture.options.length > 1
      ? "Choose the exact round and match in Challonge."
      : linking() ? "No unlinked completed fixture has the same players, winner, and score."
        : "No open, unscored fixture was found for this pair.";
  } else review.textContent = "Match both Autodarts names to their Challonge participants.";
}

function updateFixtures(previousFixture = "") {
  const players = [left.value, right.value];
  const mapped = players.every(Boolean) && players[0] !== players[1];
  remember.disabled = !mapped;
  const result = selectedResult();
  const available = mapped ? (candidates() || []).filter((row) => {
    if (!players.every((id) => row.players.includes(id))) return false;
    if (!linking()) return true;
    return (!result.receipt || result.receipt.label === (row.label || row.id)) &&
      row.winner === players[result.winner] && players.every((id, i) => row.scores[row.players.indexOf(id)] === result.scores[i]);
  }) : [];
  options(fixture, "Choose the exact fixture", available, fixtureLabel);
  fixture.disabled = available.length === 0;
  if (available.length === 1) fixture.value = available[0].id;
  else if (available.some(({ id }) => id === previousFixture)) fixture.value = previousFixture;
  updateReview();
}

function chooseResult(keepFixture = false) {
  const result = selectedResult();
  mapping.hidden = !result || Boolean(result.receipt && !result.receipt.canLink);
  mode.disabled = mapping.hidden || Boolean(result?.receipt?.canLink);
  if (result?.receipt?.canLink) mode.value = "link";
  for (const select of [left, right, fixture]) select.disabled = mapping.hidden;
  if (!mapping.hidden) {
    const previous = keepFixture === true ? fixture.value : "";
    for (const [select, name] of [[left, result.names[0]], [right, result.names[1]]]) {
      $(`${select === left ? "left" : "right"}-name`).textContent = `Challonge participant for ${name}`;
      options(select, "Choose a participant", preview.participants, (row) => row.name);
      select.value = participantFor(name, preview.participants, league.roster());
    }
    updateFixtures(previous);
  } else updateReview();
}

function reset() {
  generation++;
  preview = undefined;
  reportForm.hidden = true;
}

onSessionChanged(() => {
  if (preview || tournamentInput.disabled) {
    reset();
    status.textContent = "Autodarts account changed. Reload recent matches.";
  }
});
source.addEventListener("change", chooseResult);
mode.addEventListener("change", updateFixtures);
left.addEventListener("change", updateFixtures);
right.addEventListener("change", updateFixtures);
fixture.addEventListener("change", updateReview);
remember.addEventListener("click", async () => {
  const result = preview?.recent.find(({ id }) => id === source.value);
  if (!result || remember.disabled) return;
  try {
    await league.remember(result.names, [left, right].map((select) => select.selectedOptions[0].textContent));
    status.textContent = "Saved both player mappings for future tournaments.";
  } catch (error) { status.textContent = error.message; }
});
loadForm.elements.tournament.addEventListener("input", () => league.invalidateStatistics());
loadForm.addEventListener("input", () => {
  if (preview) {
    reset();
    status.textContent = "Load matches again to use these settings.";
  }
});

loadForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  reset();
  const attempt = generation;
  const { tournament, key } = loadForm.elements;
  const url = tournament.value;
  const button = event.submitter;
  button.disabled = tournament.disabled = key.disabled = saveKey.disabled = forgetKey.disabled = true;
  status.textContent = "Loading recent Autodarts results and open Challonge fixtures…";
  try {
    const loaded = await withKey("load", { url });
    if (generation !== attempt) return;
    await chrome.storage.local.set({ [TOURNAMENT_KEY]: url });
    if (generation !== attempt) return;
    preview = loaded;
    options(source, "Choose an Autodarts result", preview.recent, (result) =>
      `${matchLabel(result)} · ${new Date(result.finishedAt).toLocaleString()}${result.receipt ? ` · ${result.receipt.state}` : ""}`);
    reportForm.hidden = !preview.recent.length;
    chooseResult();
    status.textContent = preview.recent.length
      ? `${preview.fixtures.length} open, unscored fixtures. Choose a result to review.`
      : "No eligible one-on-one X01 results in the latest 50 X01 matches.";
  } catch (error) {
    if (generation === attempt) status.textContent = error.message;
  } finally {
    button.disabled = tournament.disabled = key.disabled = saveKey.disabled = forgetKey.disabled = false;
  }
});

reportForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!preview || submit.disabled) return;
  const attempt = generation;
  const result = selectedResult();
  const isLink = linking() && !mapping.hidden;
  const fields = { tournament: preview.tournament, sourceId: result.id };
  if (!mapping.hidden) Object.assign(fields, { fixtureId: fixture.value, players: [left.value, right.value] });
  const inputs = [...reportForm.elements, ...loadForm.elements].filter((element) => !element.disabled);
  for (const element of inputs) element.disabled = true;
  status.textContent = isLink ? "Checking the recorded score before linking…" : "Checking the fixture and reporting the score…";
  try {
    const { label } = await request(isLink ? "link" : "report", fields);
    if (generation !== attempt) return;
    const bucket = isLink ? "linkable" : "fixtures";
    if (fields.fixtureId) preview[bucket] = preview[bucket].filter(({ id }) => id !== fields.fixtureId);
    result.receipt = { state: isLink ? "linked" : "posted", label };
    source.selectedOptions[0].textContent = `${matchLabel(result)} · ${result.receipt.state} to match ${label}`;
    status.textContent = isLink
      ? `Linked Challonge match ${label} for statistics. No score was changed.`
      : `Score confirmed in Challonge match ${label}.`;
    league.invalidateStatistics();
  } catch (error) {
    if (generation !== attempt) return;
    reset();
    status.textContent = `${error.message} Load recent matches before trying again.`;
  } finally {
    for (const element of inputs) element.disabled = false;
    if (preview) chooseResult();
  }
});
