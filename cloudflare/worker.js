const ALLOWED_ORIGIN = "https://planilume.netlify.app";
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const MAX_AUTH_BODY = 8192;
const MAX_WORKSPACE_BYTES = 25 * 1024 * 1024;
const MAX_UNCOMPRESSED_WORKSPACE_BYTES = 64 * 1024 * 1024;
const MAX_USER_BYTES = 75 * 1024 * 1024;
const MAX_USER_WORKSPACES = 5;
const encoder = new TextEncoder();
let signingKeyPromise;
let requestCounter = 0;

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers }
});

function corsHeaders(origin) {
  if (origin !== ALLOWED_ORIGIN) return {};
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Workspace-Id, X-Workspace-Name, X-Workspace-Source, X-Workspace-Rows, X-Workspace-Columns",
    "Access-Control-Max-Age": "600",
    "Vary": "Origin"
  };
}

function commonHeaders(origin) {
  return {
    ...corsHeaders(origin),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "cross-origin"
  };
}

function withHeaders(response, extra) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(extra)) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function b64url(bytes) {
  bytes = new Uint8Array(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function fromB64url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function toHex(bytes) { return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join(""); }

async function getSigningKey(env) {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 40) throw new Error("SESSION_SECRET is not configured");
  signingKeyPromise ||= crypto.subtle.importKey("raw", encoder.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  return signingKeyPromise;
}

async function passwordHash(password, salt) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: fromB64url(salt), iterations: 210000, hash: "SHA-256" }, key, 256);
  return toHex(derived);
}

async function hashText(value) { return toHex(await crypto.subtle.digest("SHA-256", encoder.encode(value))); }

async function readJson(request, maxBytes = MAX_AUTH_BODY) {
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > maxBytes) throw new Error("BODY_TOO_LARGE");
  const text = await request.text();
  if (encoder.encode(text).byteLength > maxBytes) throw new Error("BODY_TOO_LARGE");
  try { return JSON.parse(text); } catch { throw new Error("INVALID_JSON"); }
}

function validEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : "";
}

async function rateLimit(env, ipHash, action, max, windowSeconds) {
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare("SELECT COUNT(*) AS total FROM auth_attempts WHERE ip_hash = ? AND action = ? AND created_at > ?")
    .bind(ipHash, action, now - windowSeconds).first();
  if (Number(row?.total || 0) >= max) return false;
  await env.DB.prepare("INSERT INTO auth_attempts (ip_hash, action, created_at) VALUES (?, ?, ?)")
    .bind(ipHash, action, now).run();
  requestCounter += 1;
  if (requestCounter % 40 === 0) {
    await env.DB.prepare("DELETE FROM auth_attempts WHERE created_at < ?").bind(now - 86400).run();
    await env.DB.prepare("DELETE FROM sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND created_at < ?)").bind(now, now - 86400).run();
  }
  return true;
}

async function issueSession(env, user) {
  const now = Math.floor(Date.now() / 1000);
  const sessionId = crypto.randomUUID();
  const expiresAt = now + SESSION_SECONDS;
  await env.DB.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(sessionId, user.id, now, expiresAt).run();
  const header = b64url(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = b64url(encoder.encode(JSON.stringify({ sub: user.id, email: user.email, sid: sessionId, exp: expiresAt })));
  const unsigned = `${header}.${payload}`;
  const signature = await crypto.subtle.sign("HMAC", await getSigningKey(env), encoder.encode(unsigned));
  return { token: `${unsigned}.${b64url(signature)}`, user: { id: user.id, email: user.email }, expiresAt };
}

async function authenticatedUser(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const unsigned = `${parts[0]}.${parts[1]}`;
    const verified = await crypto.subtle.verify("HMAC", await getSigningKey(env), fromB64url(parts[2]), encoder.encode(unsigned));
    if (!verified) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(parts[1])));
    const now = Math.floor(Date.now() / 1000);
    if (!payload.sub || !payload.sid || !Number.isInteger(payload.exp) || payload.exp <= now) return null;
    const session = await env.DB.prepare("SELECT u.id, u.email, s.expires_at, s.revoked_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.user_id = ?")
      .bind(payload.sid, payload.sub).first();
    if (!session || session.revoked_at || Number(session.expires_at) <= now) return null;
    return { id: session.id, email: session.email, sid: payload.sid };
  } catch { return null; }
}

