(() => {
  "use strict";

  const API_BASE = "https://planilume-cloud-api.aresta-mobilidade.workers.dev";
  const CLOUD_API_BASE = API_BASE;
  const MAX_FILE_BYTES = 10 * 1024 * 1024;
  const MAX_DATA_ROWS = 50000;
  const MAX_COLUMNS = 100;
  const PAGE_SIZE = 50;
  const HISTORY_LIMIT = 5;
  const DB_NAME = "planilume-local";
  const DB_VERSION = 1;
  const COVER_FILES = { market: "market", city: "city", books: "books", coffee: "coffee", coast: "coast" };
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const content = $("#app-content");
  const sidebar = $("#sidebar");
  const modalHost = $("#modal-host");
  const fileInput = $("#csv-file");
  const toastEl = $("#toast");
  let storedCloudToken = "";
  try { storedCloudToken = sessionStorage.getItem("planilume-session") || ""; } catch {}

  const state = {
    view: "bases",
    active: null,
    recent: null,
    demos: [],
    demosError: false,
    filters: { search: "", column: "", value: "" },
    selectedColumns: [],
    chart: { x: "", y: "__count", type: "bar", operation: "sum" },
    page: 0,
    preview: null,
    saveTimer: null,
    toastTimer: null,
    idb: null,
    activeSaved: false,
    activeCloudId: "",
    activeCloudOwnerId: "",
    cloudToken: storedCloudToken,
    cloudUser: null,
    cloudWorkspaces: [],
    cloudLoading: false,
    cloudSaving: false,
    cloudError: "",
    authMode: "login"
  };

  const clone = (value) => typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value));
  const cloneRows = (rows) => rows.map((row) => ({ ...row }));
  const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
  const normalizeText = (value) => String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("pt-BR").trim();
  const formatInt = (value) => new Intl.NumberFormat("pt-BR").format(Number(value) || 0);
  const formatBytes = (bytes) => bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(0)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  const delimiterLabel = (delimiter) => ({ ",": "Vírgula ( , )", ";": "Ponto e vírgula ( ; )", "\t": "Tabulação", "|": "Barra vertical ( | )" }[delimiter] || delimiter);

  function openLocalDb() {
    if (state.idb) return Promise.resolve(state.idb);
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) return reject(new Error("Este navegador não oferece armazenamento local compatível."));
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("workspaces")) db.createObjectStore("workspaces", { keyPath: "id" });
      };
      request.onsuccess = () => { state.idb = request.result; resolve(state.idb); };
      request.onerror = () => reject(request.error || new Error("Não foi possível abrir o armazenamento local."));
    });
  }

  async function readSavedWorkspace() {
    const db = await openLocalDb();
    return new Promise((resolve, reject) => {
      const request = db.transaction("workspaces", "readonly").objectStore("workspaces").get("current");
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error || new Error("Não foi possível recuperar o trabalho salvo."));
    });
  }

  async function persistWorkspace(isActive = Boolean(state.active)) {
    const saved = state.active || state.recent?.active;
    if (!saved) return;
    setSaveStatus("saving", "Salvando neste dispositivo");
    try {
      const db = await openLocalDb();
      const record = {
        id: "current",
        cloudId: state.activeCloudId,
        cloudOwnerId: state.activeCloudOwnerId,
        active: saved,
        ui: { view: state.view, filters: state.filters, selectedColumns: state.selectedColumns, chart: state.chart },
        isActive,
        savedAt: new Date().toISOString()
      };
      await new Promise((resolve, reject) => {
        const transaction = db.transaction("workspaces", "readwrite");
        transaction.objectStore("workspaces").put(record);
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error || new Error("Falha ao salvar."));
        transaction.onabort = () => reject(transaction.error || new Error("O navegador interrompeu o salvamento."));
      });
      state.recent = record;
      state.activeSaved = true;
      setSaveStatus("saved", "Salvo neste dispositivo");
    } catch (error) {
      state.activeSaved = false;
      setSaveStatus("error", "Não foi possível salvar");
      showToast(error?.name === "QuotaExceededError" ? "O navegador ficou sem espaço para salvar esta base. Exporte o CSV e libere espaço no dispositivo." : "Não foi possível salvar localmente. Verifique as permissões de armazenamento do navegador.", "error");
    }
  }

  function scheduleSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => persistWorkspace(Boolean(state.active)), 450);
    setSaveStatus("saving", "Salvando neste dispositivo");
  }

  function setSaveStatus(mode, label) {
    const status = $("#save-status");
    status.className = `save-status ${mode === "saving" ? "saving" : mode === "error" ? "error" : ""}`;
    status.querySelector("span").textContent = label;
  }

  function showToast(message, mode = "success") {
    clearTimeout(state.toastTimer);
    toastEl.textContent = message;
    toastEl.className = `toast show ${mode === "error" ? "error" : ""}`;
    state.toastTimer = setTimeout(() => { toastEl.className = "toast"; }, 3400);
  }

  function updateAccountButton() {
    const button = $("#account-button");
    if (!button) return;
    const signedIn = Boolean(state.cloudUser);
    button.innerHTML = signedIn ? `<svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="8" r="3.3"></circle><path d="M5.5 20c.4-3.5 2.8-5.3 6.5-5.3s6.1 1.8 6.5 5.3"></path></svg><span>Conta</span>` : `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3v11m0 0 4-4m-4 4-4-4"></path><path d="M5 16.5v3h14v-3"></path></svg><span>Entrar</span>`;
    button.setAttribute("aria-label", signedIn ? `Conta de ${state.cloudUser.email}` : "Entrar ou criar conta para salvar na nuvem");
    button.title = signedIn ? state.cloudUser.email : "Conta na nuvem";
  }

  function clearCloudSession() {
    state.cloudToken = "";
    state.cloudUser = null;
    state.cloudWorkspaces = [];
    state.activeCloudId = "";
    state.activeCloudOwnerId = "";
    try { sessionStorage.removeItem("planilume-session"); } catch {}
    updateAccountButton();
    render();
  }

  async function cloudRequest(path, options = {}) {
    const { auth = true, ...fetchOptions } = options;
    const headers = new Headers(fetchOptions.headers || {});
    if (auth && state.cloudToken) headers.set("Authorization", `Bearer ${state.cloudToken}`);
    const response = await fetch(`${CLOUD_API_BASE}${path}`, { ...fetchOptions, headers, cache: "no-store" });
    const payload = await response.json().catch(() => ({}));
    if (response.status === 401 && auth && payload.error?.includes("sessão expirou")) clearCloudSession();
    if (!response.ok) throw new Error(payload.error || `Não foi possível concluir a solicitação (${response.status}).`);
    return payload;
  }

  function openAuthModal(mode = "login") {
    state.authMode = mode;
    const isLogin = mode === "login";
    modalHost.innerHTML = `<div class="modal-backdrop" data-action="dismiss-modal"><section class="modal auth-modal" role="dialog" aria-modal="true" aria-labelledby="auth-title"><div class="modal-head"><div><div class="eyebrow">PLANILUME NA NUVEM</div><h2 id="auth-title">${isLogin ? "Acesse suas bases" : "Crie sua conta"}</h2><p>${isLogin ? "Continue de onde parou em qualquer dispositivo." : "Salve seus espaços de trabalho na sua conta."}</p></div><button class="icon-close" data-action="close-modal" aria-label="Fechar">×</button></div><div class="modal-body"><div class="auth-switch"><button type="button" class="${isLogin ? "active" : ""}" data-action="auth-switch" data-mode="login">Entrar</button><button type="button" class="${!isLogin ? "active" : ""}" data-action="auth-switch" data-mode="register">Criar conta</button></div><form id="auth-form" novalidate><label class="auth-field"><span>E-mail</span><input id="auth-email" name="email" type="email" autocomplete="email" maxlength="254" required></label><label class="auth-field"><span>Senha</span><input id="auth-password" name="password" type="password" autocomplete="${isLogin ? "current-password" : "new-password"}" minlength="${isLogin ? 1 : 12}" maxlength="128" required><small>${isLogin ? "Use a senha definida ao criar a conta." : "Use pelo menos 12 caracteres."}</small></label><p class="auth-error" id="auth-error" role="alert"></p><button class="button button-primary auth-submit" type="submit">${isLogin ? "Entrar na minha conta" : "Criar conta e continuar"}</button></form><p class="auth-privacy">O CSV só sai do seu dispositivo quando você escolhe salvá-lo na nuvem. Guarde sua senha: recuperação por e-mail ainda não está habilitada.</p></div></section></div>`;
    $("#auth-email", modalHost)?.focus();
  }

  function openAccountModal() {
    if (!state.cloudUser) return openAuthModal("login");
    modalHost.innerHTML = `<div class="modal-backdrop" data-action="dismiss-modal"><section class="modal auth-modal" role="dialog" aria-modal="true" aria-labelledby="account-title"><div class="modal-head"><div><div class="eyebrow">CONTA NA NUVEM</div><h2 id="account-title">Seu Planilume</h2><p>${escapeHtml(state.cloudUser.email)}</p></div><button class="icon-close" data-action="close-modal" aria-label="Fechar">×</button></div><div class="modal-body"><div class="account-storage"><strong>${state.cloudWorkspaces.length} de 5 bases</strong><span>Até 25 MB por base compactada. Seus arquivos permanecem privados na Cloudflare.</span></div><form id="password-form" novalidate><h3>Alterar senha</h3><label class="auth-field"><span>Senha atual</span><input name="currentPassword" type="password" autocomplete="current-password" minlength="1" maxlength="128" required></label><label class="auth-field"><span>Nova senha</span><input name="newPassword" type="password" autocomplete="new-password" minlength="12" maxlength="128" required><small>Use pelo menos 12 caracteres.</small></label><p class="auth-error" id="password-error" role="alert"></p><button class="button button-light auth-submit" type="submit">Atualizar senha</button></form><div class="account-actions"><button class="button button-danger" data-action="cloud-logout">Sair da conta</button></div><p class="auth-privacy">Se esquecer a senha, não há recuperação automática por e-mail nesta versão.</p><button class="delete-account-link" data-action="delete-account-start">Excluir conta e bases na nuvem</button></div></section></div>`;
    $("[name='currentPassword']", modalHost)?.focus();
  }

  function openDeleteAccountModal() {
    if (!state.cloudUser) return;
    modalHost.innerHTML = `<div class="modal-backdrop" data-action="dismiss-modal"><section class="modal auth-modal" role="dialog" aria-modal="true" aria-labelledby="delete-account-title"><div class="modal-head"><div><div class="eyebrow">EXCLUSÃO PERMANENTE</div><h2 id="delete-account-title">Apagar conta e bases?</h2><p>Esta ação remove seus arquivos da Cloudflare.</p></div><button class="icon-close" data-action="close-modal" aria-label="Fechar">×</button></div><div class="modal-body"><div class="delete-account-warning">A conta, as sessões e todas as bases salvas na nuvem serão removidas. A cópia que já está neste navegador continuará no dispositivo.</div><form id="delete-account-form" novalidate><label class="auth-field"><span>Senha atual</span><input name="password" type="password" autocomplete="current-password" maxlength="128" required></label><label class="auth-field"><span>Digite EXCLUIR para confirmar</span><input name="confirmation" type="text" autocomplete="off" maxlength="10" required></label><p class="auth-error" id="delete-account-error" role="alert"></p><div class="delete-account-actions"><button class="button button-light" type="button" data-action="account-open">Voltar</button><button class="button button-danger" type="submit">Excluir permanentemente</button></div></form></div></section></div>`;
    $("[name='password']", modalHost)?.focus();
  }

  async function handleAuthSubmit(form) {
    const submit = $("button[type='submit']", form);
    const error = $("#auth-error", modalHost);
    const email = $("#auth-email", form)?.value.trim();
    const password = $("#auth-password", form)?.value || "";
    const mode = state.authMode;
    error.textContent = "";
    if (!email || !password || (mode === "register" && password.length < 12)) {
      error.textContent = mode === "register" ? "Informe um e-mail válido e uma senha de pelo menos 12 caracteres." : "Informe o e-mail e a senha.";
      return;
    }
    submit.disabled = true;
    submit.textContent = mode === "login" ? "Entrando…" : "Criando conta…";
    try {
      const result = await cloudRequest(`/api/auth/${mode}`, { method: "POST", auth: false, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
      state.cloudToken = result.token;
      state.cloudUser = result.user;
      if (state.activeCloudId && state.activeCloudOwnerId !== result.user.id) {
        state.activeCloudId = "";
        state.activeCloudOwnerId = "";
        scheduleSave();
      }
      try { sessionStorage.setItem("planilume-session", result.token); } catch {}
      state.cloudError = "";
      await refreshCloudWorkspaces();
      closeModal();
      render();
      showToast(mode === "login" ? "Conta conectada. Suas bases salvas estão disponíveis." : "Conta criada. Agora você pode salvar bases na nuvem.");
    } catch (reason) {
      error.textContent = reason.message || "Não foi possível conectar à sua conta.";
      submit.disabled = false;
      submit.textContent = mode === "login" ? "Entrar na minha conta" : "Criar conta e continuar";
    }
  }

  async function handlePasswordSubmit(form) {
    const submit = $("button[type='submit']", form);
    const error = $("#password-error", modalHost);
    const currentPassword = form.elements.currentPassword.value;
    const newPassword = form.elements.newPassword.value;
    error.textContent = "";
    if (newPassword.length < 12) { error.textContent = "A nova senha precisa ter pelo menos 12 caracteres."; return; }
    submit.disabled = true;
    try {
      const result = await cloudRequest("/api/auth/password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ currentPassword, newPassword }) });
      state.cloudToken = result.token;
      try { sessionStorage.setItem("planilume-session", result.token); } catch {}
      closeModal();
      showToast("Senha atualizada. As outras sessões foram encerradas.");
    } catch (reason) {
      error.textContent = reason.message || "Não foi possível alterar a senha.";
      submit.disabled = false;
    }
  }

  async function handleDeleteAccountSubmit(form) {
    const submit = $("button[type='submit']", form);
    const error = $("#delete-account-error", modalHost);
    const password = form.elements.password.value;
    const confirmation = form.elements.confirmation.value.trim();
    error.textContent = "";
    if (confirmation !== "EXCLUIR" || !password) { error.textContent = "Digite EXCLUIR e informe sua senha atual."; return; }
    submit.disabled = true;
    try {
      await cloudRequest("/api/auth/account", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password, confirmation }) });
      closeModal();
      clearCloudSession();
      showToast("Conta e bases na nuvem removidas. A cópia local continua no dispositivo.");
    } catch (reason) {
      error.textContent = reason.message || "Não foi possível excluir a conta.";
      submit.disabled = false;
    }
  }

  async function refreshCloudWorkspaces() {
    if (!state.cloudToken) return;
    state.cloudLoading = true;
    render();
    try {
      const result = await cloudRequest("/api/workspaces");
      state.cloudWorkspaces = Array.isArray(result.items) ? result.items : [];
      state.cloudError = "";
    } catch (error) {
      state.cloudError = error.message || "Não foi possível carregar suas bases da nuvem.";
    } finally {
      state.cloudLoading = false;
      render();
    }
  }

  async function connectCloudSession() {
    if (!state.cloudToken) { updateAccountButton(); return; }
    try {
      const result = await cloudRequest("/api/auth/me");
      state.cloudUser = result.user;
      if (state.activeCloudId && state.activeCloudOwnerId !== result.user.id) {
        state.activeCloudId = "";
        state.activeCloudOwnerId = "";
        scheduleSave();
      }
      await refreshCloudWorkspaces();
    } catch {
      clearCloudSession();
    }
    updateAccountButton();
  }

  async function saveWorkspaceToCloud() {
    if (!state.active) return;
    if (!state.cloudToken) return openAuthModal("login");
    if (typeof CompressionStream !== "function") return showToast("Este navegador não oferece compactação segura para salvar na nuvem. Atualize o navegador ou continue salvando neste dispositivo.", "error");
    state.cloudSaving = true;
    render();
    setSaveStatus("saving", "Preparando envio seguro");
    try {
      const active = { ...state.active, history: state.active.history.map(({ label, beforeCount, afterCount, when }) => ({ label, beforeCount, afterCount, when })) };
      const snapshot = { version: 1, active, ui: { view: state.view, filters: state.filters, selectedColumns: state.selectedColumns, chart: state.chart } };
      const serialized = JSON.stringify(snapshot);
      if (serialized.length > 64 * 1024 * 1024) throw new Error("Esta base descompactada ultrapassa o limite de 64 MB para salvar na nuvem.");
      const compressed = await new Response(new Blob([serialized]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
      if (compressed.size > 25 * 1024 * 1024) throw new Error("Esta base compactada ultrapassa o limite de 25 MB por espaço de trabalho.");
      const result = await cloudRequest("/api/workspaces", {
        method: "POST",
        headers: {
          "Content-Type": "application/gzip",
          "X-Workspace-Id": state.activeCloudId,
          "X-Workspace-Name": encodeURIComponent(state.active.name),
          "X-Workspace-Source": state.active.source === "demo" ? "demo" : "csv",
          "X-Workspace-Rows": String(state.active.rows.length),
          "X-Workspace-Columns": String(state.active.columns.length)
        },
        body: compressed
      });
      state.activeCloudId = result.item.id;
      state.activeCloudOwnerId = state.cloudUser.id;
      await persistWorkspace(Boolean(state.active));
      await refreshCloudWorkspaces();
      setSaveStatus("saved", "Salvo neste dispositivo e na nuvem");
      showToast("Base salva na sua conta Cloudflare. Você pode acessá-la em outro dispositivo.");
    } catch (error) {
      setSaveStatus("error", "Falha ao salvar na nuvem");
      showToast(error.message || "Não foi possível salvar a base na nuvem.", "error");
    } finally {
      state.cloudSaving = false;
      render();
    }
  }

  async function loadCloudWorkspace(id, confirmed = false) {
    if (state.active && !confirmed && !window.confirm("Abrir essa base vai substituir a cópia de trabalho atual nesta sessão. Quer continuar?")) return;
    try {
      const snapshot = await cloudRequest(`/api/workspaces/${encodeURIComponent(id)}`);
      if (!snapshot?.active?.rows || !snapshot.active?.columns) throw new Error("O conteúdo desta base não está em um formato válido.");
      state.active = snapshot.active;
      state.activeCloudId = id;
      state.activeCloudOwnerId = state.cloudUser.id;
      state.view = snapshot.ui?.view && snapshot.ui.view !== "bases" ? snapshot.ui.view : "data";
      state.filters = snapshot.ui?.filters || { search: "", column: "", value: "" };
      state.selectedColumns = snapshot.ui?.selectedColumns?.length ? snapshot.ui.selectedColumns : snapshot.active.columns.slice();
      state.chart = snapshot.ui?.chart || chooseDefaultChart(snapshot.active.rows, snapshot.active.columns);
      state.page = 0;
      render();
      scheduleSave();
      showToast("Base carregada da sua conta Cloudflare.");
    } catch (error) { showToast(error.message || "Não foi possível abrir essa base.", "error"); }
  }

  async function deleteCloudWorkspace(id) {
    if (!window.confirm("Excluir esta base da sua conta na nuvem? O arquivo será removido permanentemente do armazenamento Cloudflare.")) return;
    try {
      await cloudRequest(`/api/workspaces/${encodeURIComponent(id)}`, { method: "DELETE" });
      state.cloudWorkspaces = state.cloudWorkspaces.filter((item) => item.id !== id);
      if (state.activeCloudId === id) state.activeCloudId = "";
      render();
      showToast("Base removida da nuvem.");
    } catch (error) { showToast(error.message || "Não foi possível remover essa base.", "error"); }
  }

  async function logoutCloud() {
    try { if (state.cloudToken) await cloudRequest("/api/auth/logout", { method: "POST" }); } catch {}
    closeModal();
    clearCloudSession();
    showToast("Você saiu da conta. Os dados locais continuam neste dispositivo.");
  }

  function parseNumber(value) {
    let text = String(value ?? "").trim();
    if (!text) return null;
    const hadCurrency = /R\$|US\$|€|£/i.test(text);
    text = text.replace(/R\$|US\$|€|£/gi, "").replace(/[\s\u00a0]/g, "");
    if (!/^[+-]?\d[\d,.]*$/.test(text)) return null;
    const comma = text.lastIndexOf(",");
    const dot = text.lastIndexOf(".");
    if (comma > -1 && dot > -1) {
      if (comma > dot) text = text.replace(/\./g, "").replace(",", ".");
      else text = text.replace(/,/g, "");
    } else if (comma > -1) {
      text = text.replace(/,/g, ".");
    }
    if (!/^[-+]?\d+(\.\d+)?$/.test(text)) return null;
    const number = Number(text);
    return Number.isFinite(number) ? { value: number, currency: hadCurrency } : null;
  }

  function parseDate(value) {
    const text = String(value ?? "").trim();
    if (!text) return null;
    let year, month, day;
    let match = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    if (match) [, year, month, day] = match;
    else {
      match = text.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})$/);
      if (!match) return null;
      [, day, month, year] = match;
    }
    year = Number(year); month = Number(month); day = Number(day);
    if (year < 100) year += year < 50 ? 2000 : 1900;
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
    return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  function parseBoolean(value) {
    const text = normalizeText(value);
    if (["sim", "s", "true", "verdadeiro", "yes", "1"].includes(text)) return "Sim";
    if (["nao", "n", "false", "falso", "no", "0"].includes(text)) return "Não";
    return null;
  }

  function inferColumn(rows, column) {
    const values = rows.map((row) => String(row[column] ?? "").trim()).filter(Boolean);
    if (!values.length) return { type: "Vazio", icon: "∅", valid: 0, invalid: 0, formats: [] };
    const sample = values.slice(0, 1500);
    const numResults = sample.map(parseNumber);
    const numeric = numResults.filter(Boolean).length;
    const currencyCount = numResults.filter((result) => result?.currency).length;
    const dates = sample.map(parseDate);
    const dateCount = dates.filter(Boolean).length;
    const booleans = sample.map(parseBoolean);
    const booleanCount = booleans.filter(Boolean).length;
    const ratio = (count) => count / Math.max(1, sample.length);
    let type = "Texto", valid = 0, icon = "Aa", formats = [];
    if (ratio(booleanCount) >= 0.65) { type = "Booleano"; valid = values.filter((item) => parseBoolean(item)).length; icon = "◑"; }
    else if (ratio(dateCount) >= 0.65) {
      type = "Data"; valid = values.filter((item) => parseDate(item)).length; icon = "◷";
      formats = [...new Set(sample.filter((item) => parseDate(item)).map((item) => {
        if (/^\d{4}[-/.]/.test(item)) return "AAAA-MM-DD";
        const year = item.split(/[/.\-]/).at(-1);
        return year?.length === 2 ? "DD/MM/AA" : item.includes("-") ? "DD-MM-AAAA" : "DD/MM/AAAA";
      }))];
    } else if (ratio(numeric) >= 0.65) {
      type = currencyCount > 0 ? "Moeda" : "Numérico"; valid = values.filter((item) => parseNumber(item)).length; icon = currencyCount > 0 ? "R$" : "#";
      formats = [...new Set(sample.filter((item) => parseNumber(item)).map((item) => {
        const curr = /R\$|US\$|€|£/i.test(item) ? "símbolo" : "sem símbolo";
        const sep = item.includes(",") && item.includes(".") ? "milhar + vírgula" : item.includes(",") ? "vírgula decimal" : item.includes(".") ? "ponto decimal" : "inteiro";
        return `${curr} · ${sep}`;
      }))];
    } else {
      valid = values.length; formats = [...new Set(sample.map((item) => item.trim().length > 40 ? "texto longo" : "texto"))];
    }
    const emptyCount = rows.length - values.length;
    const invalid = ["Data", "Numérico", "Moeda", "Booleano"].includes(type) ? values.length - valid : 0;
    return { type, icon, valid, invalid, formats, emptyCount };
  }

  function profileColumns(rows, columns) {
    return columns.map((column) => {
      const values = rows.map((row) => String(row[column] ?? "").trim());
      const nonEmpty = values.filter(Boolean);
      const frequencies = new Map();
      nonEmpty.forEach((value) => frequencies.set(value, (frequencies.get(value) || 0) + 1));
      const repeated = [...frequencies.values()].reduce((sum, count) => sum + Math.max(0, count - 1), 0);
      const spellings = new Map();
      nonEmpty.forEach((value) => {
        const key = value.toLocaleLowerCase("pt-BR");
        if (!spellings.has(key)) spellings.set(key, new Set());
        spellings.get(key).add(value);
      });
      const variants = [...spellings.values()].filter((entries) => entries.size > 1);
      const variantValues = [...new Set(variants.flatMap((entries) => [...entries]))];
      const inference = inferColumn(rows, column);
      const examples = [...new Set(nonEmpty)].slice(0, 4);
      return { name: column, empty: rows.length - nonEmpty.length, unique: frequencies.size, repeated, examples, variants: variants.length, variantValues, ...inference };
    });
  }

  function duplicateRowCount(rows, columns) {
    const seen = new Set();
    let duplicates = 0;
    for (const row of rows) {
      const key = JSON.stringify(columns.map((column) => String(row[column] ?? "")));
      if (seen.has(key)) duplicates += 1; else seen.add(key);
    }
    return duplicates;
  }

  function summarize(rows, columns) {
    const profile = profileColumns(rows, columns);
    const empty = profile.reduce((sum, item) => sum + item.empty, 0);
    const duplicate = duplicateRowCount(rows, columns);
    const invalid = profile.reduce((sum, item) => sum + item.invalid, 0);
    const variants = profile.reduce((sum, item) => sum + (item.variants || 0), 0);
    const mixedFormats = profile.filter((item) => item.type !== "Texto" && (item.formats?.length || 0) > 1).length;
    const totalCells = rows.length * columns.length;
    const filledCells = Math.max(0, totalCells - empty);
    const fillRate = totalCells ? Math.round((filledCells / totalCells) * 100) : 0;
    const typedValues = profile.reduce((sum, item) => sum + (["Data", "Numérico", "Moeda", "Booleano"].includes(item.type) ? item.valid + item.invalid : 0), 0);
    const emptyRate = totalCells ? empty / totalCells : 0;
    const invalidRate = typedValues ? invalid / typedValues : 0;
    const duplicateRate = rows.length ? duplicate / rows.length : 0;
    const variantRate = columns.length ? profile.filter((item) => item.variants > 0).length / columns.length : 0;
    const mixedFormatRate = columns.length ? mixedFormats / columns.length : 0;
    const score = totalCells ? Math.max(0, Math.round(100 - (emptyRate * 45 + invalidRate * 25 + duplicateRate * 20 + variantRate * 5 + mixedFormatRate * 5))) : 0;
    return { profile, empty, duplicate, invalid, variants, mixedFormats, totalCells, filledCells, fillRate, score };
  }

  function sniffDelimiter(text) {
    const candidates = [";", ",", "\t", "|"];
    let best = { delimiter: ",", score: -1 };
    for (const delimiter of candidates) {
      const counts = [];
      let quoted = false, count = 0;
      const sample = text.slice(0, 24000);
      for (let i = 0; i < sample.length; i += 1) {
        const char = sample[i];
        if (char === '"') {
          if (quoted && sample[i + 1] === '"') { i += 1; continue; }
          quoted = !quoted;
        } else if (!quoted && char === delimiter) count += 1;
        else if (!quoted && (char === "\n" || char === "\r")) {
          if (count > 0) counts.push(count);
          count = 0;
          if (counts.length >= 20) break;
          if (char === "\r" && sample[i + 1] === "\n") i += 1;
        }
      }
      if (count > 0) counts.push(count);
      const freqs = new Map();
      counts.forEach((value) => freqs.set(value, (freqs.get(value) || 0) + 1));
      const modeCount = Math.max(0, ...freqs.keys());
      const consistent = Math.max(0, ...freqs.values());
      const score = modeCount > 0 ? modeCount * 100 + consistent * modeCount - (counts.length - consistent) * 2 : 0;
      if (score > best.score) best = { delimiter, score };
    }
    return best.delimiter;
  }

  function parseCsvRecords(text, delimiter) {
    const rows = [];
    let row = [], field = "", quoted = false, afterQuote = false;
    for (let i = 0; i < text.length; i += 1) {
      const char = text[i];
      if (quoted) {
        if (char === '"' && text[i + 1] === '"') { field += '"'; i += 1; }
        else if (char === '"') { quoted = false; afterQuote = true; }
        else field += char;
        continue;
      }
      if (afterQuote && char !== delimiter && char !== "\n" && char !== "\r" && !/\s/.test(char)) {
        throw new Error("Há conteúdo inesperado depois de um campo entre aspas. Revise as aspas e os separadores do CSV.");
      }
      if (char === '"' && field.trim() === "") { field = ""; quoted = true; afterQuote = false; }
      else if (char === delimiter) { row.push(field); field = ""; afterQuote = false; }
      else if (char === "\n" || char === "\r") {
        row.push(field); field = ""; afterQuote = false;
        if (char === "\r" && text[i + 1] === "\n") i += 1;
        if (row.length > 1 || row.some((value) => value !== "") || i < text.length - 1) rows.push(row);
        row = [];
        if (rows.length > MAX_DATA_ROWS + 2) throw new Error(`O arquivo ultrapassa o limite de ${formatInt(MAX_DATA_ROWS)} linhas. Divida o CSV em arquivos menores.`);
      } else { field += char; afterQuote = false; }
    }
    if (quoted) throw new Error("O arquivo termina com aspas sem fechamento. Confira o campo indicado e tente importar novamente.");
    if (field !== "" || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  function parseCsv(text) {
    const cleanText = String(text ?? "").replace(/^\uFEFF/, "");
    const delimiter = sniffDelimiter(cleanText);
    const records = parseCsvRecords(cleanText, delimiter);
    if (records.length < 2) throw new Error("O CSV precisa ter uma linha de cabeçalho e pelo menos uma linha de dados.");
    const rawHeaders = records[0];
    const maxCols = Math.max(rawHeaders.length, ...records.slice(1).map((row) => row.length));
    if (maxCols > MAX_COLUMNS) throw new Error(`O arquivo tem ${maxCols} colunas. O limite é de ${MAX_COLUMNS}.`);
    const originalHeaderCount = rawHeaders.length;
    const names = [];
    const used = new Set();
    const warnings = [];
    for (let index = 0; index < maxCols; index += 1) {
      let name = String(rawHeaders[index] ?? "").trim();
      if (!name) { name = `campo_${index + 1}`; warnings.push(`A coluna ${index + 1} não tinha nome e recebeu “${name}”.`); }
      const base = name;
      let suffix = 2;
      while (used.has(normalizeText(name))) name = `${base}_${suffix++}`;
      if (name !== base) warnings.push(`O cabeçalho repetido “${base}” foi renomeado para “${name}”.`);
      used.add(normalizeText(name));
      names.push(name);
    }
    if (maxCols > originalHeaderCount) warnings.push(`${maxCols - originalHeaderCount} coluna(s) extra(s) foram encontradas nas linhas e nomeadas automaticamente.`);
    const mismatched = records.slice(1).filter((row) => row.length !== originalHeaderCount).length;
    if (mismatched) warnings.push(`${formatInt(mismatched)} linha(s) tinham quantidade diferente de campos; as posições foram ajustadas sem descartar conteúdo.`);
    const dataRecords = records.slice(1);
    if (dataRecords.length > MAX_DATA_ROWS) throw new Error(`O arquivo tem ${formatInt(dataRecords.length)} linhas. O limite é de ${formatInt(MAX_DATA_ROWS)}.`);
    const rows = dataRecords.map((record) => Object.fromEntries(names.map((name, index) => [name, String(record[index] ?? "")] )));
    return { columns: names, rows, delimiter, warnings };
  }

  function csvEscape(value, delimiter = ",") {
    const text = String(value ?? "");
    return /["\r\n]/.test(text) || text.includes(delimiter) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = filename; anchor.style.display = "none";
    document.body.append(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1200);
  }

  function render() {
    const hasWorkspace = Boolean(state.active);
    updateAccountButton();
    const cloudSaveButton = $("#top-cloud-save");
    cloudSaveButton.classList.toggle("hidden", !hasWorkspace);
    cloudSaveButton.disabled = !hasWorkspace || state.cloudSaving;
    cloudSaveButton.setAttribute("aria-label", state.activeCloudId ? "Atualizar base salva na nuvem" : "Salvar base na nuvem");
    $(".cloud-save-label", cloudSaveButton).textContent = state.activeCloudId ? "Atualizar na nuvem" : "Salvar na nuvem";
    $$(".nav-link").forEach((button) => {
      const isHome = button.dataset.view === "bases";
      button.disabled = !hasWorkspace && !isHome;
      button.classList.toggle("active", hasWorkspace ? button.dataset.view === state.view : isHome);
    });
    $("#nav-hint").classList.toggle("hidden", hasWorkspace);
    $("#crumb-current").textContent = hasWorkspace ? ({ data: "Minha base", quality: "Qualidade", analysis: "Análise visual", history: "Transformações" }[state.view] || "Minha base") : "Início";
    $("#top-undo").classList.toggle("hidden", !hasWorkspace);
    $("#top-export").classList.toggle("hidden", !hasWorkspace);
    $("#top-undo").disabled = !hasWorkspace || !state.active.history.some((item) => Array.isArray(item.before));
    if (hasWorkspace) renderWorkspace(); else renderHome();
  }

  function renderHome() {
    const hasRecent = Boolean(state.recent?.active);
    const recent = state.recent?.active;
    content.innerHTML = `
      <div class="home-hero">
        <div class="welcome-copy">
          <div class="eyebrow">SEU ESPAÇO PARA DADOS</div>
          <h1>Da planilha bruta<br><span>à clareza.</span></h1>
          <p class="subhead">Prepare a base, encontre inconsistências e transforme números em decisões. O CSV é processado no navegador e só vai para a nuvem se você escolher salvar.</p>
          <div class="hero-note"><span class="lock">◈</span><span><strong>Privacidade por padrão.</strong> O envio para sua conta Cloudflare é sempre uma escolha sua.</span></div>
        </div>
        <div class="upload-zone" id="drop-zone" tabindex="0" role="region" aria-label="Área para soltar um arquivo CSV ou selecionar no dispositivo">
          <div class="upload-icon">CSV</div>
          <div class="upload-copy"><span class="upload-kicker">IMPORTAÇÃO LOCAL</span><strong>Traga sua planilha</strong><p>Arraste um CSV para cá ou escolha no dispositivo.</p><button class="button button-primary" id="choose-file">Escolher arquivo</button></div>
          <span class="upload-foot">ATÉ 10 MB · 50 MIL LINHAS</span>
        </div>
      </div>
      ${hasRecent ? `<section class="resume-banner"><div class="resume-symbol">↗</div><div class="resume-copy"><span class="eyebrow">TRABALHO SALVO NESTE DISPOSITIVO</span><strong>${escapeHtml(recent.name)}</strong><small>${formatInt(recent.rows.length)} linhas · ${escapeHtml(recent.source === "demo" ? "Base de exemplo" : (recent.sourceLabel || "Base local"))}</small></div><button class="button button-dark" data-action="resume">Retomar trabalho</button></section>` : ""}
      ${renderCloudLibrary()}
      <section class="demo-section">
        <div class="demo-heading"><div><div class="eyebrow">BASES DE EXEMPLO</div><h2>Explore uma base de exemplo</h2></div><p>Conjuntos preparados para explorar as ferramentas.</p></div>
        <div id="demo-list">${renderDemoList()}</div>
      </section>
      <div class="privacy-strip"><span aria-hidden="true">◈</span><span><b>Processamento local por padrão.</b> A nuvem recebe uma base somente quando você escolhe salvar na sua conta.</span></div>
      ${hasRecent ? "" : `<div class="empty-recent"><span>✦</span><span>Seu trabalho será salvo automaticamente neste navegador para você continuar quando voltar.</span></div>`}
    `;
  }

  function renderCloudLibrary() {
    if (!state.cloudUser) return `<section class="cloud-library cloud-prompt"><div class="cloud-copy"><span class="eyebrow">ACESSO ENTRE DISPOSITIVOS</span><h2>Suas bases, na sua conta.</h2><p>Crie uma conta para salvar uma cópia compactada e privada na Cloudflare. O envio só começa quando você clicar em “Salvar na nuvem”.</p></div><button class="button button-dark" data-action="open-auth">Entrar ou criar conta</button></section>`;
    const items = state.cloudWorkspaces.map((item) => `<article class="cloud-item"><div class="cloud-item-main"><span class="cloud-item-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 4.5h14v15H5zM8 8h8M8 11.5h8M8 15h5"></path></svg></span><div><strong>${escapeHtml(item.name)}</strong><small>${formatInt(item.rows)} linhas · ${formatInt(item.columns)} campos · ${formatBytes(item.sizeBytes)} compactados</small><span>Atualizada em ${new Date(Number(item.updatedAt) * 1000).toLocaleString("pt-BR", { dateStyle: "medium", timeStyle: "short" })}</span></div></div><div class="cloud-item-actions"><button class="button button-light button-small" data-action="cloud-load" data-id="${escapeHtml(item.id)}">Abrir</button><button class="button button-danger button-small" data-action="cloud-delete" data-id="${escapeHtml(item.id)}" aria-label="Excluir ${escapeHtml(item.name)} da nuvem">Excluir</button></div></article>`).join("");
    const content = state.cloudLoading ? `<div class="cloud-empty">Carregando suas bases salvas…</div>` : state.cloudError ? `<div class="cloud-error"><span>${escapeHtml(state.cloudError)}</span><button class="button button-light button-small" data-action="cloud-refresh">Tentar novamente</button></div>` : items || `<div class="cloud-empty">Ainda não há bases salvas. Abra uma base ou importe um CSV e use “Salvar na nuvem”.</div>`;
    return `<section class="cloud-library"><div class="cloud-heading"><div class="cloud-copy"><span class="eyebrow">BIBLIOTECA PRIVADA · CLOUDFLARE</span><h2>Suas bases na nuvem</h2><p>${state.cloudWorkspaces.length} de 5 espaços salvos · acesso somente pela sua conta.</p></div><div class="cloud-heading-actions"><button class="button button-light button-small" data-action="cloud-refresh" ${state.cloudLoading ? "disabled" : ""}>Atualizar</button><button class="button button-light button-small" data-action="account-open">Conta</button></div></div><div class="cloud-items">${content}</div></section>`;
  }

  function renderDemoList() {
    if (!state.demos.length && !state.demosError) return `<div class="demo-loading">Carregando bases de exemplo…</div>`;
    if (!state.demos.length) return `<div class="demo-error"><span>Não foi possível carregar as bases de exemplo agora. Você ainda pode importar e preparar um CSV.</span><button class="button button-light button-small" data-action="reload-demos">Tentar novamente</button></div>`;
    return `<div class="demo-grid">${state.demos.map((dataset) => {
      const cover = COVER_FILES[dataset.cover] || "market";
      return `<article class="demo-card" role="button" tabindex="0" data-action="load-demo" data-slug="${escapeHtml(dataset.slug)}" aria-label="Abrir base ${escapeHtml(dataset.name)}">
        <img src="assets/cover-${cover}.webp" alt="${escapeHtml(dataset.name)} — imagem de contexto" loading="lazy" />
        <span class="demo-arrow" aria-hidden="true">+</span>
        <div class="demo-info"><span class="demo-tag">${escapeHtml(dataset.category)}</span><strong>${escapeHtml(dataset.name)}</strong><span class="demo-stats">${formatInt(dataset.rows.length)} REGISTROS · ${dataset.columns.length} CAMPOS</span><span class="demo-open-label">Explorar esta base</span></div>
      </article>`;
    }).join("")}</div>`;
  }

  function renderWorkspace() {
    const active = state.active;
    const allRows = active.rows;
    const columns = active.columns;
    const rows = filteredRows();
    const summary = summarize(rows, columns);
    const duplicateTotal = duplicateRowCount(allRows, columns);
    const emptyTotal = columns.reduce((sum, col) => sum + allRows.reduce((n, row) => n + (String(row[col] ?? "").trim() === "" ? 1 : 0), 0), 0);
    const selectedCount = state.selectedColumns.filter((name) => columns.includes(name)).length;
    const sourceText = active.source === "demo" ? "Base de trabalho" : "CSV importado";
    content.innerHTML = `
      <div class="workspace-header">
        <div class="dataset-ident"><div class="dataset-symbol">${active.source === "demo" ? "✦" : "▤"}</div><div><h1>${escapeHtml(active.name)}</h1><div class="dataset-meta"><span>${escapeHtml(sourceText)}</span><span>·</span><span>${formatInt(allRows.length)} linhas</span><span>·</span><span>${formatInt(columns.length)} colunas</span><span class="meta-pill good">◈ Original preservado</span></div></div></div>
        <div class="workspace-actions"><button class="button button-light button-small" data-action="back-home">‹ Bases</button><button class="button button-light button-small" data-action="export-report">↗ Relatório</button></div>
      </div>
      <div class="kpi-grid">
        <div class="kpi-card" style="--tint:#e8f1ef"><div class="kpi-label">Linhas visíveis</div><div class="kpi-value">${formatInt(rows.length)}</div><div class="kpi-note">de ${formatInt(allRows.length)} na base atual</div></div>
        <div class="kpi-card" style="--tint:#f8edda"><div class="kpi-label">Campos em análise</div><div class="kpi-value">${formatInt(selectedCount)}</div><div class="kpi-note">${formatInt(columns.length)} disponíveis</div></div>
        <div class="kpi-card" style="--tint:#f7e7e2"><div class="kpi-label">Valores vazios</div><div class="kpi-value">${formatInt(summary.empty)}</div><div class="kpi-note">${formatInt(emptyTotal)} no conjunto completo</div></div>
        <div class="kpi-card" style="--tint:#ece6ef"><div class="kpi-label">Linhas repetidas</div><div class="kpi-value">${formatInt(summary.duplicate)}</div><div class="kpi-note">${formatInt(duplicateTotal)} no conjunto completo</div></div>
      </div>
      <div class="workspace-tabs" role="tablist" aria-label="Seções da base">
        ${[["data","▤","Dados"],["quality","◉","Qualidade"],["analysis","⌁","Análise visual"],["history","↺","Transformações"]].map(([view,icon,label]) => `<button class="workspace-tab ${state.view === view ? "active" : ""}" role="tab" aria-selected="${state.view === view}" data-view="${view}">${icon} &nbsp;${label}</button>`).join("")}
      </div>
      ${state.view === "data" ? renderDataView(rows, summary, selectedCount) : state.view === "quality" ? renderQualityView(rows, summary) : state.view === "analysis" ? renderAnalysisView(rows, summary) : renderHistoryView()}
    `;
  }

  function renderDataView(rows, summary, selectedCount) {
    const columns = state.active.columns;
    const currentFilterColumn = state.filters.column;
    const facetValues = currentFilterColumn ? [...new Set(state.active.rows.map((row) => String(row[currentFilterColumn] ?? "")).filter((value) => value.trim()))].sort((a,b) => a.localeCompare(b, "pt-BR")) : [];
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    state.page = Math.min(state.page, pages - 1);
    const start = state.page * PAGE_SIZE;
    const pageRows = rows.slice(start, start + PAGE_SIZE);
    const profiles = profileColumns(state.active.rows, columns);
    const profileMap = new Map(profiles.map((profile) => [profile.name, profile]));
    const seen = new Set();
    const marked = pageRows.map((row) => {
      const key = JSON.stringify(columns.map((column) => String(row[column] ?? "")));
      const duplicate = seen.has(key); seen.add(key);
      return { row, duplicate };
    });
    const selected = state.selectedColumns.filter((name) => columns.includes(name));
    return `
      <div class="toolbar">
        <div class="toolbar-group">
          <button class="tool-button is-accent" data-action="trim"><span>⌗</span> Corrigir espaços</button>
          <button class="tool-button" data-action="normalize"><span>↔</span> Ajustar formatos</button>
          <button class="tool-button" data-action="dedupe"><span>⧉</span> Remover duplicados</button>
          <button class="tool-button is-warn" title="Remove linhas sem conteúdo ou com valores incompatíveis com o formato detectado." data-action="remove-invalid"><span>⌫</span> Excluir linhas inválidas</button>
        </div>
        <span class="filter-count">${selectedCount} campo(s) selecionado(s) para análise</span>
      </div>
      <details class="column-selector"><summary>Campos incluídos na análise <b>${selectedCount} de ${columns.length}</b></summary><div class="selection-strip">${columns.map((column) => `<label class="column-chip"><input type="checkbox" data-action="toggle-column" data-column="${escapeHtml(column)}" ${selected.includes(column) ? "checked" : ""}><span>${escapeHtml(column)}</span></label>`).join("")}</div></details>
      <div class="filter-row">
        <label class="field-control search"><span>⌕</span><input id="search-filter" type="search" autocomplete="off" placeholder="Buscar em qualquer campo" value="${escapeHtml(state.filters.search)}" aria-label="Buscar em qualquer campo"></label>
        <label class="field-control"><span>Campo</span><select id="filter-column" aria-label="Filtrar por campo"><option value="">Todos os campos</option>${columns.map((column) => `<option value="${escapeHtml(column)}" ${column === currentFilterColumn ? "selected" : ""}>${escapeHtml(column)}</option>`).join("")}</select></label>
        <label class="field-control"><span>Valor</span><select id="filter-value" aria-label="Filtrar por valor" ${!currentFilterColumn ? "disabled" : ""}><option value="">Todos os valores</option>${facetValues.map((value) => `<option value="${escapeHtml(value)}" ${value === state.filters.value ? "selected" : ""}>${escapeHtml(value || "(vazio)")}</option>`).join("")}${currentFilterColumn && state.active.rows.some((row) => !String(row[currentFilterColumn] ?? "").trim()) ? `<option value="__EMPTY__" ${state.filters.value === "__EMPTY__" ? "selected" : ""}>(vazios)</option>` : ""}</select></label>
        <button class="button button-light button-small" data-action="clear-filters" ${!state.filters.search && !state.filters.column && !state.filters.value ? "disabled" : ""}>Limpar</button>
        <span class="filter-count">${formatInt(rows.length)} resultado(s)</span>
      </div>
      <div class="data-card">
        <div class="data-card-top"><strong>Prévia da base</strong><span>${rows.length ? formatInt(start + 1) : 0}–${formatInt(Math.min(start + PAGE_SIZE, rows.length))} DE ${formatInt(rows.length)} · ORIGINAL INTACTO</span></div>
        ${rows.length ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>#</th>${columns.map((column) => `<th title="Tipo provável: ${escapeHtml(profileMap.get(column)?.type)}">${escapeHtml(column)}${profileMap.get(column)?.empty ? " ◌" : ""}</th>`).join("")}</tr></thead><tbody>${marked.map(({row, duplicate}, index) => `<tr class="${duplicate ? "dup-row" : ""}"><td class="row-index">${formatInt(start + index + 1)}${duplicate ? " ⧉" : ""}</td>${columns.map((column) => {
          const value = String(row[column] ?? "");
          const profile = profileMap.get(column);
          const missing = value.trim() === "";
          const invalid = !missing && ((profile?.type === "Data" && !parseDate(value)) || (["Numérico","Moeda"].includes(profile?.type) && !parseNumber(value)) || (profile?.type === "Booleano" && !parseBoolean(value)));
          const variant = profile?.variantValues?.includes(value.trim());
          return `<td class="${missing ? "cell-empty" : invalid || variant ? "cell-flag" : ""}" title="${missing ? "Campo vazio" : invalid ? "Formato suspeito" : variant ? "Grafia de categoria divergente" : escapeHtml(value)}">${missing ? "vazio" : escapeHtml(value)}</td>`;
        }).join("")}</tr>`).join("")}</tbody></table></div>` : `<div class="table-empty">Nenhuma linha corresponde aos filtros atuais. <button class="button button-light button-small" data-action="clear-filters">Limpar filtros</button></div>`}
        <div class="data-card-top pagination"><span>Página ${formatInt(state.page + 1)} de ${formatInt(pages)} · ${PAGE_SIZE} linhas por página</span><div><button class="button button-light button-small" data-action="page-prev" ${state.page === 0 ? "disabled" : ""}>← Anterior</button><button class="button button-light button-small" data-action="page-next" ${state.page >= pages - 1 ? "disabled" : ""}>Próxima →</button></div></div>
      </div>
    `;
  }

  function renderQualityView(rows, summary) {
    const status = summary.score >= 95 ? "Dados consistentes" : summary.score >= 80 ? "Alguns pontos para revisar" : "A base precisa de revisão";
    const alertCount = summary.profile.filter((field) => field.empty > 0 || field.invalid > 0 || field.variants > 0 || (field.formats?.length > 1 && field.type !== "Texto")).length;
    const colors = ["#247773","#d5a22e","#b44832","#77617e","#6c8ca1","#a87358"];
    const rowUnit = rows.length === 1 ? "linha" : "linhas";
    const columnUnit = state.active.columns.length === 1 ? "coluna" : "colunas";
    const metrics = [
      ["Células analisadas", formatInt(summary.totalCells), `${formatInt(rows.length)} ${rowUnit} · ${formatInt(state.active.columns.length)} ${columnUnit}`, "forest"],
      ["Preenchimento", `${summary.fillRate}%`, `${formatInt(summary.filledCells)} ${summary.filledCells === 1 ? "célula preenchida" : "células preenchidas"}`, "lime"],
      ["Células em branco", formatInt(summary.empty), `${summary.totalCells ? Math.round(summary.empty / summary.totalCells * 100) : 0}% do total`, "coral"],
      ["Fora do formato", formatInt(summary.invalid), "em colunas com formato definido", "amber"],
      ["Campos para revisar", formatInt(alertCount), `de ${formatInt(state.active.columns.length)} ${columnUnit}`, "petrol"],
      ["Formatos mistos", formatInt(summary.mixedFormats), "colunas com mais de um padrão", "lavender"],
      ["Variações de escrita", formatInt(summary.variants), "diferenças de maiúsculas ou minúsculas", "coral-soft"],
      ["Linhas duplicadas", formatInt(summary.duplicate), "repetidas após a primeira ocorrência", "forest-soft"]
    ];
    return `
      <div class="summary-band">
        <div class="summary-panel"><div class="score-ring" style="--score:${summary.score}"><strong>${summary.score}%</strong></div><div class="summary-copy"><span class="quality-summary-label">ÍNDICE ESTIMADO</span><strong>${status}</strong><p>Estimativa local com base em preenchimento, formato e linhas duplicadas. Os indicadores acompanham as linhas incluídas nos filtros atuais.</p></div></div>
        <div class="quality-overview-grid">${metrics.map(([label, value, note, tone]) => `<article class="quality-overview-card tone-${tone}"><span>${label}</span><strong>${value}</strong><small>${note}</small></article>`).join("")}</div>
      </div>
      <div class="section-head"><div><h2>Indicadores por coluna</h2><p class="muted">Preenchimento, valores únicos, repetições, formatos e exemplos.</p></div><button class="button button-light button-small" data-action="export-report">↗ Relatório</button></div>
      <div class="quality-grid">${summary.profile.map((field, index) => {
        const complete = rows.length ? Math.round((rows.length - field.empty) / rows.length * 100) : 0;
        const nonEmpty = Math.max(0, rows.length - field.empty);
        const emptyRate = rows.length ? Math.round(field.empty / rows.length * 100) : 0;
        const uniqueRate = nonEmpty ? Math.round(field.unique / nonEmpty * 100) : 0;
        const repeatRate = nonEmpty ? Math.round(field.repeated / nonEmpty * 100) : 0;
        const validatesFormat = !["Texto", "Vazio"].includes(field.type);
        const invalidRate = validatesFormat && nonEmpty ? Math.round(field.invalid / nonEmpty * 100) : 0;
        const mixedFormat = field.formats?.length > 1 && field.type !== "Texto";
        const issue = field.empty > 0 || field.invalid > 0 || field.variants > 0 || mixedFormat;
        const findings = [];
        if (field.empty) findings.push({ text: field.empty === 1 ? "1 célula em branco" : `${formatInt(field.empty)} células em branco`, good: false });
        if (field.invalid) findings.push({ text: field.invalid === 1 ? "1 valor fora do formato" : `${formatInt(field.invalid)} valores fora do formato`, good: false });
        if (field.variants) findings.push({ text: field.variants === 1 ? "1 variação de escrita" : `${formatInt(field.variants)} variações de escrita`, good: false });
        if (mixedFormat) findings.push({ text: `${formatInt(field.formats.length)} formatos de ${field.type.toLocaleLowerCase("pt-BR")}`, good: false });
        if (!findings.length) findings.push({ text: "Nenhuma divergência encontrada", good: true });
        return `<article class="quality-card" style="--accent:${colors[index % colors.length]};--meter-color:${issue ? "var(--terracotta)" : "var(--petrol)"}">
          <div class="quality-head"><strong>${escapeHtml(field.name)}</strong><span class="type-tag">${escapeHtml(field.type)}</span></div>
          <div class="quality-type"><span class="type-icon">${escapeHtml(field.icon)}</span><span>${complete}% preenchido</span></div>
          <div class="quality-meter"><i style="width:${complete}%"></i></div>
          <div class="quality-stats"><div><small>Em branco</small><b>${formatInt(field.empty)}</b><span>${emptyRate}% das linhas</span></div><div><small>Valores únicos</small><b>${formatInt(field.unique)}</b><span>${uniqueRate}% dos preenchidos</span></div><div><small>Repetições</small><b>${formatInt(field.repeated)}</b><span>${repeatRate}% dos preenchidos</span></div><div><small>Fora do formato</small><b>${validatesFormat ? formatInt(field.invalid) : "—"}</b><span>${validatesFormat ? `${invalidRate}% dos preenchidos` : "sem regra de formato"}</span></div></div>
          <div class="sample-values">${field.examples.length ? field.examples.map((value) => `<span class="sample-value" title="${escapeHtml(value)}">${escapeHtml(value)}</span>`).join("") : `<span class="sample-value">sem exemplos</span>`}</div>
          <div class="quality-findings">${findings.map((finding) => `<span class="quality-warning ${finding.good ? "good" : ""}">${finding.text}</span>`).join("")}</div>
        </article>`;
      }).join("")}</div>
    `;
  }

  function renderAnalysisView(rows, summary) {
    const columns = state.active.columns;
    const selected = state.selectedColumns.filter((name) => columns.includes(name));
    const choices = selected.length ? selected : columns;
    const numeric = choices.filter((column) => ["Numérico", "Moeda"].includes(inferColumn(rows, column).type));
    const x = choices.includes(state.chart.x) ? state.chart.x : choices[0] || columns[0] || "";
    const y = numeric.includes(state.chart.y) ? state.chart.y : "__count";
    const chartData = buildChartData(rows, x, y, state.chart.operation);
    return `
      <div class="analysis-layout">
        <aside class="analysis-options"><div class="eyebrow">LEITURA VISUAL</div><h3>Monte sua análise</h3><p>Escolha os campos e explore as relações. Clique em uma marca do gráfico para filtrar a base.</p>
          <div class="form-row"><label for="chart-x">Agrupar por</label><select id="chart-x">${choices.map((column) => `<option value="${escapeHtml(column)}" ${column === x ? "selected" : ""}>${escapeHtml(column)}</option>`).join("")}</select></div>
          <div class="form-row"><label for="chart-y">Valor</label><select id="chart-y"><option value="__count" ${y === "__count" ? "selected" : ""}>Contagem de linhas</option>${numeric.map((column) => `<option value="${escapeHtml(column)}" ${column === y ? "selected" : ""}>${escapeHtml(column)}</option>`).join("")}</select></div>
          ${y !== "__count" ? `<div class="form-row"><label for="chart-operation">Cálculo</label><select id="chart-operation"><option value="sum" ${state.chart.operation === "sum" ? "selected" : ""}>Soma</option><option value="avg" ${state.chart.operation === "avg" ? "selected" : ""}>Média</option></select></div>` : ""}
          <div class="form-row"><label for="chart-type">Visualização</label><select id="chart-type"><option value="bar" ${state.chart.type === "bar" ? "selected" : ""}>Colunas</option><option value="line" ${state.chart.type === "line" ? "selected" : ""}>Linha</option><option value="donut" ${state.chart.type === "donut" ? "selected" : ""}>Rosca</option></select></div>
          <div class="form-hint">${formatInt(rows.length)} linha(s) nos filtros atuais · ${formatInt(chartData.length)} grupo(s) disponíveis.</div>
        </aside>
        <section class="chart-panel"><div class="chart-head"><div><h3>${escapeHtml(state.chart.operation === "avg" && y !== "__count" ? "Média" : y === "__count" ? "Registros" : "Soma")} por ${escapeHtml(x)}</h3><p>Valores recalculados conforme a seleção atual.</p></div><span class="meta-pill">${state.chart.type === "donut" ? "Distribuição" : state.chart.type === "line" ? "Tendência" : "Comparação"}</span></div>
          <div class="chart-wrap">${renderChartSvg(chartData, state.chart.type, y === "__count")}</div>
          <div class="chart-legend">${chartData.slice(0, 8).map((item, index) => `<span class="legend-item"><i style="--color:${chartColor(index)}"></i>${escapeHtml(item.label)} <b>${y === "__count" ? formatInt(item.value) : new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 }).format(item.value)}</b></span>`).join("")}</div>
          <div class="chart-note">${chartData.length > 8 ? `Exibindo os 8 principais grupos de ${formatInt(chartData.length)}.` : "Toque em um segmento para aplicar esse valor como filtro."}</div>
        </section>
      </div>
      <div class="section-head" style="margin-top:19px"><div><h2>Resumo desta seleção</h2><p class="muted">Métricas calculadas sobre os filtros ativos.</p></div></div>
      <div class="kpi-grid"><div class="kpi-card"><div class="kpi-label">Registros considerados</div><div class="kpi-value">${formatInt(rows.length)}</div></div><div class="kpi-card"><div class="kpi-label">Categorias no gráfico</div><div class="kpi-value">${formatInt(chartData.length)}</div></div><div class="kpi-card"><div class="kpi-label">Campo numérico</div><div class="kpi-value" style="font-size:16px">${escapeHtml(y === "__count" ? "Contagem" : y)}</div></div><div class="kpi-card"><div class="kpi-label">Valor total</div><div class="kpi-value" style="font-size:20px">${new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 }).format(chartData.reduce((sum, item) => sum + item.value, 0))}</div></div></div>
    `;
  }

  function renderHistoryView() {
    const history = state.active.history;
    const canUndo = history.some((item) => Array.isArray(item.before));
    return `<div class="history-panel"><div class="history-top"><div><h2>Histórico de transformações</h2><p>As alterações abaixo se aplicam à cópia de trabalho. A fonte original continua intacta.</p></div><button class="button button-light button-small" data-action="undo" ${canUndo ? "" : "disabled"}>↶ Desfazer última</button></div>
      ${history.length ? `<div class="history-list">${history.slice().reverse().map((item, index) => `<div class="history-item"><div class="history-rail"><i>${index === 0 ? "↶" : "✓"}</i></div><div class="history-text"><strong>${escapeHtml(item.label)}</strong><span>${new Date(item.when).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })} · ${formatInt(item.beforeCount)} → ${formatInt(item.afterCount)} linhas</span></div><span class="history-count">${index === 0 ? "MAIS RECENTE" : "APLICADA"}</span></div>`).join("")}</div><p class="modal-footer-note">${canUndo ? `Até ${HISTORY_LIMIT} etapas recentes podem ser desfeitas nesta sessão.` : "Este registro veio da nuvem; as etapas foram mantidas, mas as cópias necessárias para desfazer ficam neste dispositivo."}</p>` : `<div class="history-empty">Nenhuma transformação aplicada ainda. Comece limpando espaços, ajustando formatos ou removendo duplicados.</div>`}
    </div>`;
  }

  function buildChartData(rows, xColumn, yColumn, operation) {
    const groups = new Map();
    for (const row of rows) {
      const label = String(row[xColumn] ?? "").trim() || "(vazio)";
      if (!groups.has(label)) groups.set(label, { count: 0, total: 0 });
      const item = groups.get(label); item.count += 1;
      if (yColumn !== "__count") { const number = parseNumber(row[yColumn])?.value; if (number != null) item.total += number; }
    }
    const result = [...groups.entries()].map(([label, group]) => ({ label, value: yColumn === "__count" ? group.count : operation === "avg" ? (group.count ? group.total / group.count : 0) : group.total, count: group.count }));
    if (state.chart.type !== "line") result.sort((a,b) => b.value - a.value);
    return result.slice(0, 24);
  }

  function chartColor(index) {
    return ["#247773","#b44832","#d5a22e","#77617e","#537a91","#c4755e","#86a28f","#6c647b"][index % 8];
  }

  function renderChartSvg(data, type, countMode) {
    if (!data.length) return `<div class="workspace-empty"><b>Sem dados para desenhar</b><p>Limpe os filtros ou selecione outro campo.</p></div>`;
    const width = 760, height = 270;
    const max = Math.max(1, ...data.map((item) => item.value));
    const top = 19, bottom = 47, left = 39, right = 12, plotH = height - top - bottom, plotW = width - left - right;
    const tick = (value) => countMode ? formatInt(value) : new Intl.NumberFormat("pt-BR", { notation: value >= 10000 ? "compact" : "standard", maximumFractionDigits: 1 }).format(value);
    const grid = [0, .25, .5, .75, 1].map((part) => { const y = top + plotH * part; const value = max * (1 - part); return `<line x1="${left}" y1="${y}" x2="${width-right}" y2="${y}" stroke="#e9edef" stroke-dasharray="3 5"/><text x="${left-7}" y="${y+3}" text-anchor="end" fill="#9aa2a5" font-size="9" font-family="IBM Plex Mono, monospace">${tick(value)}</text>`; }).join("");
    if (type === "donut") {
      const cx = 380, cy = 125, radius = 91, inner = 53, total = data.reduce((sum,item)=>sum+Math.max(0,item.value),0) || 1;
      let angle = -Math.PI/2;
      const arcs = data.slice(0,8).map((item,index) => {
        const fraction = Math.max(0,item.value) / total; const next=angle+fraction*Math.PI*2; const large=fraction>.5?1:0;
        const x1=cx+radius*Math.cos(angle),y1=cy+radius*Math.sin(angle),x2=cx+radius*Math.cos(next),y2=cy+radius*Math.sin(next);
        const ix2=cx+inner*Math.cos(next),iy2=cy+inner*Math.sin(next),ix1=cx+inner*Math.cos(angle),iy1=cy+inner*Math.sin(angle);
        const path=`M ${x1} ${y1} A ${radius} ${radius} 0 ${large} 1 ${x2} ${y2} L ${ix2} ${iy2} A ${inner} ${inner} 0 ${large} 0 ${ix1} ${iy1} Z`;
        const start=angle; angle=next;
        return `<path class="chart-clickable" data-label="${escapeHtml(item.label)}" d="${path}" fill="${chartColor(index)}" stroke="#fff" stroke-width="2"><title>${escapeHtml(item.label)} · ${tick(item.value)}</title></path>`;
      }).join("");
      const center=`<text x="${cx}" y="${cy-2}" text-anchor="middle" fill="#28272a" font-size="21" font-weight="600" font-family="Sora, sans-serif">${formatInt(data.length)}</text><text x="${cx}" y="${cy+16}" text-anchor="middle" fill="#8d9699" font-size="9" font-family="IBM Plex Mono, monospace">GRUPOS</text>`;
      return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Gráfico de rosca com ${data.length} grupos">${arcs}${center}</svg>`;
    }
    if (type === "line") {
      const step=plotW/Math.max(1,data.length-1); const points=data.map((item,index)=>({x:left+index*step,y:top+plotH-(item.value/max)*plotH,item,index}));
      const d=points.map((point,index)=>`${index?"L":"M"} ${point.x} ${point.y}`).join(" ");
      const line=`<path d="${d}" fill="none" stroke="#247773" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`;
      const marks=points.map((point)=>`<circle class="chart-clickable" data-label="${escapeHtml(point.item.label)}" cx="${point.x}" cy="${point.y}" r="5" fill="#b44832" stroke="#fff" stroke-width="2"><title>${escapeHtml(point.item.label)} · ${tick(point.item.value)}</title></circle><text x="${point.x}" y="${Math.min(height-8,point.y+19)}" text-anchor="middle" fill="#879195" font-size="8">${escapeHtml(point.item.label.slice(0,10))}</text>`).join("");
      return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Gráfico de linha por ${escapeHtml(state.chart.x)}">${grid}${line}${marks}</svg>`;
    }
    const step=plotW/data.length, barW=Math.min(48,step*.58);
    const bars=data.map((item,index)=>{const x=left+index*step+(step-barW)/2;const barH=(item.value/max)*plotH;const y=top+plotH-barH;return `<g class="chart-clickable" data-label="${escapeHtml(item.label)}"><rect x="${x}" y="${y}" width="${barW}" height="${barH}" rx="5" fill="${chartColor(index)}" opacity=".9"><title>${escapeHtml(item.label)} · ${tick(item.value)}</title></rect><text x="${x+barW/2}" y="${Math.max(12,y-5)}" text-anchor="middle" fill="#6e787c" font-size="9" font-family="IBM Plex Mono, monospace">${tick(item.value)}</text><text x="${x+barW/2}" y="${height-17}" text-anchor="middle" fill="#818b8f" font-size="8">${escapeHtml(item.label.slice(0,12))}</text></g>`;}).join("");
    return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Gráfico de colunas por ${escapeHtml(state.chart.x)}">${grid}${bars}</svg>`;
  }

  function filteredRows() {
    const active = state.active;
    if (!active) return [];
    const search = normalizeText(state.filters.search);
    return active.rows.filter((row) => {
      if (search && !active.columns.some((column) => normalizeText(row[column]).includes(search))) return false;
      if (state.filters.column && state.filters.value) {
        const value = String(row[state.filters.column] ?? "").trim();
        if (state.filters.value === "__EMPTY__") { if (value) return false; }
        else if (value !== state.filters.value) return false;
      }
      return true;
    });
  }

  function chooseDefaultChart(rows, columns) {
    const profiles = profileColumns(rows, columns);
    const categorical = profiles.filter((profile) => profile.type === "Texto" && profile.unique > 1 && profile.unique <= 12 && !/^(id|sku|pedido|reserva)/i.test(profile.name));
    const numeric = profiles.find((profile) => ["Numérico", "Moeda"].includes(profile.type));
    return { x: categorical[0]?.name || columns[0] || "", y: numeric?.name || "__count", type: "bar", operation: "sum" };
  }

  function cleanRowsFromDataset(rows, columns) {
    return rows.map((row) => Object.fromEntries(columns.map((column) => [column, String(row?.[column] ?? "")])));
  }

  function openWorkspace(dataset, options = {}) {
    const rows = cleanRowsFromDataset(dataset.rows || [], dataset.columns || Object.keys(dataset.rows?.[0] || {}));
    const columns = (dataset.columns || Object.keys(rows[0] || {})).slice();
    state.active = {
      name: dataset.name,
      source: dataset.source || "demo",
      sourceLabel: dataset.sourceLabel || (dataset.source === "csv" ? dataset.fileName : "Base de exemplo"),
      fileName: dataset.fileName || "",
      columns,
      originalRows: cloneRows(rows),
      rows: cloneRows(rows),
      history: [],
      createdAt: new Date().toISOString(),
      originalCount: rows.length
    };
    state.filters = { search: "", column: "", value: "" };
    state.selectedColumns = columns.slice();
    state.chart = chooseDefaultChart(rows, columns);
    state.view = "data";
    state.page = 0;
    state.activeSaved = false;
    state.activeCloudId = "";
    render();
    scheduleSave();
    content.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function loadDemo(slug, confirmed = false) {
    const item = state.demos.find((dataset) => dataset.slug === slug);
    if (!item) return showToast("Essa base de exemplo não está disponível agora.", "error");
    if ((state.active || state.recent?.active) && !confirmed) {
      modalHost.innerHTML = `<div class="modal-backdrop" data-action="dismiss-modal"><section class="modal confirm-modal" role="dialog" aria-modal="true" aria-labelledby="replace-demo-title"><div class="modal-head"><div><div class="eyebrow">TRABALHO SALVO NESTE DISPOSITIVO</div><h2 id="replace-demo-title">Abrir outra base?</h2><p>Seu trabalho atual será substituído nesta sessão do navegador.</p></div><button class="icon-close" data-action="close-modal" aria-label="Fechar aviso">×</button></div><div class="modal-body"><p class="replace-demo-copy">A base “${escapeHtml(item.name)}” vai ocupar o espaço de trabalho atual. Se quiser continuar com seus dados, escolha voltar ao trabalho.</p><div class="preview-actions"><span class="modal-footer-note">Os arquivos não são enviados. A troca acontece apenas neste navegador.</span><div><button class="button button-light" data-action="close-modal">Voltar ao trabalho</button><button class="button button-primary" data-action="confirm-demo-replace" data-slug="${escapeHtml(slug)}">Carregar base →</button></div></div></div></section></div>`;
      $(".modal-backdrop", modalHost)?.addEventListener("click", (event) => { if (event.target.classList.contains("modal-backdrop")) closeModal(); });
      $("[data-action='confirm-demo-replace']", modalHost)?.focus();
      return;
    }
    const columns = item.columns?.length ? item.columns : Object.keys(item.rows?.[0] || {});
    openWorkspace({ ...item, columns, source: "demo", sourceLabel: "Base de exemplo" });
    showToast(`Base “${item.name}” carregada. Faça ajustes sem alterar a original.`);
  }

  function setView(view) {
    if (!state.active) return;
    state.view = view;
    state.page = 0;
    render();
    scheduleSave();
  }

  async function leaveWorkspace() {
    if (!state.active) return;
    await persistWorkspace(false);
    state.recent = { ...(state.recent || {}), active: state.active, isActive: false };
    state.active = null;
    state.view = "bases";
    render();
    content.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function resumeWorkspace() {
    const record = state.recent || await readSavedWorkspace();
    if (!record?.active) return showToast("Não há um trabalho salvo neste navegador.", "error");
    state.active = record.active;
    state.activeCloudId = record.cloudId || "";
    state.activeCloudOwnerId = record.cloudOwnerId || "";
    state.view = record.ui?.view && record.ui.view !== "bases" ? record.ui.view : "data";
    state.filters = record.ui?.filters || { search: "", column: "", value: "" };
    state.selectedColumns = record.ui?.selectedColumns?.length ? record.ui.selectedColumns : record.active.columns.slice();
    state.chart = record.ui?.chart || chooseDefaultChart(record.active.rows, record.active.columns);
    state.page = 0;
    render();
    showToast("Trabalho retomado do armazenamento local.");
  }

  async function loadDemoCatalog() {
    try {
      const response = await fetch(`${API_BASE}/api/datasets`, { method: "GET", mode: "cors", cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      if (!Array.isArray(payload.items)) throw new Error("Resposta sem catálogo");
      state.demos = payload.items.map((item) => ({ ...item, columns: Object.keys(item.rows?.[0] || {}) }));
      state.demosError = false;
    } catch (error) {
      state.demos = [];
      state.demosError = true;
    }
    const requestedDemo = new URLSearchParams(window.location.search).get("demo");
    if (requestedDemo && state.demos.some((dataset) => dataset.slug === requestedDemo)) {
      loadDemo(requestedDemo);
    } else if (!state.active) renderHome();
  }

  function makePreviewTable(columns, rows) {
    return `<div class="preview-table"><table><thead><tr><th>#</th>${columns.map((column) => `<th>${escapeHtml(column)}</th>`).join("")}</tr></thead><tbody>${rows.slice(0, 8).map((row, index) => `<tr><td>${index + 1}</td>${columns.map((column) => `<td title="${escapeHtml(row[column])}">${escapeHtml(row[column] || "—")}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  }

  function showPreview(preview) {
    state.preview = preview;
    const isError = Boolean(preview.error);
    const warnings = preview.warnings || [];
    const message = isError ? `<div class="validation-message">${escapeHtml(preview.error)}</div>` : warnings.length ? `<div class="validation-message">${warnings.slice(0, 5).map(escapeHtml).join("<br>")}${warnings.length > 5 ? `<br>Mais ${warnings.length - 5} aviso(s).` : ""}</div>` : `<div class="validation-message good">Cabeçalho, separador e estrutura detectados. Nenhum ajuste de importação necessário.</div>`;
    modalHost.innerHTML = `<div class="modal-backdrop" data-action="dismiss-modal"><section class="modal" role="dialog" aria-modal="true" aria-labelledby="preview-title"><div class="modal-head"><div><div class="eyebrow">CONFERÊNCIA LOCAL</div><h2 id="preview-title">Prévia do arquivo</h2><p>${escapeHtml(preview.fileName || "Arquivo CSV")}</p></div><button class="icon-close" data-action="close-modal" aria-label="Fechar prévia">×</button></div><div class="modal-body">
      ${preview.size != null ? `<div class="preview-facts"><span class="preview-fact">Tamanho<b>${formatBytes(preview.size)}</b></span>${!isError ? `<span class="preview-fact">Separador<b>${escapeHtml(delimiterLabel(preview.delimiter))}</b></span><span class="preview-fact">Colunas<b>${formatInt(preview.columns.length)}</b></span><span class="preview-fact">Linhas<b>${formatInt(preview.rows.length)}</b></span>` : ""}</div>` : ""}
      ${message}${!isError ? makePreviewTable(preview.columns, preview.rows) : ""}
      <div class="preview-actions"><span class="modal-footer-note">O arquivo será lido neste navegador. O original não será alterado.</span><div><button class="button button-light" data-action="close-modal">Cancelar</button><button class="button button-primary" data-action="confirm-import" ${isError ? "disabled" : ""}>Usar esta base →</button></div></div>
    </div></section></div>`;
    $(".modal-backdrop", modalHost)?.addEventListener("click", (event) => { if (event.target.classList.contains("modal-backdrop")) closeModal(); });
    $(".icon-close", modalHost)?.focus();
  }

  function closeModal() {
    state.preview = null;
    modalHost.innerHTML = "";
    fileInput.value = "";
  }

  async function handleFile(file) {
    if (!file) return;
    const extensionOk = /\.csv$/i.test(file.name) || ["text/csv", "application/vnd.ms-excel", "text/plain", "application/csv"].includes(file.type);
    if (!extensionOk) return showPreview({ fileName: file.name, size: file.size, error: "Esse arquivo não parece ser CSV. Escolha um arquivo com extensão .csv, salvo como texto separado por delimitadores." });
    if (file.size === 0) return showPreview({ fileName: file.name, size: 0, error: "O arquivo está vazio. Exporte uma planilha com cabeçalho e pelo menos uma linha de dados." });
    if (file.size > MAX_FILE_BYTES) return showPreview({ fileName: file.name, size: file.size, error: `O arquivo tem ${formatBytes(file.size)}. O limite do Planilume é 10 MB; reduza a base ou divida-a em arquivos menores.` });
    try {
      const raw = await file.text();
      const parsed = parseCsv(raw);
      showPreview({ ...parsed, fileName: file.name, size: file.size });
    } catch (error) {
      showPreview({ fileName: file.name, size: file.size, error: error?.message || "Não foi possível ler esse CSV. Confira a codificação e os separadores." });
    }
  }

  function confirmImport() {
    const preview = state.preview;
    if (!preview || preview.error) return;
    const title = preview.fileName.replace(/\.csv$/i, "") || "Base importada";
    closeModal();
    openWorkspace({ name: title, fileName: preview.fileName, rows: preview.rows, columns: preview.columns, source: "csv", sourceLabel: preview.fileName });
    showToast(`“${preview.fileName}” foi aberto localmente. O original permanece preservado.`);
  }

  function applyTransform(label, transform) {
    if (!state.active) return;
    const before = cloneRows(state.active.rows);
    const result = transform(cloneRows(state.active.rows), state.active.columns);
    if (!result || !result.changed) return showToast("Não havia alterações para aplicar.");
    state.active.history.push({ label, before, beforeCount: before.length, afterCount: result.rows.length, when: new Date().toISOString() });
    if (state.active.history.length > HISTORY_LIMIT) state.active.history.shift();
    state.active.rows = result.rows;
    state.page = 0;
    state.filters.value = "";
    render();
    scheduleSave();
    showToast(`${label}: ${formatInt(result.changed)} alteração(ões) aplicada(s).`);
  }

  function trimValues() {
    applyTransform("Correção de espaços extras", (rows, columns) => {
      let changed = 0;
      const output = rows.map((row) => {
        const next = { ...row };
        for (const column of columns) { const value = String(row[column] ?? ""); const trimmed = value.trim(); if (value !== trimmed) { next[column] = trimmed; changed += 1; } }
        return next;
      });
      return { rows: output, changed };
    });
  }

  function normalizeFormats() {
    applyTransform("Padronização de números, datas e respostas", (rows, columns) => {
      const types = new Map(columns.map((column) => [column, inferColumn(rows, column).type]));
      let changed = 0;
      const output = rows.map((row) => {
        const next = { ...row };
        for (const column of columns) {
          const oldValue = String(row[column] ?? "");
          if (!oldValue.trim()) continue;
          const type = types.get(column);
          let value = oldValue;
          if (["Numérico", "Moeda"].includes(type)) {
            const parsed = parseNumber(oldValue)?.value;
            if (parsed != null) value = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 8 }).format(parsed);
          } else if (type === "Data") value = parseDate(oldValue) || oldValue;
          else if (type === "Booleano") value = parseBoolean(oldValue) || oldValue;
          if (value !== oldValue) { next[column] = value; changed += 1; }
        }
        return next;
      });
      return { rows: output, changed };
    });
  }

  function removeDuplicates() {
    applyTransform("Remoção de linhas duplicadas", (rows, columns) => {
      const seen = new Set();
      const output = rows.filter((row) => {
        const key = JSON.stringify(columns.map((column) => String(row[column] ?? "")));
        if (seen.has(key)) return false;
        seen.add(key); return true;
      });
      return { rows: output, changed: rows.length - output.length };
    });
  }

  function removeInvalidRows() {
    applyTransform("Exclusão de linhas inválidas", (rows, columns) => {
      const types = new Map(columns.map((column) => [column, inferColumn(rows, column).type]));
      const valid = (row) => {
        const values = columns.map((column) => String(row[column] ?? "").trim());
        if (values.every((value) => !value)) return false;
        return columns.every((column) => {
          const value = String(row[column] ?? "").trim();
          if (!value) return true;
          const type = types.get(column);
          if (type === "Data") return Boolean(parseDate(value));
          if (["Numérico", "Moeda"].includes(type)) return Boolean(parseNumber(value));
          if (type === "Booleano") return Boolean(parseBoolean(value));
          return true;
        });
      };
      const output = rows.filter(valid);
      return { rows: output, changed: rows.length - output.length };
    });
  }

  function undoTransform() {
    if (!state.active?.history.length) return;
    const undoIndex = state.active.history.map((item) => Array.isArray(item.before)).lastIndexOf(true);
    if (undoIndex < 0) return showToast("As etapas restauradas da nuvem mantêm o registro, mas não as cópias antigas para desfazer.", "error");
    const [item] = state.active.history.splice(undoIndex, 1);
    state.active.rows = cloneRows(item.before);
    state.page = 0;
    render();
    scheduleSave();
    showToast(`Desfeito: ${item.label}.`);
  }

  function exportCleanCsv() {
    if (!state.active) return;
    const columns = state.active.columns;
    const lines = [columns.map((column) => csvEscape(column)).join(","), ...state.active.rows.map((row) => columns.map((column) => csvEscape(row[column])).join(","))];
    const filename = `${normalizeText(state.active.name).replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "planilume"}-base-limpa.csv`;
    downloadBlob(new Blob(["\uFEFF", lines.join("\r\n")], { type: "text/csv;charset=utf-8" }), filename);
    showToast("CSV da base de trabalho exportado. O arquivo original continua intacto.");
  }

  function exportReport() {
    if (!state.active) return;
    const rows = filteredRows();
    const columns = state.active.columns;
    const report = summarize(rows, columns);
    const chartData = buildChartData(rows, state.chart.x || columns[0], state.chart.y || "__count", state.chart.operation);
    const reportRows = rows.slice(0, 30);
    const issueList = report.profile.map((field) => "<tr><td>" + escapeHtml(field.name) + "</td><td>" + escapeHtml(field.type) + "</td><td>" + field.empty + "</td><td>" + field.unique + "</td><td>" + field.repeated + "</td><td>" + field.invalid + "</td><td>" + (field.formats.length > 1 ? escapeHtml(field.formats.join(" · ")) : "—") + "</td><td>" + field.variants + "</td></tr>").join("");
    const sample = reportRows.map((row) => `<tr>${columns.map((column) => `<td>${escapeHtml(row[column])}</td>`).join("")}</tr>`).join("");
    const groups = chartData.map((item) => `<li><span>${escapeHtml(item.label)}</span><b>${new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 }).format(item.value)}</b></li>`).join("");
    const date = new Date().toLocaleString("pt-BR", { dateStyle: "long", timeStyle: "short" });
    const reportCards = [
      ["Células analisadas", formatInt(report.totalCells)],
      ["Preenchimento", report.fillRate + "%"],
      ["Em branco", formatInt(report.empty)],
      ["Fora do formato", formatInt(report.invalid)],
      ["Formatos mistos", formatInt(report.mixedFormats)],
      ["Variações de escrita", formatInt(report.variants)],
      ["Linhas duplicadas", formatInt(report.duplicate)],
      ["Índice estimado", report.score + "%"]
    ].map(([label, value]) => '<div class="card"><small>' + label + '</small><b>' + value + '</b></div>').join("");
    const documentHtml = `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Relatório · ${escapeHtml(state.active.name)}</title><style>body{font:14px Arial,sans-serif;color:#28272a;background:#f0f3f5;margin:0;padding:34px}main{max-width:1100px;margin:auto;background:#fff;border-radius:16px;padding:32px;box-shadow:0 12px 32px #25323814}h1,h2{font-family:Arial,sans-serif;letter-spacing:-.04em}h1{font-size:32px;margin:4px 0 8px}h2{font-size:19px;margin:28px 0 12px}.ey{font-size:10px;letter-spacing:.16em;color:#247773;font-weight:bold}.sub{color:#778084;font-size:12px}.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:24px 0}.card{padding:15px;border:1px solid #dce1e4;border-radius:12px}.card small{color:#829094;text-transform:uppercase;font-size:9px}.card b{display:block;font-size:23px;margin-top:6px}table{width:100%;border-collapse:collapse;font-size:11px;display:block;overflow:auto}th,td{text-align:left;border-bottom:1px solid #e8ecee;padding:9px 10px;white-space:nowrap}th{background:#f3f6f6;font-size:10px;color:#657074}ul{padding:0;list-style:none;display:grid;grid-template-columns:repeat(2,1fr);gap:6px 16px}li{display:flex;justify-content:space-between;border-bottom:1px solid #edf0f1;padding:8px 0;font-size:12px}footer{margin-top:30px;padding-top:14px;border-top:1px solid #dce1e4;color:#8a9296;font-size:10px} @media(max-width:640px){body{padding:12px}main{padding:18px}.cards{grid-template-columns:repeat(2,1fr)}ul{grid-template-columns:1fr}}</style><body><main><div class="ey">PLANILUME · RELATÓRIO DE ANÁLISE</div><h1>${escapeHtml(state.active.name)}</h1><p class="sub">Gerado em ${escapeHtml(date)} · ${formatInt(rows.length)} linhas e ${formatInt(columns.length)} colunas nos filtros atuais</p><div class="cards">${reportCards}</div><h2>Resumo visual · ${escapeHtml(state.chart.x || columns[0])}</h2><ul>${groups}</ul><h2>Perfil de qualidade por campo</h2><table><thead><tr><th>Campo</th><th>Tipo provável</th><th>Em branco</th><th>Valores únicos</th><th>Repetições</th><th>Fora do formato</th><th>Formatos observados</th><th>Variações de escrita</th></tr></thead><tbody>${issueList}</tbody></table><h2>Prévia dos registros (${Math.min(30, rows.length)} de ${formatInt(rows.length)})</h2><table><thead><tr>${columns.map((column) => `<th>${escapeHtml(column)}</th>`).join("")}</tr></thead><tbody>${sample}</tbody></table><footer>Gerado localmente pelo Planilume. Bases de exemplo usam dados fictícios. Desenvolvido por LMX Soluções Digitais/Segundo Almeida.</footer></main></body></html>`;
    const filename = `${normalizeText(state.active.name).replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "planilume"}-relatorio.html`;
    downloadBlob(new Blob([documentHtml], { type: "text/html;charset=utf-8" }), filename);
    showToast("Relatório exportado em HTML, pronto para abrir ou imprimir em PDF.");
  }

  function changeFilterAndRender() {
    state.page = 0;
    render();
    scheduleSave();
  }

  function openFilePicker() { fileInput.click(); }

  function routeAction(action, element) {
    if (action === "open-auth") return openAuthModal("login");
    if (action === "account-open") return openAccountModal();
    if (action === "auth-switch") return openAuthModal(element.dataset.mode);
    if (action === "cloud-save") return saveWorkspaceToCloud();
    if (action === "cloud-refresh") return refreshCloudWorkspaces();
    if (action === "cloud-load") return loadCloudWorkspace(element.dataset.id);
    if (action === "cloud-delete") return deleteCloudWorkspace(element.dataset.id);
    if (action === "cloud-logout") return logoutCloud();
    if (action === "delete-account-start") return openDeleteAccountModal();
    if (action === "load-demo") return loadDemo(element.dataset.slug);
    if (action === "reload-demos") return loadDemoCatalog();
    if (action === "resume") return resumeWorkspace();
    if (action === "back-home") return leaveWorkspace();
    if (action === "close-modal" || action === "dismiss-modal") return closeModal();
    if (action === "confirm-demo-replace") { closeModal(); return loadDemo(element.dataset.slug, true); }
    if (action === "confirm-import") return confirmImport();
    if (action === "trim") return trimValues();
    if (action === "normalize") return normalizeFormats();
    if (action === "dedupe") return removeDuplicates();
    if (action === "remove-invalid") return removeInvalidRows();
    if (action === "undo") return undoTransform();
    if (action === "export-report") return exportReport();
    if (action === "clear-filters") {
      state.filters = { search: "", column: "", value: "" };
      return changeFilterAndRender();
    }
    if (action === "page-prev") { state.page = Math.max(0, state.page - 1); return render(); }
    if (action === "page-next") { state.page += 1; return render(); }
  }

  document.addEventListener("click", (event) => {
    const target = event.target;
    if (target.closest("#account-button")) return openAccountModal();
    if (target.closest("#top-cloud-save")) return saveWorkspaceToCloud();
    if (target.closest("#top-import") || target.closest("#choose-file")) { event.preventDefault(); return openFilePicker(); }
    if (target.closest("#drop-zone") && !target.closest("button")) return openFilePicker();
    if (target.closest("#top-undo")) return undoTransform();
    if (target.closest("#top-export")) return exportCleanCsv();
    const chartMark = target.closest(".chart-clickable");
    if (chartMark && state.active) {
      state.filters = { search: "", column: state.chart.x, value: chartMark.dataset.label === "(vazio)" ? "__EMPTY__" : chartMark.dataset.label };
      state.view = "data"; state.page = 0; render(); scheduleSave();
      showToast(`Filtro aplicado: ${state.chart.x} · ${chartMark.dataset.label}.`);
      return;
    }
    const viewButton = target.closest("[data-view]");
    if (viewButton && !viewButton.disabled) {
      const view = viewButton.dataset.view;
      if (view === "bases") leaveWorkspace(); else setView(view);
      sidebar.classList.remove("open");
      $("#menu-toggle").setAttribute("aria-expanded", "false");
      return;
    }
    const action = target.closest("[data-action]");
    if (!action) {
      if (window.innerWidth <= 720 && sidebar.classList.contains("open") && !target.closest("#sidebar") && !target.closest("#menu-toggle")) sidebar.classList.remove("open");
      return;
    }
    if (action.dataset.action === "dismiss-modal" && target !== action) return;
    return routeAction(action.dataset.action, action);
  });

  document.addEventListener("submit", (event) => {
    if (event.target.matches("#auth-form")) { event.preventDefault(); return handleAuthSubmit(event.target); }
    if (event.target.matches("#password-form")) { event.preventDefault(); return handlePasswordSubmit(event.target); }
    if (event.target.matches("#delete-account-form")) { event.preventDefault(); return handleDeleteAccountSubmit(event.target); }
  });

  document.addEventListener("change", (event) => {
    const target = event.target;
    if (target.matches("#csv-file")) return handleFile(target.files?.[0]);
    if (target.matches("#filter-column")) {
      state.filters.column = target.value;
      state.filters.value = "";
      return changeFilterAndRender();
    }
    if (target.matches("#filter-value")) { state.filters.value = target.value; return changeFilterAndRender(); }
    if (target.matches("[data-action='toggle-column']")) {
      const column = target.dataset.column;
      if (!target.checked && state.selectedColumns.length <= 1) { target.checked = true; showToast("Mantenha pelo menos um campo selecionado para a análise."); return; }
      state.selectedColumns = target.checked ? [...new Set([...state.selectedColumns, column])] : state.selectedColumns.filter((name) => name !== column);
      render(); scheduleSave(); return;
    }
    if (target.matches("#chart-x")) { state.chart.x = target.value; render(); scheduleSave(); return; }
    if (target.matches("#chart-y")) { state.chart.y = target.value; render(); scheduleSave(); return; }
    if (target.matches("#chart-operation")) { state.chart.operation = target.value; render(); scheduleSave(); return; }
    if (target.matches("#chart-type")) { state.chart.type = target.value; render(); scheduleSave(); return; }
  });

  let searchTimer;
  document.addEventListener("input", (event) => {
    const target = event.target;
    if (!target.matches("#search-filter")) return;
    const cursor = target.selectionStart;
    state.filters.search = target.value;
    state.page = 0;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      render();
      const replacement = $("#search-filter");
      replacement?.focus();
      try { replacement?.setSelectionRange(cursor, cursor); } catch {}
      scheduleSave();
    }, 120);
  });

  content.addEventListener("dragover", (event) => {
    const zone = event.target.closest("#drop-zone");
    if (!zone) return;
    event.preventDefault(); zone.classList.add("dragging");
  });
  content.addEventListener("dragleave", (event) => {
    const zone = event.target.closest("#drop-zone");
    if (zone && !zone.contains(event.relatedTarget)) zone.classList.remove("dragging");
  });
  content.addEventListener("drop", (event) => {
    const zone = event.target.closest("#drop-zone");
    if (!zone) return;
    event.preventDefault(); zone.classList.remove("dragging");
    handleFile(event.dataTransfer?.files?.[0]);
  });
  content.addEventListener("keydown", (event) => {
    const card = event.target.closest(".demo-card");
    if (card && ["Enter", " "].includes(event.key)) { event.preventDefault(); loadDemo(card.dataset.slug); }
    else if (event.target.closest("#drop-zone") && ["Enter", " "].includes(event.key)) { event.preventDefault(); openFilePicker(); }
  });

  $("#menu-toggle").addEventListener("click", () => {
    const opening = !sidebar.classList.contains("open");
    sidebar.classList.toggle("open", opening);
    $("#menu-toggle").setAttribute("aria-expanded", String(opening));
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && modalHost.innerHTML) closeModal();
  });

  async function init() {
    render();
    try {
      const record = await readSavedWorkspace();
      if (record?.active) {
        state.recent = record;
        if (record.isActive) {
          state.active = record.active;
          state.activeCloudId = record.cloudId || "";
          state.activeCloudOwnerId = record.cloudOwnerId || "";
          state.view = record.ui?.view && record.ui.view !== "bases" ? record.ui.view : "data";
          state.filters = record.ui?.filters || { search: "", column: "", value: "" };
          state.selectedColumns = record.ui?.selectedColumns?.length ? record.ui.selectedColumns : record.active.columns.slice();
          state.chart = record.ui?.chart || chooseDefaultChart(record.active.rows, record.active.columns);
          state.activeSaved = true;
          setSaveStatus("saved", "Trabalho recuperado localmente");
        }
      }
    } catch (error) {
      setSaveStatus("error", "Salvamento local indisponível");
      showToast("O armazenamento local não pôde ser aberto. A importação continuará funcionando enquanto esta aba estiver aberta.", "error");
    }
    render();
    loadDemoCatalog();
    connectCloudSession();
  }

  init();
})();
