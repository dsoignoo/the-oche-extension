import { cleanRoster, leagueTitle, normalizeName, rememberPairing, ROSTER_KEY } from "../league.mjs";

const $ = (id) => document.getElementById(`league-${id}`);
const SETTINGS = "challongeLeagueSettings";
const today = () => {
  const date = new Date();
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((value) => String(value).padStart(2, "0")).join("-");
};
const option = (value, label) => new Option(label, value);
const lines = (value) => value.split(/\r?\n/);

export function attachLeague({ request, tournament, setTournament, onRosterChanged, initialRoster }) {
  let roster = initialRoster;
  const settings = JSON.parse(localStorage.getItem(SETTINGS) || "{}");
  const selected = new Set(settings.friends);
  const editor = $("editor");
  const setup = $("setup");
  const friends = $("friends");
  const past = $("past");
  const imports = $("imports");
  const status = $("status");
  const summary = $("summary");
  const output = $("output");
  let historical = [];
  let created;
  setup.elements.prefix.value = settings.prefix ?? "";
  setup.elements.date.value = today();
  setup.elements.rounds.value = settings.rounds ?? 3;

  function savePreferences() {
    localStorage.setItem(SETTINGS, JSON.stringify({
      prefix: setup.elements.prefix.value, rounds: Number(setup.elements.rounds.value), friends: [...selected],
    }));
  }

  function describeSetup() {
    const count = selected.size;
    const { prefix, date, rounds } = setup.elements;
    let title;
    try { title = leagueTitle(prefix.value, date.value); } catch { /* incomplete form */ }
    $("preview").textContent = title
      ? `${title} · ${count} selected · ${(count * (count - 1) / 2) * Number(rounds.value)} scheduled fixtures`
      : "Choose a league name, date, and today’s lineup.";
    $("create").disabled = !title || count < 2 || count > 20;
  }

  function checkbox(value, text, checked = false) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = value;
    input.checked = checked;
    label.append(input, text);
    return label;
  }

  function editFriend() {
    const friend = roster.find(({ id }) => id === friends.value);
    editor.elements.name.value = friend?.name ?? "";
    editor.elements.autodarts.value = friend?.autodarts.join("\n") ?? "";
    editor.elements.aliases.value = friend?.challonge.join("\n") ?? "";
    $("remove").disabled = !friend;
  }

  function renderRoster() {
    const editing = friends.value;
    friends.replaceChildren(option("", "Add a new friend"), ...roster.map(({ id, name }) => option(id, name)));
    friends.value = roster.some(({ id }) => id === editing) ? editing : "";
    editFriend();
    $("lineup").replaceChildren(...roster.map(({ id, name }) => checkbox(id, name, selected.has(id))));
    $("empty").hidden = roster.length > 0;
    describeSetup();
  }

  async function setRoster(rows) {
    const validated = cleanRoster(rows);
    await chrome.storage.local.set({ [ROSTER_KEY]: validated });
    roster = validated;
    for (const id of selected) if (!roster.some((friend) => friend.id === id)) selected.delete(id);
    renderRoster();
    savePreferences();
    onRosterChanged();
  }

  let running = false;
  async function run(button, pending, operation) {
    if (running) return;
    running = true;
    button.disabled = true;
    status.textContent = pending;
    try { await operation(); } catch (error) {
      status.textContent = error.message;
    } finally {
      running = false;
      button.disabled = false;
      describeSetup();
    }
  }

  friends.addEventListener("change", editFriend);
  editor.addEventListener("submit", async (event) => {
    event.preventDefault();
    const { name, autodarts, aliases } = editor.elements;
    const id = friends.value || crypto.randomUUID();
    const friend = { id, name: name.value, autodarts: lines(autodarts.value), challonge: lines(aliases.value) };
    try {
      await setRoster(roster.some((row) => row.id === id) ? roster.map((row) => row.id === id ? friend : row) : [...roster, friend]);
      friends.value = id;
      editFriend();
      status.textContent = `Saved ${name.value} for future tournaments.`;
    } catch (error) { status.textContent = error.message; }
  });
  $("remove").addEventListener("click", async () => {
    if (!friends.value) return;
    try {
      await setRoster(roster.filter(({ id }) => id !== friends.value));
      status.textContent = "Removed from the saved roster. Existing brackets are unchanged.";
    } catch (error) { status.textContent = error.message; }
  });
  $("lineup").addEventListener("change", ({ target }) => {
    if (target.type !== "checkbox") return;
    if (target.checked) selected.add(target.value);
    else selected.delete(target.value);
    savePreferences();
    describeSetup();
  });
  setup.addEventListener("input", () => { savePreferences(); describeSetup(); });

  $("history").addEventListener("click", (event) => run(event.currentTarget, "Looking up your Challonge tournaments…", async () => {
    historical = await request("history");
    past.replaceChildren(option("", "Choose a past tournament"), ...historical.map((row) => option(row.id, row.name)));
    $("from-history").hidden = !historical.length;
    const current = historical.find((row) => row.url === tournament());
    if (current) past.value = current.id;
    status.textContent = historical.length ? "Choose a past tournament to reuse its lineup." : "No tournaments were returned for this key.";
  }));

  $("import").addEventListener("click", (event) => run(event.currentTarget, "Reading the selected tournament’s lineup…", async () => {
    const url = historical.find(({ id }) => id === past.value)?.url || tournament();
    if (!url) throw new Error("Choose a past tournament or enter its URL above.");
    const old = await request("lineup", { url });
    if (!setup.elements.prefix.value) {
      setup.elements.prefix.value = old.prefix;
      if (old.rounds) setup.elements.rounds.value = old.rounds;
      savePreferences();
    }
    const known = new Set(roster.flatMap((row) => [row.name, ...row.challonge]).map(normalizeName));
    const names = old.names.filter((name) => !known.has(normalizeName(name)));
    imports.replaceChildren(...names.map((name) => checkbox(name, name, true)));
    $("import-list").hidden = !names.length;
    status.textContent = names.length
      ? "Select new friends. If a name is another spelling for a saved friend, add it as an alias instead."
      : "Everyone in that lineup is already on your roster.";
  }));
  $("add-imports").addEventListener("click", async () => {
    const names = [...imports.querySelectorAll("input:checked")].map(({ value }) => value);
    if (!names.length) return;
    try {
      await setRoster([...roster, ...names.map((name) => ({ id: crypto.randomUUID(), name, autodarts: [], challonge: [] }))]);
      $("import-list").hidden = true;
      status.textContent = `Added ${names.length} ${names.length === 1 ? "friend" : "friends"} to your roster.`;
    } catch (error) { status.textContent = error.message; }
  });

  async function renderCreated(value) {
    created = value;
    const link = $("created-link");
    link.href = value.url;
    link.textContent = value.name;
    $("created").hidden = false;
    $("start").hidden = value.state !== "pending";
    await setTournament(value.url);
    status.textContent = value.state === "pending" ? "Lineup ready on Challonge. Start when everyone is ready."
      : `Challonge status: ${value.state.replaceAll("_", " ")}. Load recent matches to begin reporting scores.`;
  }

  setup.addEventListener("submit", (event) => {
    event.preventDefault();
    const { prefix, date, rounds } = setup.elements;
    const players = roster.filter(({ id }) => selected.has(id)).map(({ name }) => name);
    return run(event.submitter, "Creating the tournament and adding the selected lineup…", async () => {
      const result = await request("setup", { prefix: prefix.value, date: date.value, rounds: Number(rounds.value), players });
      await renderCreated(result);
    });
  });
  $("start").addEventListener("click", (event) => run(event.currentTarget, "Starting the tournament in Challonge…", async () => {
    await renderCreated(await request("start", { name: created.name, url: created.url }));
  }));

  function renderStatistics(data) {
    const advice = data.linked < data.completed
      ? " For manually entered scores, choose the Autodarts result above and use Link an existing score for stats."
      : data.measured < data.linked ? " Some linked matches have no readable Autodarts details yet." : "";
    summary.textContent = `${data.completed} completed · ${data.open} open · ${data.pending} pending. Autodarts performance available for ${data.measured} of ${data.completed} completed fixtures (${data.linked} linked by Oche).${advice}`;
    output.replaceChildren(...data.players.map((row) => {
      const p = row.performance;
      const values = [row.name, row.played, `${row.wins}–${row.losses}–${row.ties}`, row.remaining,
        row.scored ? (row.scoreFor - row.scoreAgainst > 0 ? "+" : "") + (row.scoreFor - row.scoreAgainst) : "—",
        p.legs || "—", p.darts ? (p.points * 3 / p.darts).toFixed(2) : "—",
        p.attempts ? `${(100 * p.hits / p.attempts).toFixed(1)}% (${p.hits}/${p.attempts})` : "—", p.maximums ?? "—"];
      const tr = document.createElement("tr");
      for (const [index, value] of values.entries()) {
        const cell = document.createElement(index ? "td" : "th");
        if (!index) cell.scope = "row";
        cell.textContent = value;
        tr.append(cell);
      }
      return tr;
    }));
    $("stats-wrap").hidden = false;
  }
  $("stats").addEventListener("click", (event) => run(event.currentTarget, "Reading bracket and linked match statistics…", async () => {
    const url = tournament();
    const data = await request("statistics", { url });
    if (tournament() !== url) throw new Error("The selected bracket changed. Reload tournament statistics.");
    renderStatistics(data);
    status.textContent = "Tournament statistics updated. No scores were changed.";
  }));

  renderRoster();
  return {
    roster: () => roster,
    async remember(names, participantNames) {
      await setRoster(rememberPairing(roster, names, participantNames));
      status.textContent = "Saved both name mappings for future tournaments.";
    },
    invalidateStatistics() {
      summary.textContent = "";
      $("stats-wrap").hidden = true;
    },
  };
}