async function register(request, env, ipHash) {
  if (!await rateLimit(env, ipHash, "register", 3, 3600)) return json({ error: "Muitas tentativas. Aguarde uma hora e tente novamente." }, 429);
  let body;
  try { body = await readJson(request); } catch (error) { return json({ error: error.message === "BODY_TOO_LARGE" ? "Dados acima do limite." : "Confira os dados informados." }, 400); }
  const email = validEmail(body.email);
  const password = String(body.password || "");
  if (!email || password.length < 12 || password.length > 128) return json({ error: "Use um e-mail válido e uma senha de 12 a 128 caracteres." }, 400);
  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) return json({ error: "Não foi possível criar a conta. Confira os dados ou entre com sua conta existente." }, 409);
  const saltBytes = crypto.getRandomValues(new Uint8Array(18));
  const salt = b64url(saltBytes);
  const hash = await passwordHash(password, salt);
  const user = { id: crypto.randomUUID(), email };
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("INSERT INTO users (id, email, password_salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(user.id, user.email, salt, hash, now).run();
  return json(await issueSession(env, user), 201);
}

async function login(request, env, ipHash) {
  if (!await rateLimit(env, ipHash, "login", 12, 900)) return json({ error: "Muitas tentativas. Aguarde alguns minutos e tente novamente." }, 429);
  let body;
  try { body = await readJson(request); } catch (error) { return json({ error: error.message === "BODY_TOO_LARGE" ? "Dados acima do limite." : "Confira os dados informados." }, 400); }
  const email = validEmail(body.email);
  const password = String(body.password || "");
  if (!email || !password || password.length > 128) return json({ error: "E-mail ou senha incorretos." }, 401);
  const user = await env.DB.prepare("SELECT id, email, password_salt, password_hash FROM users WHERE email = ?").bind(email).first();
  const salt = user?.password_salt || "cGxhbmlsdW1lLWR1bW15LXNhbHQ";
  const calculated = await passwordHash(password, salt);
  if (!user || calculated !== user.password_hash) return json({ error: "E-mail ou senha incorretos." }, 401);
  return json(await issueSession(env, user));
}

async function changePassword(request, env, user) {
  let body;
  try { body = await readJson(request); } catch { return json({ error: "Confira os dados informados." }, 400); }
  const currentPassword = String(body.currentPassword || "");
  const nextPassword = String(body.newPassword || "");
  if (!currentPassword || nextPassword.length < 12 || nextPassword.length > 128) return json({ error: "A nova senha deve ter de 12 a 128 caracteres." }, 400);
  const row = await env.DB.prepare("SELECT password_salt, password_hash FROM users WHERE id = ?").bind(user.id).first();
  if (!row || await passwordHash(currentPassword, row.password_salt) !== row.password_hash) return json({ error: "A senha atual não confere." }, 401);
  const salt = b64url(crypto.getRandomValues(new Uint8Array(18)));
  const hash = await passwordHash(nextPassword, salt);
  await env.DB.prepare("UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?").bind(salt, hash, user.id).run();
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now, user.id).run();
  return json(await issueSession(env, { id: user.id, email: user.email }));
}

