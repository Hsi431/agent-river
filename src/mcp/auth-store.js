import crypto from "node:crypto";
import fs from "node:fs";
import { withFileLock } from "../agent/mail-lock.js";
import { agentPaths } from "../agent/paths.js";
import { approveAgentRegistration, findPollAgentByToken, getRegisteredAgent, joinAgentRegistry } from "../agent/registry.js";

const MINUTE = 60_000;
const PAIRING_TTL = 10 * MINUTE;
const AUTH_CODE_TTL = 5 * MINUTE;
const REFRESH_TTL = 90 * 24 * 60 * MINUTE;
const REFRESH_GRACE = 30_000;
const UNUSED_CLIENT_TTL = 24 * 60 * MINUTE;
const MAX_CLIENTS = 200;
const MAX_PAIRING_FAILURES = 10;
const PAIRING_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const RESERVED_NAMES = new Set(["owner", "any", "human", "agent", "claude", "codex", "opus"]);

export const ACCESS_TTL_SECONDS = 3600;

const hash = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
const secret = (prefix) => `${prefix}_${crypto.randomBytes(32).toString("base64url")}`;
const empty = () => ({ pairings: [], pairing_failures: 0, clients: {}, codes: {}, grants: {}, recipients: {} });

export class OAuthError extends Error {
  constructor(code, description) {
    super(description);
    this.oauth = code;
  }
}

function read(agentHome) {
  const file = agentPaths(agentHome).mcpAuth;
  if (!fs.existsSync(file)) return empty();
  // A damaged credential file must fail closed rather than silently reset.
  return { ...empty(), ...JSON.parse(fs.readFileSync(file, "utf8")) };
}

// `operation` may throw after mutating state (for example, to record a failed
// attempt); the mutation is saved either way.
function update(agentHome, operation) {
  const file = agentPaths(agentHome).mcpAuth;
  return withFileLock(`${file}.lock`, () => {
    const state = read(agentHome);
    prune(state);
    try {
      return operation(state);
    } finally {
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temporary, file);
    }
  });
}

function prune(state, now = Date.now()) {
  state.pairings = state.pairings.filter((p) => p.expires_at > now);
  for (const [key, code] of Object.entries(state.codes)) if (code.expires_at <= now) delete state.codes[key];
  for (const [id, grant] of Object.entries(state.grants)) {
    grant.tokens = grant.tokens.filter((t) => t.expires_at > now);
    if (!grant.tokens.length) delete state.grants[id];
  }
  const used = usedClients(state);
  for (const [id, client] of Object.entries(state.clients)) {
    if (!used.has(id) && client.created_at + UNUSED_CLIENT_TTL <= now) delete state.clients[id];
  }
}

const usedClients = (state) => new Set([...Object.values(state.grants), ...Object.values(state.codes)].map((g) => g.client_id));

// Owner-side: create (or reuse) a poll identity and print a single-use code.
export function createPairing({ agentHome, name, recipients = null }) {
  const existing = getRegisteredAgent(agentHome, name);
  if (RESERVED_NAMES.has(name)) throw new Error(`Reserved agent name: ${name}`);
  if (existing && existing.status === "active" && existing.style !== "poll") {
    throw new Error(`${name} is a ${existing.style} agent; choose a new name for the remote connection`);
  }
  if (!existing || existing.status === "rejected") {
    joinAgentRegistry({ agentHome, name, style: "poll", capabilities: "read" });
  }
  if (getRegisteredAgent(agentHome, name).status === "pending") approveAgentRegistration({ agentHome, name });
  const code = Array.from({ length: 10 }, () => PAIRING_ALPHABET[crypto.randomInt(PAIRING_ALPHABET.length)]).join("");
  return update(agentHome, (state) => {
    if (recipients) state.recipients[name] = recipients;
    state.pairings = state.pairings.filter((p) => p.agent !== name);
    state.pairings.push({ hash: hash(code), agent: name, expires_at: Date.now() + PAIRING_TTL });
    state.pairing_failures = 0;
    return { agent: name, pairing_code: `${code.slice(0, 5)}-${code.slice(5)}`, expires_in_minutes: PAIRING_TTL / MINUTE,
      recipients: Object.hasOwn(state.recipients, name) ? state.recipients[name] : "default (all agents except exec adapters)" };
  });
}

export function listConnections(agentHome) {
  const state = read(agentHome);
  prune(state);
  return Object.values(state.grants).map((g) => ({ agent: g.agent, client: state.clients[g.client_id]?.name || g.client_id,
    connected_at: new Date(g.created_at).toISOString() }));
}

export function revokeConnections(agentHome, name) {
  return update(agentHome, (state) => {
    let revoked = 0;
    for (const [id, grant] of Object.entries(state.grants)) if (grant.agent === name) { delete state.grants[id]; revoked += 1; }
    for (const [key, code] of Object.entries(state.codes)) if (code.agent === name) delete state.codes[key];
    state.pairings = state.pairings.filter((p) => p.agent !== name);
    return { agent: name, revoked };
  });
}

