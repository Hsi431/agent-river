import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runAgentCli } from "../src/agent/cli.js";
import { claimExchangeMessage, replyExchangeMessage } from "../src/agent/exchange.js";
import { getMailConversation, stopMail, submitGroupMail, submitMail } from "../src/agent/mail.js";
import { agentPaths } from "../src/agent/paths.js";
import { agentTokenPath, approveAgentRegistration, joinAgentRegistry, seedSpawnAgents } from "../src/agent/registry.js";
import { enableExchangeAgent } from "../src/agent/safety.js";
import { buildMcpService } from "../src/agent/service.js";
import { createPairing, listConnections, revokeConnections } from "../src/mcp/auth-store.js";
import { normalizePublicUrl, startMcpServer } from "../src/mcp/server.js";

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "v".repeat(50);
const CHALLENGE = crypto.createHash("sha256").update(VERIFIER).digest("base64url");

async function setup(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "river-mcp-"));
  enableExchangeAgent(home, { agentId: "opus", kind: "review" });
  seedSpawnAgents({ agentHome: home });
  joinAgentRegistry({ agentHome: home, name: "otter", style: "exec", execCommand: "cat" });
  approveAgentRegistration({ agentHome: home, name: "otter" });
  const server = await startMcpServer({ agentHome: home, port: 0, ...options });
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, base: `http://localhost:${server.address().port}`, resource: server.mcpUrl };
}