async function deleteAccount(request, env, user) {
  let body;
  try { body = await readJson(request); } catch { return json({ error: "Confira os dados informados." }, 400); }
  const password = String(body.password || "");
  if (body.confirmation !== "EXCLUIR" || !password) return json({ error: "Digite EXCLUIR e informe sua senha atual para confirmar." }, 400);
  const credentials = await env.DB.prepare("SELECT password_salt, password_hash FROM users WHERE id = ?").bind(user.id).first();
  if (!credentials || await passwordHash(password, credentials.password_salt) !== credentials.password_hash) return json({ error: "A senha atual não confere." }, 401);
  const workspaces = await env.DB.prepare("SELECT object_key FROM workspaces WHERE user_id = ?").bind(user.id).all();
  try {
    await Promise.all((workspaces.results || []).map((item) => env.FILES.delete(item.object_key)));
  } catch {
    return json({ error: "Não foi possível remover todos os arquivos da conta. Tente novamente." }, 503);
  }
  await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(user.id).run();
  return json({ ok: true });
}

function safeWorkspace(row) {
  return { id: row.id, name: row.name, source: row.source, rows: Number(row.row_count), columns: Number(row.column_count), sizeBytes: Number(row.size_bytes), createdAt: row.created_at, updatedAt: row.updated_at };
}

async function saveWorkspace(request, env, user) {
  if (!request.body || request.headers.get("Content-Type") !== "application/gzip") return json({ error: "Formato de envio inválido." }, 415);
  const declaredLength = Number(request.headers.get("Content-Length") || 0);
  if (declaredLength > MAX_WORKSPACE_BYTES) return json({ error: "A base compactada ultrapassa o limite de 25 MB." }, 413);
  let name = "";
  try { name = decodeURIComponent(request.headers.get("X-Workspace-Name") || "").trim().slice(0, 100); }
  catch { return json({ error: "O nome da base está em formato inválido." }, 400); }
  const source = (request.headers.get("X-Workspace-Source") || "csv").slice(0, 20);
  const rowCount = Number(request.headers.get("X-Workspace-Rows"));
  const columnCount = Number(request.headers.get("X-Workspace-Columns"));
  const requestedId = request.headers.get("X-Workspace-Id") || "";
  if (!name || !Number.isInteger(rowCount) || rowCount < 0 || rowCount > 50000 || !Number.isInteger(columnCount) || columnCount < 1 || columnCount > 100) {
    return json({ error: "Confira o nome e os limites da base antes de salvar." }, 400);
  }
  const id = requestedId && /^[0-9a-f-]{36}$/i.test(requestedId) ? requestedId : crypto.randomUUID();
  const existing = requestedId ? await env.DB.prepare("SELECT id, object_key, size_bytes, created_at FROM workspaces WHERE id = ? AND user_id = ?").bind(id, user.id).first() : null;
  if (requestedId && !existing) return json({ error: "A base não pertence a esta conta ou foi removida." }, 404);
  const usage = await env.DB.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS total FROM workspaces WHERE user_id = ?").bind(user.id).first();
  if (!existing && Number(usage.count) >= MAX_USER_WORKSPACES) return json({ error: "Esta conta já tem cinco bases na nuvem. Exclua uma antes de salvar outra." }, 409);

  const objectKey = `${user.id}/${id}/${crypto.randomUUID()}.json.gz`;
  let byteCount = 0;
  const limiter = new TransformStream({
    transform(chunk, controller) {
      byteCount += chunk.byteLength;
      if (byteCount > MAX_WORKSPACE_BYTES) throw new Error("WORKSPACE_TOO_LARGE");
      controller.enqueue(chunk);
    }
  });
  const [storageBody, validationBody] = request.body.tee();
  const validateCompressedJson = async () => {
    const reader = validationBody.pipeThrough(new DecompressionStream("gzip")).getReader();
    let uncompressedBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        uncompressedBytes += value.byteLength;
        if (uncompressedBytes > MAX_UNCOMPRESSED_WORKSPACE_BYTES) {
          await reader.cancel();
          throw new Error("WORKSPACE_UNCOMPRESSED_TOO_LARGE");
        }
      }
    } finally { reader.releaseLock(); }
  };
  let putResult;
  let validationResult;
  try {
    [putResult, validationResult] = await Promise.allSettled([
      env.FILES.put(objectKey, storageBody.pipeThrough(limiter), { httpMetadata: { contentType: "application/gzip" }, customMetadata: { owner: user.id } }),
      validateCompressedJson()
    ]);
  } catch (error) {
    if (byteCount) await env.FILES.delete(objectKey).catch(() => {});
    if (error.message === "WORKSPACE_TOO_LARGE") return json({ error: "A base compactada ultrapassa o limite de 25 MB." }, 413);
    throw error;
  }
  if (putResult.status === "rejected" || validationResult.status === "rejected") {
    await env.FILES.delete(objectKey).catch(() => {});
    const error = validationResult.status === "rejected" ? validationResult.reason : putResult.reason;
    if (error?.message === "WORKSPACE_TOO_LARGE") return json({ error: "A base compactada ultrapassa o limite de 25 MB." }, 413);
    if (error?.message === "WORKSPACE_UNCOMPRESSED_TOO_LARGE") return json({ error: "A base descompactada ultrapassa o limite de 64 MB." }, 413);
    return json({ error: "O arquivo compactado está inválido. Gere a cópia novamente e tente salvar." }, 400);
  }
  if (Number(usage.total) - Number(existing?.size_bytes || 0) + byteCount > MAX_USER_BYTES) {
    await env.FILES.delete(objectKey);
    return json({ error: "A conta atingiu o limite de armazenamento na nuvem." }, 409);
  }
  const now = Math.floor(Date.now() / 1000);
  try {
    if (existing) {
      await env.DB.prepare("UPDATE workspaces SET name = ?, source = ?, row_count = ?, column_count = ?, object_key = ?, size_bytes = ?, updated_at = ? WHERE id = ? AND user_id = ?")
        .bind(name, source, rowCount, columnCount, objectKey, byteCount, now, id, user.id).run();
    } else {
      await env.DB.prepare("INSERT INTO workspaces (id, user_id, name, source, row_count, column_count, object_key, size_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(id, user.id, name, source, rowCount, columnCount, objectKey, byteCount, now, now).run();
    }
  } catch (error) {
    await env.FILES.delete(objectKey);
    throw error;
  }
  if (existing?.object_key) await env.FILES.delete(existing.object_key).catch((error) => console.error("Unable to remove prior workspace object", error));
  return json({ item: { id, name, source, rows: rowCount, columns: columnCount, sizeBytes: byteCount, createdAt: existing?.created_at || now, updatedAt: now } }, existing ? 200 : 201);
}

