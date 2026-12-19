import { API, STATISTICS, accessFromRequest, usableAccess } from "./auth.mjs";
import { createStatsReader, parseFilters } from "./stats.mjs";
import { createHistoryStore } from "./history-store.mjs";
import { ChallongeError, createChallongeBridge } from "./challonge.mjs";
import { createChallongeKeyStore } from "./challonge-key.mjs";
import { ROSTER_KEY, TOURNAMENT_KEY } from "./league.mjs";
import { inviteNextFixture, lobbySender } from "./lobby.mjs";
import { STATS_PROTOCOL_VERSION, EXTENSION_RELOAD_REQUIRED, RELOAD_EXTENSION_MESSAGE } from "./stats-protocol.mjs";

class AppError extends Error {
  constructor(message, code, httpStatus) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

let state = { access: null, userId: null, revision: 0 };
const initialized = chrome.storage.session.get("session").then(({ session }) => {
  if (session) state = {
    access: usableAccess(session.access?.header),
    userId: session.userId ?? null,
    revision: session.revision ?? 0,
  };
});
let writes = Promise.resolve();
let connecting;
let capture;
const historyStore = createHistoryStore();
let readStats = createStatsReader(upstream, historyStore);

function persist() {
  return chrome.storage.session.set({ session: state });
}

function acceptAccess(candidate) {
  // Serialize observations so initialization/storage writes cannot overwrite a
  // newer account or access token. Never persist to local/sync storage.
  writes = writes.catch(() => {}).then(async () => {
    await initialized;
    if (state.access?.header === candidate.header) return;
    if (state.userId === candidate.userId && state.access?.expiresAt > candidate.expiresAt) return;
    const switched = state.userId && state.userId !== candidate.userId;
    state = {
      access: candidate,
      userId: candidate.userId,
      revision: state.revision + (switched ? 1 : 0),
    };
    if (switched) readStats = createStatsReader(upstream, historyStore);
    await persist();
    capture?.resolve();
    if (switched) {
      // No credentials in messages or dashboard payloads.
      chrome.runtime.sendMessage({ type: "session-changed" }).catch(() => {});
    }
  });
  return writes;
}

chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    const candidate = accessFromRequest(details);
    if (candidate) acceptAccess(candidate).catch(() => {});
  },
  { urls: [`${API}/*`], types: ["xmlhttprequest"] },
  ["requestHeaders", "extraHeaders"],
);

async function captureSession() {
  let timer;
  const observed = new Promise((resolve, reject) => {
    capture = { resolve, reject };
    timer = setTimeout(() => reject(new AppError(
      "Sign in on the Autodarts Statistics page, then return here and retry.",
      "SIGN_IN_REQUIRED",
    )), 20_000);
  });
  // Attach the waiter before opening/reloading so even the first API request
  // is observed. Only the website rotates its own refresh token.
  try {
    const tabs = await chrome.tabs.query({ url: "https://play.autodarts.com/statistics*" });
    if (tabs.length) await chrome.tabs.reload(tabs[0].id);
    else await chrome.tabs.create({ url: STATISTICS, active: true });
  } catch {
    capture.reject(new AppError("Open Autodarts Statistics, sign in, and retry.", "SIGN_IN_REQUIRED"));
  }
  try {
    await observed;
  } finally {
    clearTimeout(timer);
    capture = undefined;
  }
}

async function session() {
  await initialized;
  await writes;
  if (!usableAccess(state.access?.header)) {
    if (!connecting) connecting = captureSession().finally(() => { connecting = undefined; });
    await connecting;
    await writes;
  }
  if (!state.access) throw new AppError("Sign in on Autodarts and retry.", "SIGN_IN_REQUIRED");
  return { ...state.access, revision: state.revision };
}

function ensureAccount(token) {
  if (token.userId !== state.userId || token.revision !== state.revision)
    throw new AppError("Your Autodarts account changed. Reload your statistics.", "SESSION_CHANGED");
}

async function upstream(path, token, method = "GET") {
  ensureAccount(token);
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: token.header, Accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
      redirect: "error",
    });
  } catch {
    throw new AppError("Autodarts could not be reached. Check your connection and retry.", "UPSTREAM_UNAVAILABLE");
  }
  ensureAccount(token);
  if (response.status === 401) {
    // A rejected older request must not erase a freshly observed access token.
    if (state.access?.header === token.header) {
      state.access = null;
      await persist();
    }
    throw new AppError("Your Autodarts session expired. Sign in on Statistics and retry.", "SESSION_EXPIRED");
  }
  if (response.status === 403)
    throw new AppError("Autodarts denied access (HTTP 403).", "ACCESS_DENIED", 403);
  if (response.status === 404 && method === "GET" && /^\/(?:as\/v0\/matches\/[^/]+\/stats|gs\/v0\/lobbies\/[^/]+)$/.test(path))
    return null;
  if (!response.ok)
    throw new AppError(`Autodarts returned HTTP ${response.status}. Try again later.`, "UPSTREAM_ERROR", response.status);
  return method === "GET" ? response.json() : undefined;
}