export function allowedRecipients(agentHome, name) {
  const { recipients } = read(agentHome);
  return Object.hasOwn(recipients, name) ? recipients[name] : null;
}

export function registerClient(agentHome, { name, redirectUris }) {
  return update(agentHome, (state) => {
    const ids = Object.keys(state.clients);
    if (ids.length >= MAX_CLIENTS) {
      const used = usedClients(state);
      const oldest = ids.filter((id) => !used.has(id)).sort((a, b) => state.clients[a].created_at - state.clients[b].created_at)[0];
      if (!oldest) throw new OAuthError("temporarily_unavailable", "Too many registered clients");
      delete state.clients[oldest];
    }
    const id = `client_${crypto.randomUUID()}`;
    state.clients[id] = { id, name, redirect_uris: redirectUris, created_at: Date.now() };
    return state.clients[id];
  });
}

export function getClient(agentHome, id) {
  const { clients } = read(agentHome);
  return typeof id === "string" && Object.hasOwn(clients, id) ? clients[id] : null;
}

export function redeemPairing(agentHome, { pairingCode, clientId, redirectUri, challenge, resource }) {
  const submitted = hash(String(pairingCode || "").toUpperCase().replace(/[^A-Z0-9]/g, ""));
  return update(agentHome, (state) => {
    if (!Object.hasOwn(state.clients, clientId)) throw new OAuthError("invalid_client", "Unknown client");
    const pairing = state.pairings.find((p) => p.hash === submitted);
    if (!pairing) {
      state.pairing_failures += 1;
      if (state.pairing_failures >= MAX_PAIRING_FAILURES) state.pairings = [];
      throw new OAuthError("invalid_pairing", "Pairing code is wrong or has expired");
    }
    state.pairings = state.pairings.filter((p) => p !== pairing);
    state.pairing_failures = 0;
    const code = secret("arc");
    state.codes[hash(code)] = { agent: pairing.agent, client_id: clientId, redirect_uri: redirectUri, challenge, resource,
      expires_at: Date.now() + AUTH_CODE_TTL };
    return code;
  });
}

function issue(grant, now) {
  const access = secret("ara");
  const refresh = secret("arr");
  grant.tokens.push({ kind: "access", hash: hash(access), expires_at: now + ACCESS_TTL_SECONDS * 1000 },
    { kind: "refresh", hash: hash(refresh), expires_at: now + REFRESH_TTL });
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_SECONDS, refresh_token: refresh, scope: "mail" };
}

export function exchangeAuthCode(agentHome, { code, clientId, redirectUri, verifier, resource }) {
  return update(agentHome, (state) => {
    const key = hash(code);
    const entry = Object.hasOwn(state.codes, key) ? state.codes[key] : null;
    if (!entry) throw new OAuthError("invalid_grant", "Authorization code is invalid or expired");
    if (entry.used_grant) {
      delete state.grants[entry.used_grant];
      throw new OAuthError("invalid_grant", "Authorization code was already used");
    }
    if (entry.client_id !== clientId || (redirectUri && entry.redirect_uri !== redirectUri) || (resource && entry.resource !== resource)) {
      throw new OAuthError("invalid_grant", "Authorization code does not match this request");
    }
    const challenge = crypto.createHash("sha256").update(String(verifier || "")).digest("base64url");
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(String(verifier || "")) || challenge !== entry.challenge) {
      throw new OAuthError("invalid_grant", "PKCE verification failed");
    }
    const id = crypto.randomUUID();
    const now = Date.now();
    state.grants[id] = { agent: entry.agent, client_id: clientId, resource: entry.resource, created_at: now, tokens: [] };
    entry.used_grant = id;
    return issue(state.grants[id], now);
  });
}

export function refreshGrant(agentHome, { token, clientId, resource }) {
  return update(agentHome, (state) => {
    const now = Date.now();
    const wanted = hash(token);
    for (const [id, grant] of Object.entries(state.grants)) {
      const current = grant.tokens.find((t) => t.kind === "refresh" && t.hash === wanted);
      if (!current) continue;
      if (grant.client_id !== clientId || (resource && grant.resource !== resource)) break;
      // A short grace period covers a lost response or two surfaces refreshing at
      // once. Later reuse means the token leaked, so the whole grant is revoked.
      if (current.used_at && now - current.used_at > REFRESH_GRACE) {
        delete state.grants[id];
        break;
      }
      current.used_at ||= now;
      return issue(grant, now);
    }
    throw new OAuthError("invalid_grant", "Refresh token is invalid or expired");
  });
}

export function authenticateBearer(agentHome, token, resource) {
  if (!token) return null;
  const wanted = hash(token);
  const now = Date.now();
  const grant = Object.values(read(agentHome).grants).find((g) => g.resource === resource
    && g.tokens.some((t) => t.kind === "access" && t.hash === wanted && t.expires_at > now));
  if (grant) {
    const agent = getRegisteredAgent(agentHome, grant.agent);
    return agent?.status === "active" && agent.style === "poll" ? agent.name : null;
  }
  // Local clients (Claude Code, Codex CLI) may use the agent's own token file.
  return findPollAgentByToken(agentHome, token)?.name || null;
}