async function handle(request, env) {
  const origin = request.headers.get("Origin") || "";
  const headers = commonHeaders(origin);
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (request.method === "OPTIONS") return origin === ALLOWED_ORIGIN ? new Response(null, { status: 204, headers }) : json({ error: "Origem não autorizada." }, 403, headers);
  if (path === "/health" && request.method === "GET") {
    const check = await env.DB.prepare("SELECT 1 AS ok").first();
    return json({ status: check?.ok === 1 ? "ok" : "degraded", storage: "cloudflare-d1-r2" }, 200, headers);
  }
  if (origin !== ALLOWED_ORIGIN) return json({ error: "Origem não autorizada." }, 403, headers);
  if (path === "/api/datasets" && request.method === "GET") {
    const result = await env.DEMO_DB.prepare("SELECT slug, name, category, description, cover, rows_json FROM demo_datasets ORDER BY slug").all();
    const items = (result.results || []).map((row) => ({ slug: row.slug, name: row.name, category: row.category, description: row.description, cover: row.cover, rows: JSON.parse(row.rows_json) }));
    return json({ items }, 200, headers);
  }
  if (path === "/api/auth/register" && request.method === "POST") {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    return withHeaders(await register(request, env, await hashText(`${env.SESSION_SECRET}:${ip}`)), headers);
  }
  if (path === "/api/auth/login" && request.method === "POST") {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    return withHeaders(await login(request, env, await hashText(`${env.SESSION_SECRET}:${ip}`)), headers);
  }
  if (path.startsWith("/api/auth/")) {
    const user = await authenticatedUser(request, env);
    if (!user) return json({ error: "Sua sessão expirou. Entre novamente." }, 401, headers);
    if (path === "/api/auth/me" && request.method === "GET") return json({ user: { id: user.id, email: user.email } }, 200, headers);
    if (path === "/api/auth/password" && request.method === "POST") return withHeaders(await changePassword(request, env, user), headers);
    if (path === "/api/auth/account" && request.method === "DELETE") return withHeaders(await deleteAccount(request, env, user), headers);
    if (path === "/api/auth/logout" && request.method === "POST") {
      const now = Math.floor(Date.now() / 1000);
      await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ?").bind(now, user.sid, user.id).run();
      return json({ ok: true }, 200, headers);
    }
  }
  if (path === "/api/workspaces" && request.method === "GET") {
    const user = await authenticatedUser(request, env);
    if (!user) return json({ error: "Sua sessão expirou. Entre novamente." }, 401, headers);
    const result = await env.DB.prepare("SELECT id, name, source, row_count, column_count, size_bytes, created_at, updated_at FROM workspaces WHERE user_id = ? ORDER BY updated_at DESC")
      .bind(user.id).all();
    return json({ items: (result.results || []).map(safeWorkspace) }, 200, headers);
  }
  if (path === "/api/workspaces" && request.method === "POST") {
    const user = await authenticatedUser(request, env);
    if (!user) return json({ error: "Sua sessão expirou. Entre novamente." }, 401, headers);
    return withHeaders(await saveWorkspace(request, env, user), headers);
  }
  const workspaceMatch = path.match(/^\/api\/workspaces\/([0-9a-f-]{36})$/i);
  if (workspaceMatch && request.method === "GET") {
    const user = await authenticatedUser(request, env);
    if (!user) return json({ error: "Sua sessão expirou. Entre novamente." }, 401, headers);
    const row = await env.DB.prepare("SELECT object_key, name FROM workspaces WHERE id = ? AND user_id = ?").bind(workspaceMatch[1], user.id).first();
    if (!row) return json({ error: "Esta base não está disponível nesta conta." }, 404, headers);
    const object = await env.FILES.get(row.object_key);
    if (!object) return json({ error: "O arquivo da base não foi encontrado no armazenamento." }, 410, headers);
    return new Response(object.body, { status: 200, headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Content-Encoding": "gzip", "Cache-Control": "no-store" } });
  }
  if (workspaceMatch && request.method === "DELETE") {
    const user = await authenticatedUser(request, env);
    if (!user) return json({ error: "Sua sessão expirou. Entre novamente." }, 401, headers);
    const row = await env.DB.prepare("SELECT object_key FROM workspaces WHERE id = ? AND user_id = ?").bind(workspaceMatch[1], user.id).first();
    if (!row) return json({ error: "Esta base não está disponível nesta conta." }, 404, headers);
    await env.DB.prepare("DELETE FROM workspaces WHERE id = ? AND user_id = ?").bind(workspaceMatch[1], user.id).run();
    await env.FILES.delete(row.object_key).catch((error) => console.error("Unable to remove workspace object", error));
    return json({ ok: true }, 200, headers);
  }
  return json({ error: "Rota não encontrada." }, 404, headers);
}

export default {
  async fetch(request, env) {
    try { return await handle(request, env); }
    catch (error) {
      console.error("Planilume API error", error?.stack || error);
      return json({ error: "Não foi possível concluir a operação agora." }, 500, commonHeaders(request.headers.get("Origin") || ""));
    }
  }
};