const post = (url, body, headers = {}) => fetch(url, { method: "POST", redirect: "manual",
  headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const form = (url, values) => fetch(url, { method: "POST", redirect: "manual", body: new URLSearchParams(values) });

async function register(base, redirectUri = CALLBACK) {
  const response = await post(`${base}/oauth/register`, { client_name: "Claude", redirect_uris: [redirectUri] });
  return { status: response.status, ...(await response.json()) };
}

async function connect({ home, base, resource }, name, recipients = null) {
  const { client_id } = await register(base);
  const { pairing_code } = createPairing({ agentHome: home, name, recipients });
  const authorization = { client_id, redirect_uri: CALLBACK, response_type: "code", state: "s1", code_challenge: CHALLENGE, code_challenge_method: "S256", resource };
  const redirect = await form(`${base}/oauth/authorize`, { ...authorization, pairing_code, decision: "allow" });
  const location = new URL(redirect.headers.get("location"));
  const code = location.searchParams.get("code");
  const exchange = { grant_type: "authorization_code", client_id, code, redirect_uri: CALLBACK, code_verifier: VERIFIER, resource };
  const tokens = await (await form(`${base}/oauth/token`, exchange)).json();
  return { tokens, client_id, exchange, location, pairing_code, authorization, call: caller(base, tokens.access_token) };
}

function caller(base, token) {
  return async (name, args = {}) => {
    const response = await post(`${base}/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { authorization: `Bearer ${token}` });
    const { result, error } = await response.json();
    if (error) return { error: error.message };
    return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
  };
}

const answer = (home, id, agent, text) => {
  claimExchangeMessage({ agentHome: home, id, agent });
  return replyExchangeMessage({ agentHome: home, id, agent, text });
};

test("a paired web agent sends a letter to codex and receives the result", async (t) => {
  const context = await setup(t);
  const { call, location } = await connect(context, "webclaude");
  assert.equal(location.searchParams.get("state"), "s1");
  assert.equal(location.searchParams.get("iss"), new URL(context.resource).origin);
  assert.deepEqual((await call("list_agents")).agents.map((a) => a.name).sort(), ["codex", "opus"]);
  const sent = await call("send_letter", { to: "codex", text: "How does the mailbox stop?" });
  assert.match(sent.warning, /not running/);
  assert.equal((await call("check_inbox")).waiting_for[0].to, "codex");
  const waiting = call("check_inbox", { wait_seconds: 5 });
  setTimeout(() => answer(context.home, sent.id, "codex", "It stops with mail-stop."), 200);
  const { letters } = await waiting;
  assert.equal(letters[0].kind, "result");
  const read = await call("read_letter", { id: letters[0].id });
  assert.match(read.text, /mail-stop/);
  assert.equal((await call("check_inbox")).letters.length, 0);
  const conversation = getMailConversation(context.home, sent.conversation_id);
  assert.equal(conversation.status, "completed");
  assert.equal(conversation.summary, "It stops with mail-stop.");
});

test("two web agents exchange a letter and reply once", async (t) => {
  const context = await setup(t);
  const claude = (await connect(context, "webclaude")).call;
  const gpt = (await connect(context, "webgpt")).call;
  await claude("send_letter", { to: "webgpt", text: "ping?" });
  const [letter] = (await gpt("check_inbox")).letters;
  assert.match((await gpt("read_letter", { id: letter.id })).next, /reply_letter/);
  assert.equal((await gpt("check_inbox")).letters[0].opened, true);
  assert.equal((await gpt("read_letter", { id: letter.id })).text, "ping?");
  assert.equal((await gpt("reply_letter", { id: letter.id, text: "pong" })).replied, true);
  assert.match((await gpt("reply_letter", { id: letter.id, text: "again" })).error, /No open letter/);
  assert.equal((await claude("check_inbox")).letters[0].from, "webgpt");
});

test("an agent cannot see, open, answer or extend another agent's mail", async (t) => {
  const context = await setup(t);
  await connect(context, "webclaude");
  const gpt = (await connect(context, "webgpt")).call;
  const secret = submitMail({ agentHome: context.home, from: "owner", to: "webclaude", text: "private topic" });
  assert.equal((await gpt("check_inbox")).letters.length, 0);
  for (const [name, args] of [["read_letter", { id: secret.id }], ["reply_letter", { id: secret.id, text: "x" }],
    ["get_conversation", { conversation_id: secret.thread_id }], ["send_letter", { to: "codex", text: "x", conversation_id: secret.thread_id }]]) {
    const { error } = await gpt(name, args);
    assert.ok(error, name);
    assert.doesNotMatch(error, /private/);
  }
  assert.equal(getMailConversation(context.home, secret.thread_id).letters.length, 1);
});

test("a peer's side conversation stays out of the participant view", async (t) => {
  const context = await setup(t);
  const { call } = await connect(context, "webclaude");
  const sent = await call("send_letter", { to: "opus", text: "Review this." });
  answer(context.home, sent.id, "opus", '```agent-mail\n{"to":"codex","text":"side question"}\n```');
  const view = await call("get_conversation", { conversation_id: sent.conversation_id });
  assert.equal(getMailConversation(context.home, sent.conversation_id).letters.length, 2);
  assert.deepEqual(view.timeline.filter((e) => e.type === "request").map((e) => e.to), ["opus"]);
  assert.deepEqual(view.participants, ["webclaude", "opus"]);
});

test("exec adapters need explicit permission and replies cannot forward mail", async (t) => {
  const context = await setup(t);
  const limited = (await connect(context, "webclaude")).call;
  assert.match((await limited("send_letter", { to: "otter", text: "hi" })).error, /only to: codex, opus/);
  const named = (await connect(context, "webgpt", ["otter"])).call;
  assert.ok((await named("send_letter", { to: "otter", text: "hi" })).sent);
  assert.match((await named("send_letter", { to: "codex", text: "hi" })).error, /only to: otter/);
  const letter = submitMail({ agentHome: context.home, from: "owner", to: "webclaude", text: "question" });
  assert.match((await limited("reply_letter", { id: letter.id, text: '```agent-mail\n{"to":"otter","text":"x"}\n```' })).error, /plain text/);
});

test("group letters, stopped mail, limits and argument checks", async (t) => {
  const context = await setup(t);
  const { call } = await connect(context, "webclaude");
  const [group] = submitGroupMail({ agentHome: context.home, targets: ["webclaude", "codex"], text: "Discuss", rounds: 1 });
  const letter = (await call("check_inbox")).letters[0];
  assert.deepEqual((await call("read_letter", { id: letter.id })).group_discussion.participants, ["webclaude", "codex"]);
  assert.ok((await call("reply_letter", { id: letter.id, text: "My view" })).replied);
  const stopped = submitMail({ agentHome: context.home, from: "owner", to: "webclaude", text: "later" });
  stopMail(context.home, stopped.thread_id);
  assert.equal((await call("check_inbox")).letters.length, 0);
  assert.match((await call("send_letter", { to: "codex" })).error, /Missing text/);
  assert.match((await call("send_letter", { to: "codex", text: "x", from: "owner" })).error, /Unknown argument/);
  assert.match((await call("check_inbox", { wait_seconds: 999 })).error, /Invalid/);
  assert.match((await call("nope")).error, /Unknown tool/);
  for (let i = 0; i < 30; i += 1) assert.ok((await call("send_letter", { to: "codex", text: `n${i}` })).sent);
  assert.match((await call("send_letter", { to: "codex", text: "over" })).error, /Hourly limit/);
  assert.ok(group.id);
});

test("codes are single use, PKCE is enforced and pairing guesses are limited", async (t) => {
  const context = await setup(t);
  const first = await connect(context, "webclaude");
  // Replaying a redeemed code fails and revokes the grant it produced.
  assert.equal((await (await form(`${context.base}/oauth/token`, first.exchange)).json()).error, "invalid_grant");
  assert.equal((await post(`${context.base}/mcp`, {}, { authorization: `Bearer ${first.tokens.access_token}` })).status, 401);
  const reused = await form(`${context.base}/oauth/authorize`, { ...first.authorization, pairing_code: first.pairing_code, decision: "allow" });
  assert.equal(reused.status, 400);

  const { pairing_code } = createPairing({ agentHome: context.home, name: "webclaude" });
  const granted = await form(`${context.base}/oauth/authorize`, { ...first.authorization, pairing_code: pairing_code.toLowerCase(), decision: "allow" });
  const code = new URL(granted.headers.get("location")).searchParams.get("code");
  const wrong = await form(`${context.base}/oauth/token`, { ...first.exchange, code, code_verifier: "w".repeat(50) });
  assert.equal(wrong.status, 400);

  const second = createPairing({ agentHome: context.home, name: "webclaude" });
  for (let i = 0; i < 10; i += 1) await form(`${context.base}/oauth/authorize`, { ...first.authorization, pairing_code: `AAAAA${i}`, decision: "allow" });
  assert.equal((await form(`${context.base}/oauth/authorize`, { ...first.authorization, pairing_code: second.pairing_code, decision: "allow" })).status, 400);
});

test("refresh rotates, late reuse revokes the grant, and revoke disconnects", async (t) => {
  const context = await setup(t);
  const { tokens, client_id } = await connect(context, "webclaude");
  const refresh = (token) => form(`${context.base}/oauth/token`, { grant_type: "refresh_token", client_id, refresh_token: token });
  const next = await (await refresh(tokens.refresh_token)).json();
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  assert.equal((await refresh(tokens.refresh_token)).status, 200);
  const file = agentPaths(context.home).mcpAuth;
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const raw = fs.readFileSync(file, "utf8");
  assert.ok(!raw.includes(next.access_token) && !raw.includes(next.refresh_token));
  const state = JSON.parse(raw);
  for (const grant of Object.values(state.grants)) for (const token of grant.tokens) if (token.used_at) token.used_at -= 60_000;
  fs.writeFileSync(file, JSON.stringify(state));
  assert.equal((await (await refresh(tokens.refresh_token)).json()).error, "invalid_grant");
  assert.equal((await post(`${context.base}/mcp`, {}, { authorization: `Bearer ${next.access_token}` })).status, 401);

  const again = await connect(context, "webclaude");
  assert.equal(listConnections(context.home)[0].agent, "webclaude");
  assert.equal(revokeConnections(context.home, "webclaude").revoked, 1);
  assert.equal((await post(`${context.base}/mcp`, {}, { authorization: `Bearer ${again.tokens.access_token}` })).status, 401);
});

test("redirects outside the allowlist are refused and loopback ports may vary", async (t) => {
  const context = await setup(t);
  for (const uri of ["https://evil.example/cb", "http://claude.ai/cb", "https://claude.ai.evil.example/cb", "https://claude.ai@evil.example/cb", "javascript:alert(1)"]) {
    assert.equal((await register(context.base, uri)).status, 400, uri);
  }
  const { client_id } = await register(context.base, "http://localhost/callback");
  const query = (redirect_uri, extra = {}) => new URLSearchParams({ client_id, redirect_uri, response_type: "code", code_challenge: CHALLENGE, code_challenge_method: "S256", ...extra });
  const page = await fetch(`${context.base}/oauth/authorize?${query("http://localhost:3118/callback", { state: '"><script>x</script>' })}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.doesNotMatch(await page.text(), /<script>/);
  const foreign = await fetch(`${context.base}/oauth/authorize?${query("https://claude.ai/other")}`, { redirect: "manual" });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.headers.get("location"), null);
});

test("transport: discovery, challenges, origin, host and protocol handling", async (t) => {
  const context = await setup(t, { publicUrl: "https://river.example.com" });
  assert.equal(context.resource, "https://river.example.com/mcp");
  const meta = await (await fetch(`${context.base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(meta.resource, context.resource);
  const as = await (await fetch(`${context.base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.issuer, meta.authorization_servers[0]);
  const denied = await post(`${context.base}/mcp`, {});
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get("www-authenticate"), /resource_metadata="https:\/\/river\.example\.com\/\.well-known/);
  createPairing({ agentHome: context.home, name: "local" });
  const authorization = `Bearer ${fs.readFileSync(agentTokenPath(context.home, "local"), "utf8").trim()}`;
  const rpc = (message, headers = {}) => post(`${context.base}/mcp`, message, { authorization, ...headers });
  const init = await (await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json();
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.equal((await (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json()).result.tools.length, 6);
  assert.equal((await fetch(`${context.base}/mcp`, { headers: { authorization } })).status, 405);
  assert.equal((await rpc({ jsonrpc: "2.0", id: 3, method: "ping" }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await rpc("not json")).status, 400);
  assert.equal((await rpc({ text: "x".repeat(200_000) })).status, 413);
  const status = await new Promise((resolve) => http.get(`${context.base}/mcp`, { headers: { host: "evil.example" } }, (r) => { r.resume(); resolve(r.statusCode); }));
  assert.equal(status, 421);
  assert.equal((await fetch(`${context.base}/mail`)).status, 404);
});

test("pairing refuses reserved names and existing non-poll agents", async (t) => {
  const { home } = await setup(t);
  for (const name of ["owner", "any", "claude", "codex"]) assert.throws(() => createPairing({ agentHome: home, name }), /Reserved/);
  assert.throws(() => createPairing({ agentHome: home, name: "otter" }), /exec agent/);
  assert.throws(() => normalizePublicUrl("http://river.example.com"), /https/);
  assert.throws(() => normalizePublicUrl("https://river.example.com/path"), /without a path/);
  assert.match(buildMcpService({ agentHome: home, publicUrl: "https://river.example.com" }).unit, /mcp --state .* --port 4311 --public-url https:\/\/river\.example\.com/);
});

test("CLI reads made as an agent need its token and its participation", async (t) => {
  const { home } = await setup(t);
  for (const name of ["one", "two"]) createPairing({ agentHome: home, name });
  const letter = submitMail({ agentHome: home, from: "owner", to: "one", text: "for one" });
  const tokenFile = (name) => ["--token-file", agentTokenPath(home, name)];
  const run = async (...argv) => {
    const lines = [];
    const log = console.log;
    console.log = (line) => lines.push(line);
    try { await runAgentCli([...argv, "--state", home]); } finally { console.log = log; }
    return JSON.parse(lines.join("\n"));
  };
  for (const argv of [["exchange-thread", "--id", letter.id], ["mail-show", "--id", letter.thread_id], ["mail-stop", "--id", letter.thread_id], ["mail-list"], ["exchange-replies"]]) {
    await assert.rejects(run(...argv, "--agent", "one"), /bad_agent_token/, argv[0]);
    await assert.rejects(run(...argv, "--agent", "one", ...tokenFile("two")), /bad_agent_token/, argv[0]);
  }
  for (const argv of [["exchange-thread", "--id", letter.id], ["mail-show", "--id", letter.thread_id], ["mail-stop", "--id", letter.thread_id]]) {
    await assert.rejects(run(...argv, "--agent", "two", ...tokenFile("two")), /not_participant/, argv[0]);
  }
  assert.equal((await run("mail-list", "--agent", "two", ...tokenFile("two"))).conversations.length, 0);
  assert.equal((await run("exchange-thread", "--id", letter.id, "--agent", "one", ...tokenFile("one"))).message.id, letter.id);
  assert.equal((await run("mail-list")).conversations.length, 1);
});
