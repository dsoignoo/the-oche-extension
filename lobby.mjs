import { ChallongeError, normalizeName } from "./league.mjs";

const PLAY = "https://play.autodarts.com";
const ONLINE_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export function lobbySender(sender, extensionId) {
  if (sender?.id !== extensionId || sender.frameId !== 0 || sender.tab?.id == null || !sender.url || !sender.tab.url)
    return null;
  // Chrome retains the original document URL in sender.url across SPA
  // navigation. Use it for the origin, and the tab URL for the current lobby.
  if (new URL(sender.url).origin !== PLAY) return null;
  const tab = new URL(sender.tab.url);
  if (tab.origin !== PLAY) return null;
  return /^\/lobby\/([a-z\d_-]{1,80})\/?$/i.exec(tab.pathname)?.[1] ?? null;
}

const hasId = (player, id) => Boolean(id && [player.userId, player.user?.id].includes(id));

export function planInvites(fixture, roster, lobby, friends, account) {
  if (!account || !lobby?.host?.id || lobby.host.id !== account) throw new ChallongeError("Only this lobby’s host can invite the next players.");
  if (lobby.tournamentId) throw new ChallongeError("Use a custom Autodarts lobby for this Challonge fixture.");
  const present = (lobby.players ?? []).flatMap((player) => [player, ...(player.members ?? [])]);
  const online = Array.isArray(friends) ? friends : [];
  const planned = fixture.names.map((name) => {
    const normalized = normalizeName(name);
    const saved = roster.find((player) => [player.name, ...player.challonge].some((alias) => normalizeName(alias) === normalized));
    const names = new Set((saved?.autodarts.length ? saved.autodarts : [name]).map(normalizeName));
    const matches = online.filter(({ user }) => typeof user?.name === "string" && names.has(normalizeName(user.name)));
    const presentByName = present.filter((player) => typeof (player.name || player.user?.name) === "string" &&
      names.has(normalizeName(player.name || player.user.name)));
    if (typeof lobby.host.name === "string" && names.has(normalizeName(lobby.host.name))) return { name, status: "you" };
    if (presentByName.length > 1 || matches.length > 1) return { name, status: "ambiguous" };
    const friend = matches[0];
    const occupant = presentByName[0] ?? (friend && present.find((player) => hasId(player, friend.user.id)));
    if (occupant) return { name, status: hasId(occupant, account) ? "you" : occupant.isPending ? "pending" : "present" };
    if (!friend?.user.id) return { name, status: "not-friend" };
    if (friend.user.id === account) return { name, status: "you" };
    if (friend.requestStatus !== "Accepted") return { name, status: "not-accepted" };
    if (friend.status !== "Online") return { name, status: "offline" };
    if (friend.activity) return { name, status: "busy" };
    return { name, status: "ready", id: friend.user.id };
  });
  if (planned[0]?.id && planned[0].id === planned[1]?.id)
    return planned.map(({ name }) => ({ name, status: "ambiguous" }));
  return planned;
}

export async function inviteNextFixture({ expected, fixture, roster, lobbyId, account, request }) {
  if (!fixture || fixture.id !== expected) throw new ChallongeError("The next fixture changed. Refresh the panel before inviting anyone.");
  if (!ONLINE_ID.test(lobbyId)) throw new ChallongeError("Convert this local lobby to a private online lobby before inviting friends.");
  const base = `/gs/v0/lobbies/${lobbyId}`;
  // Autodarts redirects the slashless friends URL. Use the canonical route so
  // the authenticated transport can continue to reject all redirects.
  const [lobby, friends] = await Promise.all([request(base), request("/as/v0/friends/")]);
  if (!lobby || lobby.id !== lobbyId) throw new ChallongeError("This online lobby is no longer open.");
  const outcomes = [];
  let expired = false;
  for (const { name, id, status } of planInvites(fixture, roster, lobby, friends, account)) {
    if (!id) {
      outcomes.push({ name, status });
      continue;
    }
    if (expired) {
      outcomes.push({ name, status: "reconnect" });
      continue;
    }
    try {
      await request(`${base}/invitations/${encodeURIComponent(id)}`, "POST");
      outcomes.push({ name, status: "sent" });
    } catch (error) {
      expired = error.code === "SESSION_EXPIRED" || error.code === "SESSION_CHANGED";
      if (expired) outcomes.push({ name, status: "reconnect" });
      else if (error.httpStatus >= 400 && error.httpStatus < 500)
        outcomes.push({ name, status: "rejected", httpStatus: error.httpStatus });
      else outcomes.push({ name, status: "not-confirmed" });
    }
  }
  return outcomes;
}
