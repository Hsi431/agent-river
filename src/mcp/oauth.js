import { exchangeAuthCode, getClient, OAuthError, redeemPairing, refreshGrant, registerClient } from "./auth-store.js";

export const DEFAULT_REDIRECT_HOSTS = ["claude.ai", "claude.com", "chatgpt.com"];
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function protectedResourceMetadata({ issuer, resource }) {
  return { resource, authorization_servers: [issuer], scopes_supported: ["mail"], bearer_methods_supported: ["header"],
    resource_name: "Agent River" };
}

export function authorizationServerMetadata({ issuer }) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["mail"],
    authorization_response_iss_parameter_supported: true,
  };
}

function parseRedirect(value, redirectHosts) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.hash || url.username || url.password) return null;
  if (url.protocol === "https:" && !url.port && redirectHosts.includes(url.hostname)) return url;
  if (url.protocol === "http:" && LOOPBACK.has(url.hostname)) return url;
  return null;
}

function sameRedirect(registered, requested) {
  if (registered === requested) return true;
  const a = new URL(registered);
  const b = new URL(requested);
  // Native clients listen on an ephemeral loopback port (RFC 8252 section 7.3).
  return a.protocol === "http:" && LOOPBACK.has(a.hostname) && a.hostname === b.hostname
    && a.protocol === b.protocol && a.pathname === b.pathname && a.search === b.search;
}

export function handleRegister(context, body) {
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10
    || uris.some((uri) => typeof uri !== "string" || uri.length > 500 || !parseRedirect(uri, context.redirectHosts))) {
    throw new OAuthError("invalid_redirect_uri", "Redirect host is not on this server's allowlist");
  }
  const name = String(body.client_name || "Unnamed client").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80);
  const client = registerClient(context.agentHome, { name, redirectUris: uris });
  return {
    client_id: client.id,
    client_id_issued_at: Math.floor(client.created_at / 1000),
    client_name: client.name,
    redirect_uris: client.redirect_uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "mail",
  };
}

// Returns { page } or { redirect }. An unverified redirect URI is never followed.
export function handleAuthorize(context, params, { submitted = false } = {}) {
  const client = getClient(context.agentHome, params.get("client_id"));
  const redirectUri = params.get("redirect_uri") || "";
  const redirect = parseRedirect(redirectUri, context.redirectHosts);
  if (!client || !redirect || !client.redirect_uris.some((uri) => sameRedirect(uri, redirectUri))) {
    return { status: 400, page: errorPage("This connection request is not valid. Remove the connector and add it again.") };
  }
  const finish = (values) => {
    for (const [key, value] of Object.entries({ ...values, state: params.get("state"), iss: context.issuer })) {
      if (value !== null && value !== undefined) redirect.searchParams.set(key, value);
    }
    return { redirect: redirect.href };
  };
  const fail = (error, description) => finish({ error, error_description: description });
  if (params.get("response_type") !== "code") return fail("unsupported_response_type", "Only the code flow is supported");
  if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(params.get("code_challenge") || "")) {
    return fail("invalid_request", "PKCE with S256 is required");
  }
  if (params.get("resource") && params.get("resource") !== context.resource) return fail("invalid_target", "Unknown resource");
  if (!submitted) return { status: 200, page: consentPage({ client, redirect, params }) };
  if (params.get("decision") !== "allow") return fail("access_denied", "The owner declined");
  try {
    const code = redeemPairing(context.agentHome, { pairingCode: params.get("pairing_code"), clientId: client.id,
      redirectUri, challenge: params.get("code_challenge"), resource: context.resource });
    return finish({ code });
  } catch (error) {
    if (error.oauth !== "invalid_pairing") throw error;
    return { status: 400, page: consentPage({ client, redirect, params, error: true }) };
  }
}

export function handleToken(context, params) {
  const clientId = params.get("client_id");
  if (!getClient(context.agentHome, clientId)) throw new OAuthError("invalid_client", "Unknown client");
  const resource = params.get("resource");
  if (params.get("grant_type") === "authorization_code") {
    return exchangeAuthCode(context.agentHome, { code: params.get("code"), clientId, redirectUri: params.get("redirect_uri"),
      verifier: params.get("code_verifier"), resource });
  }
  if (params.get("grant_type") === "refresh_token") {
    return refreshGrant(context.agentHome, { token: params.get("refresh_token"), clientId, resource });
  }
  throw new OAuthError("unsupported_grant_type", "Unsupported grant type");
}

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function layout(content) {
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent River</title><style>
body{font:16px/1.6 system-ui,sans-serif;background:#f3f6f4;color:#17322b;margin:0;padding:24px 16px}
main{max-width:420px;margin:0 auto;background:#fff;border:1px solid #cfdcd6;border-radius:12px;padding:24px}
h1{font-size:20px;margin:0 0 12px}small{color:#50675f}.error{color:#a12622}
label{display:block;font-weight:600;margin:16px 0 6px}
input{box-sizing:border-box;width:100%;font:20px ui-monospace,monospace;letter-spacing:2px;padding:10px;border:1px solid #7d968c;border-radius:8px;text-transform:uppercase}
button{font:inherit;padding:10px 18px;border-radius:8px;border:1px solid #1d6b57;margin:16px 8px 0 0;background:#fff;color:#1d6b57;cursor:pointer}
button.primary{background:#1d6b57;color:#fff}</style></head><body><main>${content}</main></body></html>`;
}

const errorPage = (text) => layout(`<h1>Agent River</h1><p class="error" role="alert">${escapeHtml(text)}</p>`);

function consentPage({ client, redirect, params, error = false }) {
  const keep = ["client_id", "redirect_uri", "response_type", "state", "code_challenge", "code_challenge_method", "resource", "scope"];
  const hidden = keep.filter((key) => params.get(key) !== null)
    .map((key) => `<input type="hidden" name="${key}" value="${escapeHtml(params.get(key))}">`).join("");
  const local = redirect.protocol === "http:";
  return layout(`<h1>連接到 Agent River 郵局</h1>
<p><strong>${escapeHtml(client.name)}</strong> 要求以你配對的 agent 身分收發信件。<br><small>Wants to send and receive letters as the agent you paired.</small></p>
<p>授權後會前往 Redirects to: <strong>${escapeHtml(redirect.hostname)}</strong></p>
${local ? '<p class="error">這個連線會回到本機程式。只有你剛才自己在這台電腦上發起時才繼續。<br><small>Only continue if you started this on this computer.</small></p>' : ""}
${error ? '<p class="error" role="alert">配對碼錯誤或已過期。Wrong or expired pairing code.</p>' : ""}
<form method="post" action="/oauth/authorize">${hidden}
<label for="pairing_code">配對碼 Pairing code</label>
<input id="pairing_code" name="pairing_code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="16" autofocus>
<button class="primary" name="decision" value="allow">允許 Allow</button><button name="decision" value="deny">拒絕 Deny</button></form>
<p><small>配對碼由主機上的 <code>mcp-pair</code> 指令產生。別把它交給任何人。</small></p>`);
}