function pageSender(sender, page) {
  if (sender.id !== chrome.runtime.id || !sender.url) return false;
  const url = new URL(sender.url);
  return url.protocol === "chrome-extension:" &&
    url.host === chrome.runtime.id && url.pathname === `/public/${page}.html`;
}

const challonge = createChallongeBridge({
  sessionStore: chrome.storage.session,
  localStore: chrome.storage.local,
  keyStore: createChallongeKeyStore(),
  async currentAccount() {
    await initialized;
    await writes;
    return state.userId;
  },
  async readAutodarts(path) {
    const token = await session();
    const response = await upstream(path, token);
    await writes;
    ensureAccount(token);
    return { response, account: token.userId };
  },
});

const inviting = new Set();

async function lobbyAction(message, id) {
  if (message.kind === "open") return openPage("tournaments");
  const { [TOURNAMENT_KEY]: url, [ROSTER_KEY]: roster = [] } = await chrome.storage.local.get([TOURNAMENT_KEY, ROSTER_KEY]);
  if (!url) throw new ChallongeError("Choose a Challonge tournament in The Oche first.");
  if (message.kind === "next") return challonge({ kind: "next", url, refresh: message.refresh === true });
  if (message.kind !== "invite" || typeof message.fixtureId !== "string")
    throw new ChallongeError("Choose the next fixture before inviting players.");
  if (message.lobbyId !== id) throw new ChallongeError("The lobby changed. Check the current lobby before inviting anyone.");
  if (inviting.has(id)) throw new ChallongeError("Invites are already being checked for this lobby.");
  inviting.add(id);
  try {
    await initialized;
    await writes;
    const access = usableAccess(state.access?.header);
    if (!access) throw new ChallongeError("Open Autodarts Statistics to reconnect your account, then try again.");
    const token = { ...access, revision: state.revision };
    const { fixture } = await challonge({ kind: "next", url, refresh: true });
    return await inviteNextFixture({
      expected: message.fixtureId, fixture, roster, lobbyId: id, account: token.userId,
      request: (path, method) => upstream(path, token, method),
    });
  } finally { inviting.delete(id); }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === "oche-lobby") {
    const id = lobbySender(sender, chrome.runtime.id);
    if (!id) return;
    lobbyAction(message, id).then(
      (data) => respond({ ok: true, data }),
      (error) => respond({
        ok: false,
        error: error instanceof ChallongeError || error instanceof AppError
          ? error.message : "Could not check the league lobby. Refresh and try again.",
      }),
    );
    return true;
  }
  if (message?.type === "challonge") {
    if (!pageSender(sender, "tournaments")) return;
    challonge(message).then(
      (data) => respond({ ok: true, data }),
      (error) => respond({
        ok: false,
        error: error instanceof ChallongeError || error instanceof AppError
          ? error.message : "Could not sync with Challonge. Reload recent matches and retry.",
      }),
    );
    return true;
  }
  if (message?.type !== "stats" || !pageSender(sender, "index")) return;
  (async () => {
    if (message.protocol !== STATS_PROTOCOL_VERSION)
      throw new AppError(RELOAD_EXTENSION_MESSAGE, EXTENSION_RELOAD_REQUIRED);
    if (!["dashboard", "insights", "analytics", "history-summary", "clear-history"].includes(message.kind))
      throw new AppError("Unsupported statistics request.", "INVALID_REQUEST");
    try { parseFilters(message.filters); } catch {
      throw new AppError("Choose a valid leg window, date range, and interval.", "INVALID_FILTER");
    }
    if (message.kind === "clear-history") {
      await historyStore.clear();
      readStats = createStatsReader(upstream, historyStore);
      return { ok: true, protocol: STATS_PROTOCOL_VERSION, data: { cleared: true } };
    }
    const token = await session();
    const data = message.kind === "history-summary"
      ? await historyStore.summary(token.userId)
      : await readStats(message.kind, message.filters, token);
    await writes;
    ensureAccount(token);
    return { ok: true, protocol: STATS_PROTOCOL_VERSION, data };
  })().then(respond, (error) => respond({
    ok: false,
    protocol: STATS_PROTOCOL_VERSION,
    error: error instanceof AppError ? error.message : "Unable to read your statistics. Open Autodarts Statistics and retry.",
    code: error instanceof AppError ? error.code : "STATS_UNAVAILABLE",
  }));
  return true;
});

async function openPage(page) {
  const url = chrome.runtime.getURL(`public/${page}.html`);
  const [tab] = await chrome.tabs.query({ url: `${url}*` });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else await chrome.tabs.create({ url });
}
chrome.action.onClicked.addListener(() => openPage("index"));
