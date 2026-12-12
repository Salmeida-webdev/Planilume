import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker.js";

const origin = "https://planilume.netlify.app";
const secret = "local-test-only-secret-that-is-not-a-production-credential";
const migration = await readFile(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8");

function makeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(migration);
  return {
    prepare(sql) {
      let params = [];
      const statement = db.prepare(sql);
      return {
        bind(...values) { params = values; return this; },
        async first() { return statement.get(...params) || null; },
        async all() { return { results: statement.all(...params) }; },
        async run() { const result = statement.run(...params); return { meta: { changes: Number(result.changes) } }; }
      };
    }
  };
}

function makeR2() {
  const objects = new Map();
  return {
    objects,
    async put(key, body, options = {}) {
      const chunks = [];
      for await (const chunk of body) chunks.push(Buffer.from(chunk));
      const value = Buffer.concat(chunks);
      objects.set(key, { value, options });
      return { key, size: value.byteLength };
    },
    async get(key) {
      const object = objects.get(key);
      if (!object) return null;
      return { body: new Blob([object.value]).stream(), size: object.value.byteLength, httpMetadata: object.options.httpMetadata };
    },
    async delete(key) { objects.delete(key); }
  };
}

const db = makeD1();
const files = makeR2();
const demoRows = [{ pedido: "PV-01", valor: "10,00" }, { pedido: "PV-02", valor: "12,50" }];
const demoDb = { prepare() { return { async all() { return { results: [{ slug: "vendas", name: "Vendas", category: "Comércio", description: "Amostra fictícia", cover: "market", rows_json: JSON.stringify(demoRows) }] }; } }; } };
const env = { DB: db, DEMO_DB: demoDb, FILES: files, SESSION_SECRET: secret };

async function call(path, { method = "GET", token = "", body, headers = {}, requestOrigin = origin } = {}) {
  const requestHeaders = new Headers({ Origin: requestOrigin, ...headers });
  if (token) requestHeaders.set("Authorization", `Bearer ${token}`);
  const request = new Request(`https://planilume-cloud-api.aresta-mobilidade.workers.dev${path}`, { method, headers: requestHeaders, body: body ?? null });
  return worker.fetch(request, env);
}

async function compressedJson(value) {
  return new Response(new Blob([JSON.stringify(value)]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
}

const health = await call("/health", { requestOrigin: "" });
assert.equal(health.status, 200, "health endpoint should respond without the app origin");
assert.equal((await health.json()).storage, "cloudflare-d1-r2");
const preflight = await call("/api/workspaces", { method: "OPTIONS", headers: { "Access-Control-Request-Method": "POST" } });
assert.equal(preflight.status, 204, "trusted browser requests should pass CORS preflight");
assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), origin);

const blockedOrigin = await call("/api/auth/register", { method: "POST", requestOrigin: "https://example.invalid", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "blocked@example.com", password: "Planilume-Teste-2026!" }) });
assert.equal(blockedOrigin.status, 403, "untrusted origins should not use write endpoints");

const datasets = await call("/api/datasets");
assert.equal(datasets.status, 200);
assert.equal((await datasets.json()).items.length, 1, "catalog must be served from the demo database binding");

