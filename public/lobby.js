(() => {
  const lobbyPath = /^\/lobby\/([a-z\d_-]{1,80})\/?$/i;
  const onlineId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
  const refreshEvents = ["challongeTournament", "challongeBracketRevision", "challongeFriends"];
  const labels = {
    sent: "invite sent", you: "you", present: "already in lobby", pending: "invite pending",
    ambiguous: "more than one name match; edit the mapping in Oche",
    "not-friend": "not on your Autodarts friends list; check the saved name or share the lobby link",
    "not-accepted": "friend request not accepted", offline: "offline or incognito",
    busy: "already playing or in another lobby",
    reconnect: "Autodarts session changed; reopen Oche to reconnect before retrying",
    "not-confirmed": "invite not confirmed; check the lobby before retrying",
  };
  const nativeInviteHelp = "Use Autodarts’ Add Player to invite an online friend or add someone at this board as a guest.";
  let mounted;
  let conversion;

  function button(text) {
    const control = document.createElement("button");
    control.type = "button";
    control.textContent = text;
    return control;
  }

  async function send(kind, fields = {}) {
    const reply = await chrome.runtime.sendMessage({ type: "oche-lobby", kind, ...fields });
    if (!reply?.ok) throw new Error(reply?.error || "Reload the lobby after updating The Oche.");
    return reply.data;
  }

  function createPanel(route) {
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      :host { display: block; min-width: 0; }
      section { border: 1px solid var(--border, #51617a); border-radius: 12px;
        padding: 9px 12px; font: 13px/1.4 system-ui, sans-serif; color: var(--card-foreground, inherit); }
      .row, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
      .row { justify-content: space-between; }
      h2, p { margin: 0; overflow-wrap: anywhere; }
      h2 { font-size: 11px; color: var(--muted-foreground, #c7d2e4); }
      .pairing { font-weight: 650; }
      #details, #feedback:not(:empty) { color: var(--muted-foreground, #c7d2e4); font-size: 12px; }
      #feedback:not(:empty), details[open] .actions { margin-top: 7px; }
      button, a, summary { color: inherit; font: inherit; cursor: pointer; }
      button { border: 1px solid var(--border, #51617a); border-radius: 7px; padding: 4px 8px; background: transparent; }
      button:focus-visible, a:focus-visible, summary:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
      button:disabled { opacity: .5; cursor: default; }
      #invite { font-weight: 700; }
      [hidden] { display: none !important; }
    `;
    const section = document.createElement("section");
    section.setAttribute("aria-labelledby", "title");
    const title = document.createElement("h2");
    title.id = "title";
    title.textContent = "Next league match";
    const pairing = document.createElement("p");
    pairing.className = "pairing";
    const details = document.createElement("p");
    details.id = "details";
    const feedback = document.createElement("p");
    feedback.id = "feedback";
    feedback.setAttribute("role", "status");
    const actions = document.createElement("div");
    actions.className = "actions";
    const invite = button("Invite next players");
    invite.id = "invite";
    const copy = button("Copy lobby link");
    const refresh = button("Refresh");
    const open = button("Open Tournaments");
    const bracket = document.createElement("a");
    bracket.target = "_blank";
    bracket.rel = "noreferrer";
    bracket.textContent = "Challonge ↗";
    actions.append(invite, open);
    const row = document.createElement("div");
    row.className = "row";
    const description = document.createElement("div");
    description.append(title, pairing, details);
    row.append(description, actions);
    const more = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Lobby tools";
    const tools = document.createElement("div");
    tools.className = "actions";
    tools.append(copy, refresh, bracket);
    more.append(summary, tools);
    section.append(row, feedback, more);
    shadow.append(style, section);
    const id = lobbyPath.exec(route)[1];
    const isOnline = onlineId.test(id);
    const isLocal = id.startsWith("local-") && onlineId.test(id.slice(6));
    if (isLocal) invite.textContent = "Go online and invite next players";
    copy.hidden = !isOnline;
    bracket.hidden = true;
    invite.disabled = true;
    invite.hidden = true;
    let fixture;
    let loading = false;
    let inviting = false;
    let queued = false;
    let lastRead = 0;

    function display(data) {
      fixture = data?.fixture;
      invite.disabled = inviting || !fixture || !(isOnline || isLocal);
      invite.hidden = !fixture || !(isOnline || isLocal);
      pairing.textContent = fixture ? fixture.names.join(" vs ") : "No open league fixture.";
      const detail = fixture ? [fixture.round != null && `Round ${fixture.round}`, fixture.label && `Match ${fixture.label}`] : [];
      if (fixture && isLocal) detail.push("Local lobby");
      details.textContent = detail.filter(Boolean).join(" · ");
      bracket.hidden = !data?.url;
      if (data?.url) bracket.href = data.url;
    }

    async function load(force = false) {
      if (loading || inviting) {
        queued = true;
        return;
      }
      loading = true;
      invite.disabled = refresh.disabled = true;
      try {
        pairing.textContent = "Checking Challonge…";
        details.textContent = "";
        const data = await send("next", { refresh: force });
        if (mounted?.host === host) {
          if (force || fixture?.id !== data?.fixture?.id) feedback.textContent = "";
          display(data);
          lastRead = Date.now();
        }
      } catch (error) {
        if (mounted?.host === host) {
          display(null);
          pairing.textContent = "League unavailable";
          feedback.textContent = error.message;
          lastRead = Date.now();
        }
      } finally {
        loading = false;
        refresh.disabled = false;
        if (queued && mounted?.host === host) {
          queued = false;
          load();
        }
      }
    }

    refresh.addEventListener("click", (event) => { if (event.isTrusted) load(true); });
    open.addEventListener("click", async (event) => {
      if (!event.isTrusted) return;
      try { await send("open"); } catch (error) { feedback.textContent = error.message; }
    });
    copy.addEventListener("click", async (event) => {
      if (!event.isTrusted) return;
      try {
        await navigator.clipboard.writeText(`https://play.autodarts.com/join/${id}`);
        feedback.textContent = "Lobby link copied.";
      } catch { feedback.textContent = "Use Autodarts’ lobby QR button to copy the invite link."; }
    });
    async function deliver() {
      feedback.textContent = "Checking the next fixture and who’s available…";
      const outcomes = await send("invite", { fixtureId: fixture.id, lobbyId: id });
      if (mounted?.host !== host) return;
      feedback.textContent = outcomes.map(({ name, status, httpStatus }) =>
        `${name}: ${status === "rejected" ? `Autodarts rejected the invite (HTTP ${httpStatus}); try its Add Player menu` : labels[status]}`,
      ).join(" · ");
    }

    async function invitePlayers(action) {
      inviting = invite.disabled = refresh.disabled = true;
      try {
        await action();
      } catch (error) {
        if (mounted?.host === host) feedback.textContent = error.message;
      } finally {
        if (mounted?.host === host) {
          inviting = refresh.disabled = false;
          invite.disabled = !fixture || !(isOnline || isLocal);
          if (queued) {
            queued = false;
            load();
          }
        }
      }
    }

    async function convertAndInvite() {
      feedback.textContent = "Checking the next fixture before going online…";
      const data = await send("next", { refresh: true });
      if (mounted?.host !== host) return;
      if (fixture.id !== data?.fixture?.id || bracket.getAttribute("href") !== data.url) {
        display(data);
        throw new Error("The next fixture changed. Check the pairing before inviting anyone.");
      }
      const control = [...document.querySelectorAll("#root button")].find((button) =>
        button.textContent.trim() === "Convert to online lobby" &&
        !button.matches(":disabled, [aria-disabled='true']") && button.getClientRects().length);
      if (!control) throw new Error(nativeInviteHelp);
      feedback.textContent = "Converting to a private online lobby…";
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          conversion = null;
          reject(new Error(`Autodarts did not open an online lobby. ${nativeInviteHelp}`));
        }, 15_000);
        conversion = { from: route, data, finish: () => { clearTimeout(timer); resolve(); } };
        control.click();
      });
    }

    invite.addEventListener("click", (event) => {
      if (!event.isTrusted || inviting || loading || !fixture) return;
      invitePlayers(isLocal ? convertAndInvite : deliver);
    });
    return {
      host, route, load, stale: () => Date.now() - lastRead >= 35_000,
      resume(data) {
        display(data);
        lastRead = Date.now();
        invitePlayers(deliver);
      },
    };
  }

  function mountPosition() {
    if (!mounted || mounted.host.isConnected) return;
    const titles = document.querySelectorAll('#root [data-slot="card-header"] > [data-slot="card-title"]');
    for (const title of titles) {
      if (title.textContent.trim() !== "Players") continue;
      const card = title.closest('[data-slot="card"]');
      const content = card?.querySelector(':scope > [data-slot="card-content"]');
      if (content) {
        content.prepend(mounted.host);
        return;
      }
    }
  }

  // The Autodarts router enters and leaves lobbies without reloading the document.
  // Wait for the actual Players card. Never fall back to a page-level overlay.
  const layout = new MutationObserver(mountPosition);
  function syncRoute(event) {
    const route = location.pathname;
    if (mounted?.route === route) return;
    const id = lobbyPath.exec(route)?.[1];
    const pending = conversion;
    const resume = pending && pending.from === mounted?.route && event?.navigationType === "replace" && id && onlineId.test(id);
    conversion = null;
    pending?.finish();
    layout.disconnect();
    mounted?.host.remove();
    mounted = null;
    if (!id) return;
    mounted = createPanel(route);
    mountPosition();
    const root = document.getElementById("root");
    if (root) layout.observe(root, { childList: true, subtree: true });
    if (resume) mounted.resume(pending.data);
    else mounted.load();
  }

  window.navigation?.addEventListener("currententrychange", syncRoute);
  window.addEventListener("popstate", syncRoute);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && mounted?.stale()) mounted.load();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && mounted && refreshEvents.some((key) => key in changes)) mounted.load();
  });
  syncRoute();
})();