const register = await call("/api/auth/register", { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.10" }, body: JSON.stringify({ email: "owner@example.com", password: "Planilume-Teste-2026!" }) });
assert.equal(register.status, 201, "registration should create a session");
const owner = await register.json();
assert.ok(owner.token);
assert.equal(register.headers.get("Access-Control-Allow-Origin"), origin, "auth responses should include the trusted CORS origin");
const credentialRow = await db.prepare("SELECT password_hash FROM users WHERE email = ?").bind("owner@example.com").first();
assert.notEqual(credentialRow.password_hash, "Planilume-Teste-2026!", "passwords must never be stored as plain text");

const unauthenticated = await call("/api/workspaces");
assert.equal(unauthenticated.status, 401, "workspace data must require authentication");

const snapshot = { version: 1, active: { name: "Vendas de teste", source: "csv", columns: ["pedido", "valor"], originalRows: demoRows, rows: demoRows, history: [] }, ui: { view: "data" } };
const compressed = await compressedJson(snapshot);
const save = await call("/api/workspaces", { method: "POST", token: owner.token, headers: { "Content-Type": "application/gzip", "X-Workspace-Name": encodeURIComponent(snapshot.active.name), "X-Workspace-Source": "csv", "X-Workspace-Rows": "2", "X-Workspace-Columns": "2" }, body: compressed });
assert.equal(save.status, 201, "owner should save a compressed workspace");
const saved = (await save.json()).item;
assert.ok(saved.id);
assert.equal(files.objects.size, 1, "workspace bytes should be stored in the private R2 binding");

const updatedSnapshot = { ...snapshot, active: { ...snapshot.active, name: "Vendas atualizadas" } };
const update = await call("/api/workspaces", { method: "POST", token: owner.token, headers: { "Content-Type": "application/gzip", "X-Workspace-Id": saved.id, "X-Workspace-Name": encodeURIComponent(updatedSnapshot.active.name), "X-Workspace-Source": "csv", "X-Workspace-Rows": "2", "X-Workspace-Columns": "2" }, body: await compressedJson(updatedSnapshot) });
assert.equal(update.status, 200, "saving an existing workspace should replace it");
assert.equal(files.objects.size, 1, "workspace updates should remove the prior R2 object");

const list = await call("/api/workspaces", { token: owner.token });
assert.equal((await list.json()).items.length, 1, "saved metadata should be listed for its owner");

const loadedResponse = await call(`/api/workspaces/${saved.id}`, { token: owner.token });
assert.equal(loadedResponse.status, 200, "owner should retrieve their saved workspace");
const loadedBytes = await loadedResponse.arrayBuffer();
const loaded = await new Response(new Blob([loadedBytes]).stream().pipeThrough(new DecompressionStream("gzip"))).json();
assert.equal(loaded.active.name, updatedSnapshot.active.name, "R2 content should round-trip through gzip");

const secondRegister = await call("/api/auth/register", { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.11" }, body: JSON.stringify({ email: "other@example.com", password: "Planilume-Teste-2026!" }) });
const other = await secondRegister.json();
const denied = await call(`/api/workspaces/${saved.id}`, { token: other.token });
assert.equal(denied.status, 404, "a different account must not read the workspace");
const otherSave = await call("/api/workspaces", { method: "POST", token: other.token, headers: { "Content-Type": "application/gzip", "X-Workspace-Name": encodeURIComponent("Base da segunda conta"), "X-Workspace-Source": "csv", "X-Workspace-Rows": "2", "X-Workspace-Columns": "2" }, body: compressed });
assert.equal(otherSave.status, 201, "a second account should save its own isolated workspace");
const deleteAccount = await call("/api/auth/account", { method: "DELETE", token: other.token, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "Planilume-Teste-2026!", confirmation: "EXCLUIR" }) });
assert.equal(deleteAccount.status, 200, "account owner should delete the account after password confirmation");
assert.equal((await call("/api/auth/me", { token: other.token })).status, 401, "account deletion should revoke its sessions");
assert.equal(files.objects.size, 1, "account deletion should remove only that account's R2 objects");

const wrongPassword = await call("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.10" }, body: JSON.stringify({ email: "owner@example.com", password: "wrong-password" }) });
assert.equal(wrongPassword.status, 401, "invalid passwords must be rejected");

const passwordChange = await call("/api/auth/password", { method: "POST", token: owner.token, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ currentPassword: "Planilume-Teste-2026!", newPassword: "Outra-Senha-Planilume-2026!" }) });
assert.equal(passwordChange.status, 200, "owner should be able to change the password");
const changed = await passwordChange.json();
assert.equal((await call("/api/auth/me", { token: owner.token })).status, 401, "password change should revoke prior sessions");
assert.equal((await call("/api/auth/me", { token: changed.token })).status, 200, "password change should issue a fresh session");

const deletion = await call(`/api/workspaces/${saved.id}`, { method: "DELETE", token: changed.token });
assert.equal(deletion.status, 200, "owner should delete their saved workspace");
assert.equal(files.objects.size, 0, "workspace deletion should remove its R2 object");
assert.equal((await call("/api/workspaces", { token: changed.token }).then((response) => response.json())).items.length, 0);

const logout = await call("/api/auth/logout", { method: "POST", token: changed.token });
assert.equal(logout.status, 200, "logout should revoke the session");
assert.equal((await call("/api/auth/me", { token: changed.token })).status, 401, "revoked sessions should no longer authenticate");

console.log("Worker integration checks passed: health, CORS, catalog, registration, session, private save/load/delete, account isolation/deletion, password failure/change, and logout.");
