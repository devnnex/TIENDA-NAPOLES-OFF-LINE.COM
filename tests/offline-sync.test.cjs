const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { performance } = require("node:perf_hooks");
const { webcrypto } = require("node:crypto");

const records = new Map();
let remoteFetch = async () => new Response("[]", { status: 200 });

const requestFor = (transaction, action) => {
  const request = {};
  queueMicrotask(() => {
    try {
      request.result = action();
      request.onsuccess?.({ target: request });
      queueMicrotask(() => transaction.oncomplete?.());
    } catch (error) {
      request.error = error;
      request.onerror?.({ target: request });
      transaction.onerror?.({ target: transaction });
    }
  });
  return request;
};

const database = {
  objectStoreNames: { contains: () => true },
  createObjectStore: () => undefined,
  close: () => undefined,
  transaction: () => {
    const transaction = {};
    transaction.objectStore = () => ({
      put: (value) => requestFor(transaction, () => {
        records.set(value.id, structuredClone(value));
        return value.id;
      }),
      get: id => requestFor(transaction, () => structuredClone(records.get(id))),
      getAll: () => requestFor(transaction, () => [...records.values()].map((value) => structuredClone(value))),
      delete: (id) => requestFor(transaction, () => records.delete(id))
    });
    return transaction;
  }
};

const indexedDB = {
  open: () => {
    const request = { result: database };
    queueMicrotask(() => request.onsuccess?.({ target: request }));
    return request;
  }
};

const listeners = new Map();
const confirmedMessages = [];
const self = {
  location: { origin: "http://127.0.0.1:8765", hostname: "127.0.0.1" },
  registration: { sync: { register: async () => undefined } },
  clients: { matchAll: async () => [{ postMessage: (message) => confirmedMessages.push(message) }] },
  skipWaiting: async () => undefined,
  addEventListener: (name, listener) => listeners.set(name, listener)
};

const cache = { addAll: async () => undefined, match: async () => undefined, put: async () => undefined };
const caches = { open: async () => cache, keys: async () => [], delete: async () => true };
const context = vm.createContext({
  AbortController,
  Headers,
  Request,
  Response,
  URL,
  caches,
  clearTimeout,
  console,
  crypto: webcrypto,
  fetch: (input, init) => remoteFetch(new Request(input, init)),
  indexedDB,
  performance,
  queueMicrotask,
  self,
  setTimeout,
  structuredClone
});

const workerPath = path.join(__dirname, "..", "service-worker.js");
const workerSource = fs.readFileSync(workerPath, "utf8");
vm.runInContext(`${workerSource}\n;globalThis.__syncTest = {
  directSupabaseRequest, flushQueue, retryMatchedClosure, isQueueableRpc, isRestMutation, writesAreRelated,
  listEntries, networkFirst, normalizeStoredEntry, putEntry, queuedResponse,
  recoverInterruptedEntries, refreshQueuedSessionItemAuth, refreshQueuedTableSessionAuth, serializeRequest,
  syncStatusSnapshot, verifyRestMutation, verifySettledTableSessionPatch
};`, context, { filename: workerPath });

const api = context.__syncTest;
const endpoint = (table, query = "") => `https://example.supabase.co/rest/v1/${table}${query}`;
const request = (table, method, body, query = "") => new Request(endpoint(table, query), {
  method,
  headers: {
    accept: "application/vnd.pgrst.object+json",
    apikey: "test",
    "content-type": "application/json"
  },
  body: body === undefined ? undefined : JSON.stringify(body)
});
const pendingEntry = (overrides = {}) => ({
  id: webcrypto.randomUUID(),
  operationId: webcrypto.randomUUID(),
  source: "supabase",
  entity: "menu_items",
  recordId: "row-1",
  recordIds: ["row-1"],
  operationType: "POST",
  url: endpoint("menu_items"),
  method: "POST",
  headers: [["content-type", "application/json"]],
  body: JSON.stringify({ id: "row-1", name: "Uno" }),
  payload: { id: "row-1", name: "Uno" },
  createdAt: new Date().toISOString(),
  createdOrder: performance.timeOrigin + performance.now(),
  attempts: 0,
  status: "pending",
  nextAttemptAt: 0,
  lastError: "",
  ...overrides
});

const reset = () => {
  records.clear();
  vm.runInContext("archiveReadConfig = null; scopedAdminReaders.clear()", context);
  remoteFetch = async () => new Response("[]", { status: 200 });
};

const tests = [];
const test = (name, run) => tests.push({ name, run });

test("01 conserva el UUID de un CREATE local", async () => {
  const entry = await api.serializeRequest(request("menu_items", "POST", { id: "fixed-id", name: "Producto" }));
  assert.equal(entry.recordId, "fixed-id");
  assert.equal(JSON.parse(entry.body).id, "fixed-id");
});

test("02 asigna UUID estables a un INSERT por lote", async () => {
  const entry = await api.serializeRequest(request("session_items", "POST", [{ item_name: "A" }, { item_name: "B" }]));
  const body = JSON.parse(entry.body);
  assert.equal(entry.recordIds.length, 2);
  assert.deepEqual(Array.from(entry.recordIds), body.map((row) => row.id));
  assert.notEqual(body[0].id, body[1].id);
});

test("03 responde localmente con la misma identidad", async () => {
  const entry = await api.serializeRequest(request("menu_items", "POST", { id: "local-id", name: "Producto" }));
  const response = api.queuedResponse(entry);
  const row = await response.json();
  assert.equal(row.id, "local-id");
  assert.equal(row._offline_pending, true);
});

test("04 conserva el pendiente cuando la red falla", async () => {
  const entry = pendingEntry();
  await api.putEntry(entry);
  remoteFetch = async () => { throw new TypeError("offline"); };
  await api.flushQueue(true);
  const stored = (await api.listEntries())[0];
  assert.equal(stored.status, "pending");
  assert.equal(stored.attempts, 1);
});

test("05 procesa la cola en orden FIFO", async () => {
  const sent = [];
  for (let index = 0; index < 3; index += 1) {
    await api.putEntry(pendingEntry({ id: `op-${index}`, recordId: `row-${index}`, recordIds: [`row-${index}`], url: endpoint("menu_items", `?order=${index}`), createdOrder: index + 1 }));
  }
  remoteFetch = async (input) => {
    sent.push(new URL(input.url || input).searchParams.get("order"));
    return new Response("[]", { status: 201 });
  };
  await api.flushQueue(true);
  assert.deepEqual(sent, ["0", "1", "2"]);
});

test("06 confirma un CREATE reintentado que ya existe", async () => {
  const entry = pendingEntry();
  await api.putEntry(entry);
  remoteFetch = async (input) => input.method === "GET"
    ? new Response(JSON.stringify([{ id: "row-1", name: "Uno" }]), { status: 200 })
    : new Response("conflict", { status: 409 });
  await api.flushQueue(true);
  assert.equal((await api.listEntries())[0].status, "confirmed");
});

test("07 verifica todos los IDs de un lote tras respuesta perdida", async () => {
  const payload = [{ id: "a", name: "A" }, { id: "b", name: "B" }];
  const entry = pendingEntry({ recordId: "a", recordIds: ["a", "b"], payload, body: JSON.stringify(payload) });
  await api.putEntry(entry);
  remoteFetch = async (input) => input.method === "GET"
    ? new Response(JSON.stringify(payload), { status: 200 })
    : new Response("conflict", { status: 409 });
  await api.flushQueue(true);
  assert.equal((await api.listEntries())[0].status, "confirmed");
});

test("08 confirma DELETE si el registro ya no existe", async () => {
  const entry = pendingEntry({ method: "DELETE", operationType: "DELETE", payload: {}, body: "{}", url: endpoint("menu_items", "?id=eq.row-1") });
  await api.putEntry(entry);
  remoteFetch = async (input) => input.method === "GET"
    ? new Response("[]", { status: 200 })
    : new Response("conflict", { status: 409 });
  await api.flushQueue(true);
  assert.equal((await api.listEntries())[0].status, "confirmed");
});

test("09 retiene como conflicto una versión remota distinta", async () => {
  const entry = pendingEntry();
  await api.putEntry(entry);
  remoteFetch = async (input) => input.method === "GET"
    ? new Response(JSON.stringify([{ id: "row-1", name: "Mas nuevo" }]), { status: 200 })
    : new Response("conflict", { status: 409 });
  await api.flushQueue(true);
  assert.equal((await api.listEntries())[0].status, "conflict");
});

test("10 recupera operaciones syncing después de reabrir", async () => {
  await api.putEntry(pendingEntry({ status: "syncing" }));
  await api.recoverInterruptedEntries();
  assert.equal((await api.listEntries())[0].status, "pending");
});

test("11 bloquea reconciliación remota mientras hay cambios locales relacionados", async () => {
  await api.putEntry(pendingEntry({ entity: "table_sessions" }));
  const rpc = new Request("https://example.supabase.co/rest/v1/rpc/get_admin_snapshot", { method: "POST", body: "{}" });
  const response = await api.directSupabaseRequest(rpc, new URL(rpc.url));
  assert.equal(response.status, 503);
});

test("12 no encola RPC de lectura ni autenticación", async () => {
  const rpc = new Request("https://example.supabase.co/rest/v1/rpc/get_current_user", { method: "POST", body: "{}" });
  assert.equal(api.isQueueableRpc(rpc, new URL(rpc.url)), false);
  const tableZones = new Request("https://example.supabase.co/rest/v1/rpc/save_table_zones", { method: "POST", body: JSON.stringify({ outdoor_table_ids: [] }) });
  assert.equal(api.isQueueableRpc(tableZones, new URL(tableZones.url)), true);
});

test("13 adapta la respuesta local de RPC idempotente", async () => {
  const rpc = new Request("https://example.supabase.co/rest/v1/rpc/send_chat_message", {
    method: "POST",
    body: JSON.stringify({ p_message_id: "message-1", p_session_id: "session-1", p_body: "Hola" })
  });
  const entry = await api.serializeRequest(rpc);
  const body = await api.queuedResponse(entry).json();
  assert.equal(body.message.id, "message-1");
  assert.equal(body.message.body, "Hola");
});

test("14 deja Apps Script bajo su única cola especializada", async () => {
  const appsScript = new Request("https://script.google.com/macros/s/example/exec", { method: "POST", body: "{}" });
  assert.equal(api.isRestMutation(appsScript, new URL(appsScript.url)), false);
  assert.equal(api.isQueueableRpc(appsScript, new URL(appsScript.url)), false);
});

test("15 conserva CREATE -> UPDATE -> DELETE en ese orden", async () => {
  const sent = [];
  let remoteRow = null;
  const operations = ["POST", "PATCH", "DELETE"];
  for (let index = 0; index < operations.length; index += 1) {
    const method = operations[index];
    await api.putEntry(pendingEntry({
      id: `chain-${index}`,
      method,
      operationType: method,
      createdOrder: 100 + index,
      url: endpoint("menu_items", `?step=${index}${method === "POST" ? "" : "&id=eq.row-1"}`)
    }));
  }
  remoteFetch = async (input) => {
    if (input.method === "GET") {
      return new Response(JSON.stringify(remoteRow ? [remoteRow] : []), { status: 200 });
    }
    sent.push(input.method);
    if (input.method === "POST" || input.method === "PATCH") remoteRow = { id: "row-1", name: "Uno" };
    if (input.method === "DELETE") remoteRow = null;
    return new Response("[]", { status: 200 });
  };
  await api.flushQueue(true);
  assert.deepEqual(sent, operations);
});

test("16 fusiona una cuenta offline con la sesion remota abierta", async () => {
  const localSessionId = "11111111-1111-4111-8111-111111111111";
  const remoteSessionId = "22222222-2222-4222-8222-222222222222";
  const tableId = "33333333-3333-4333-8333-333333333333";
  const sessionEntry = await api.serializeRequest(request("table_sessions", "POST", {
    id: localSessionId,
    table_id: tableId,
    status: "open",
    sale_channel: "table",
    payer_name: "Cliente offline"
  }));
  sessionEntry.createdOrder = 1;
  sessionEntry.status = "conflict";
  const itemEntry = await api.serializeRequest(request("session_items", "POST", [{
    session_id: localSessionId,
    table_id: tableId,
    item_name: "Producto offline",
    quantity: 2,
    unit_price: 7000,
    status: "served"
  }]));
  itemEntry.createdOrder = 2;
  await api.putEntry(sessionEntry);
  await api.putEntry(itemEntry);
  let uploadedSessionId = "";
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (input.method === "POST" && url.pathname.endsWith("/table_sessions")) {
      return new Response("conflict", { status: 409 });
    }
    if (input.method === "GET" && url.pathname.endsWith("/table_sessions")) {
      if (url.searchParams.get("table_id") === `eq.${tableId}`) {
        return new Response(JSON.stringify([{ id: remoteSessionId, table_id: tableId, status: "open" }]), { status: 200 });
      }
      return new Response("[]", { status: 200 });
    }
    if (input.method === "PATCH" && url.pathname.endsWith("/table_sessions")) {
      assert.equal(url.searchParams.get("id"), `eq.${remoteSessionId}`);
      return new Response(JSON.stringify([{ id: remoteSessionId }]), { status: 200 });
    }
    if (input.method === "POST" && url.pathname.endsWith("/session_items")) {
      uploadedSessionId = JSON.parse(await input.text())[0].session_id;
      return new Response("[]", { status: 201 });
    }
    return new Response("[]", { status: 200 });
  };
  await api.flushQueue(true);
  const entries = await api.listEntries();
  assert.equal(uploadedSessionId, remoteSessionId);
  assert.equal(entries.every((entry) => entry.status === "confirmed"), true);
});

test("17 una reconexion forzada acelera la cola que ya estaba trabajando", async () => {
  await api.putEntry(pendingEntry({ id: "active-1", createdOrder: 1 }));
  await api.putEntry(pendingEntry({
    id: "delayed-2",
    recordId: "row-2",
    recordIds: ["row-2"],
    body: JSON.stringify({ id: "row-2", name: "Dos" }),
    payload: { id: "row-2", name: "Dos" },
    createdOrder: 2,
    nextAttemptAt: Date.now() + 60_000
  }));
  let releaseFirst;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  let sent = 0;
  remoteFetch = async () => {
    sent += 1;
    if (sent === 1) {
      markStarted();
      await gate;
    }
    return new Response("[]", { status: 201 });
  };
  const running = api.flushQueue(false);
  await started;
  const forced = api.flushQueue(true);
  releaseFirst();
  await Promise.all([running, forced]);
  assert.equal(sent, 2);
});

test("18 no consume tiempo de red mientras el equipo esta offline", async () => {
  await api.putEntry(pendingEntry());
  let sent = 0;
  remoteFetch = async () => {
    sent += 1;
    return new Response("[]", { status: 201 });
  };
  const messageListener = listeners.get("message");
  messageListener({ data: { type: "SET_NETWORK_STATUS", online: false }, waitUntil: () => undefined, ports: [] });
  await api.flushQueue(true);
  assert.equal(sent, 0);
  assert.equal((await api.listEntries())[0].status, "pending");
  messageListener({ data: { type: "SET_NETWORK_STATUS", online: true }, waitUntil: () => undefined, ports: [] });
  await api.flushQueue(true);
  assert.equal(sent, 1);
});

test("19 una cola de mesas no bloquea la lectura actual de marca", async () => {
  await api.putEntry(pendingEntry({ entity: "table_sessions" }));
  let reads = 0;
  remoteFetch = async () => {
    reads += 1;
    return new Response(JSON.stringify([{ accent_color: "#0033ff" }]), { status: 200 });
  };
  const response = await api.networkFirst(request("business_settings", "GET"));
  assert.equal((await response.json())[0].accent_color, "#0033ff");
  assert.equal(reads, 1);
});

test("20 una lectura remota fallida no devuelve datos antiguos de CacheStorage", async () => {
  const previousMatch = cache.match;
  cache.match = async () => new Response(JSON.stringify([{ accent_color: "#aabbcc" }]), { status: 200 });
  remoteFetch = async () => { throw new TypeError("network_error"); };
  try {
    await assert.rejects(api.networkFirst(request("business_settings", "GET")), /network_error/);
  } finally {
    cache.match = previousMatch;
  }
});

test("21 una escritura pendiente de marca protege su propia lectura", async () => {
  await api.putEntry(pendingEntry({ entity: "business_settings" }));
  let reads = 0;
  remoteFetch = async () => {
    reads += 1;
    return new Response("[]", { status: 200 });
  };
  await assert.rejects(api.networkFirst(request("business_settings", "GET")), /pending_local_writes/);
  assert.equal(reads, 0);
});

test("22 una cola de catálogo no bloquea el snapshot de mesas", async () => {
  await api.putEntry(pendingEntry({ entity: "menu_categories" }));
  const rpc = new Request("https://example.supabase.co/rest/v1/rpc/get_admin_snapshot", { method: "POST", body: "{}" });
  let reads = 0;
  remoteFetch = async () => {
    reads += 1;
    return new Response("{}", { status: 200 });
  };
  const response = await api.directSupabaseRequest(rpc, new URL(rpc.url));
  assert.equal(response.status, 200);
  assert.equal(reads, 1);
});

test("23 una cola de mesas protege el snapshot operativo", async () => {
  await api.putEntry(pendingEntry({ entity: "table_sessions" }));
  const rpc = new Request("https://example.supabase.co/rest/v1/rpc/get_admin_snapshot", { method: "POST", body: "{}" });
  let reads = 0;
  remoteFetch = async () => {
    reads += 1;
    return new Response("{}", { status: 200 });
  };
  const response = await api.directSupabaseRequest(rpc, new URL(rpc.url));
  assert.equal(response.status, 503);
  assert.equal(reads, 0);
});

const flushAsAuthenticatedApp = async (authToken, detail = {}) => {
  let task;
  let result;
  listeners.get("message")({
    data: { type: "FLUSH_OFFLINE_QUEUE", force: true, authToken, ...detail },
    waitUntil: (promise) => { task = promise; },
    ports: [{ postMessage: (message) => { result = message; } }]
  });
  await task;
  return result;
};

test("24 recupera un consumo 401 con el token nuevo sin recrear la operacion", async () => {
  const entry = pendingEntry({
    entity: "session_items",
    url: endpoint("session_items"),
    headers: [["content-type", "application/json"], ["x-app-token", "token-anterior"]],
    status: "failed",
    lastError: "401 Unauthorized"
  });
  await api.putEntry(entry);
  let sends = 0;
  remoteFetch = async (input) => {
    sends += 1;
    assert.equal(input.headers.get("x-app-token"), "token-vigente");
    assert.equal(await input.text(), entry.body);
    return new Response("[]", { status: 201 });
  };
  const response = await flushAsAuthenticatedApp("token-vigente");
  const stored = (await api.listEntries())[0];
  assert.equal(response.ok, true);
  assert.equal(sends, 1);
  assert.equal(stored.status, "confirmed");
  assert.equal(stored.operationId, entry.operationId);
  assert.equal(stored.id, entry.id);
  assert.equal(stored.body, entry.body);
});

test("25 no repite un 401 con la misma credencial rechazada", async () => {
  await api.putEntry(pendingEntry({
    entity: "session_items",
    url: endpoint("session_items"),
    headers: [["x-app-token", "token-rechazado"]],
    status: "failed",
    lastError: "401 Unauthorized"
  }));
  let sends = 0;
  remoteFetch = async () => {
    sends += 1;
    return new Response("[]", { status: 201 });
  };
  await flushAsAuthenticatedApp("token-rechazado");
  assert.equal(sends, 0);
  assert.equal((await api.listEntries())[0].status, "failed");
});

test("26 no altera conflictos ni consumos de clientes sin token de usuario", async () => {
  await api.putEntry(pendingEntry({
    id: "conflict-item",
    entity: "session_items",
    url: endpoint("session_items"),
    headers: [["x-app-token", "token-anterior"]],
    status: "conflict",
    lastError: "409 Conflict"
  }));
  await api.putEntry(pendingEntry({
    id: "table-client-item",
    entity: "session_items",
    url: endpoint("session_items"),
    headers: [["x-table-code", "mesa-1"]],
    status: "failed",
    lastError: "401 Unauthorized"
  }));
  await api.refreshQueuedSessionItemAuth("token-vigente");
  const entries = await api.listEntries();
  assert.equal(entries.find((entry) => entry.id === "conflict-item").status, "conflict");
  assert.equal(new Headers(entries.find((entry) => entry.id === "conflict-item").headers).get("x-app-token"), "token-anterior");
  assert.equal(entries.find((entry) => entry.id === "table-client-item").status, "failed");
});

test("27 actualiza un consumo pendiente antes de enviarlo", async () => {
  await api.putEntry(pendingEntry({
    entity: "session_items",
    url: endpoint("session_items"),
    headers: [["x-app-token", "token-anterior"]]
  }));
  remoteFetch = async (input) => {
    assert.equal(input.headers.get("x-app-token"), "token-vigente");
    return new Response("[]", { status: 201 });
  };
  await flushAsAuthenticatedApp("token-vigente");
  assert.equal((await api.listEntries())[0].status, "confirmed");
});

test("28 recupera el ciclo completo 401, nueva sesion y confirmacion", async () => {
  const entry = pendingEntry({
    entity: "session_items",
    url: endpoint("session_items"),
    headers: [["x-app-token", "token-anterior"]]
  });
  await api.putEntry(entry);
  const tokensSent = [];
  remoteFetch = async (input) => {
    const token = input.headers.get("x-app-token");
    tokensSent.push(token);
    return new Response("[]", { status: token === "token-vigente" ? 201 : 401 });
  };
  await api.flushQueue(true);
  assert.equal((await api.listEntries())[0].status, "failed");
  await flushAsAuthenticatedApp("token-anterior");
  assert.deepEqual(tokensSent, ["token-anterior"]);
  await flushAsAuthenticatedApp("token-vigente");
  assert.deepEqual(tokensSent, ["token-anterior", "token-vigente"]);
  assert.equal((await api.listEntries())[0].status, "confirmed");
});

const closedSessionEntry = (overrides = {}) => {
  const payload = { status: "closed", closed_at: "2026-10-05T12:00:00.000Z", subtotal: 12000, total: 12000 };
  return pendingEntry({
    entity: "table_sessions",
    recordId: "session-1",
    recordIds: ["session-1"],
    url: endpoint("table_sessions", "?id=eq.session-1&status=eq.open"),
    method: "PATCH",
    operationType: "PATCH",
    headers: [["accept", "application/vnd.pgrst.object+json"], ["apikey", "test"], ["x-app-token", "valid-token"]],
    body: JSON.stringify(payload),
    payload,
    status: "conflict",
    lastError: "406 Not Acceptable",
    ...overrides
  });
};

test("29 confirma cierre 406 si la venta ya archivo la cuenta remota", async () => {
  const entry = closedSessionEntry();
  await api.putEntry(entry);
  let patches = 0;
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/get_table_session_for_sync")) return Response.json({exists:false,session:null});
    if (url.pathname.endsWith("/rpc/get_current_user")) return new Response(JSON.stringify({ id: "boss-1" }), { status: 200 });
    if (input.method === "GET" && url.pathname.endsWith("/table_sessions")) return new Response("[]", { status: 200 });
    if (input.method === "PATCH") patches += 1;
    return new Response("{}", { status: 406 });
  };
  await flushAsAuthenticatedApp("valid-token");
  const stored = (await api.listEntries())[0];
  assert.equal(patches, 0);
  assert.equal(stored.status, "confirmed");
  assert.equal(stored.id, entry.id);
  assert.equal(stored.operationId, entry.operationId);
});

test("30 reintenta el cierre original de una cuenta abierta y conserva un rechazo persistente", async () => {
  await api.putEntry(closedSessionEntry());
  let patches = 0;
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/get_current_user")) return new Response(JSON.stringify({ id: "boss-1" }), { status: 200 });
    if (input.method === "GET") return new Response(JSON.stringify([{ id: "session-1", status: "open" }]), { status: 200 });
    if (input.method === "PATCH") patches += 1;
    return new Response("{}", { status: 406 });
  };
  await flushAsAuthenticatedApp("valid-token");
  await flushAsAuthenticatedApp("valid-token");
  assert.equal(patches, 2);
  assert.equal((await api.listEntries())[0].status, "conflict");
});

test("31 no descarta cierre 406 si la credencial ya no es valida", async () => {
  await api.putEntry(closedSessionEntry());
  remoteFetch = async (input) => new URL(input.url).pathname.endsWith("/rpc/get_current_user")
    ? new Response("{}", { status: 401 })
    : new Response("[]", { status: 200 });
  await flushAsAuthenticatedApp("valid-token");
  assert.equal((await api.listEntries())[0].status, "conflict");
});

test("32 reconcilia el 406 de un cierre que aun estaba pendiente", async () => {
  await api.putEntry(closedSessionEntry({ status: "pending", lastError: "" }));
  let patches = 0;
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/get_table_session_for_sync")) return Response.json({exists:false,session:null});
    if (url.pathname.endsWith("/rpc/get_current_user")) return new Response(JSON.stringify({ id: "boss-1" }), { status: 200 });
    if (input.method === "GET") return new Response("[]", { status: 200 });
    if (input.method === "PATCH") patches += 1;
    return new Response("{}", { status: 406 });
  };
  await api.flushQueue(true);
  assert.equal(patches, 1);
  assert.equal((await api.listEntries())[0].status, "confirmed");
});

test("33 no resuelve un 406 de importes que no representan un cierre", async () => {
  const payload = { subtotal: 12345 };
  await api.putEntry(closedSessionEntry({ payload, body: JSON.stringify(payload) }));
  let patches = 0;
  remoteFetch = async (input) => {
    if (input.method === "PATCH") patches += 1;
    return input.method === "GET"
      ? new Response("[]", { status: 200 })
      : new Response("{}", { status: 406 });
  };
  await flushAsAuthenticatedApp("valid-token");
  assert.equal(patches, 1);
  assert.equal((await api.listEntries())[0].status, "conflict");
});

test("34 confirma un cierre 406 si la cuenta ya esta cerrada con los mismos importes", async () => {
  await api.putEntry(closedSessionEntry());
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/get_current_user")) return new Response(JSON.stringify({ id: "boss-1" }), { status: 200 });
    if (input.method === "GET") return new Response(JSON.stringify([{
      id: "session-1", status: "closed", subtotal: 12000, total: 12000
    }]), { status: 200 });
    throw new Error("No se debe repetir el PATCH");
  };
  await flushAsAuthenticatedApp("valid-token");
  assert.equal((await api.listEntries())[0].status, "confirmed");
});

test("35 conserva el 406 si la cuenta cerrada tiene importes distintos", async () => {
  await api.putEntry(closedSessionEntry());
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/get_current_user")) return new Response(JSON.stringify({ id: "boss-1" }), { status: 200 });
    if (input.method === "GET") return new Response(JSON.stringify([{
      id: "session-1", status: "closed", subtotal: 12000, total: 11000
    }]), { status: 200 });
    throw new Error("No se debe repetir el PATCH");
  };
  await flushAsAuthenticatedApp("valid-token");
  assert.equal((await api.listEntries())[0].status, "conflict");
});

test("36 conserva el 406 si la creacion de esa cuenta sigue pendiente", async () => {
  const close = closedSessionEntry();
  await api.putEntry(close);
  await api.putEntry(pendingEntry({
    id: "create-session-1", entity: "table_sessions", recordId: "session-1", recordIds: ["session-1"],
    method: "POST", status: "failed", lastError: "400 Bad Request"
  }));
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/get_current_user")) return new Response(JSON.stringify({ id: "boss-1" }), { status: 200 });
    if (input.method === "GET") return new Response("[]", { status: 200 });
    return new Response("{}", { status: 400 });
  };
  await flushAsAuthenticatedApp("valid-token");
  assert.equal((await api.listEntries()).find((entry) => entry.id === close.id).status, "conflict");
});

test("37 reintenta el cierre 406 una vez con la credencial vigente", async () => {
  const entry = closedSessionEntry({ headers: [["apikey", "test"], ["x-app-token", "old-token"]] });
  await api.putEntry(entry);
  let patches = 0;
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/get_table_session_for_sync")) return Response.json({exists:false,session:null});
    assert.equal(input.headers.get("x-app-token"), "valid-token");
    if (url.pathname.endsWith("/rpc/get_current_user")) return new Response(JSON.stringify({ id: "boss-1" }), { status: 200 });
    if (input.method === "GET") return new Response("[]", { status: 200 });
    if (input.method === "PATCH") patches += 1;
    return new Response("{}", { status: 406 });
  };
  await flushAsAuthenticatedApp("valid-token");
  assert.equal(patches, 1);
  assert.equal((await api.listEntries())[0].status, "confirmed");
});

test("38 recupera una apertura de mesa 401 con la sesion vigente", async () => {
  const entry = pendingEntry({
    entity: "table_sessions", recordId: "session-1", recordIds: ["session-1"],
    url: endpoint("table_sessions"), method: "POST", status: "failed", lastError: "401 Unauthorized",
    headers: [["apikey", "test"], ["x-app-token", "expired-token"]],
    payload: { id: "session-1", status: "open" }, body: JSON.stringify({ id: "session-1", status: "open" })
  });
  await api.putEntry(entry);
  let posts = 0;
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    assert.equal(input.headers.get("x-app-token"), "valid-token");
    if (url.pathname.endsWith("/rpc/get_current_user")) return new Response(JSON.stringify({ id: "boss-1" }), { status: 200 });
    if (input.method === "POST") posts += 1;
    return new Response("[]", { status: 201 });
  };
  await flushAsAuthenticatedApp("valid-token");
  const saved = (await api.listEntries())[0];
  assert.equal(posts, 1);
  assert.equal(saved.status, "confirmed");
  assert.equal(saved.operationId, entry.operationId);
  assert.equal(saved.recordId, entry.recordId);
});

test("39 no reintenta mesa 401 si la nueva sesion tampoco valida", async () => {
  await api.putEntry(pendingEntry({
    entity: "table_sessions", url: endpoint("table_sessions"), method: "POST",
    status: "failed", lastError: "401 Unauthorized",
    headers: [["apikey", "test"], ["x-app-token", "expired-token"]]
  }));
  let posts = 0;
  remoteFetch = async (input) => {
    if (new URL(input.url).pathname.endsWith("/rpc/get_current_user")) return new Response("{}", { status: 400 });
    posts += 1;
    return new Response("[]", { status: 201 });
  };
  await flushAsAuthenticatedApp("another-expired-token");
  assert.equal(posts, 0);
  assert.equal((await api.listEntries())[0].status, "failed");
});

const metadataSessionEntry = (overrides = {}) => {
  const payload = { payer_name: "Cliente", assigned_waiter_id: "waiter-1" };
  return closedSessionEntry({ payload, body: JSON.stringify(payload), ...overrides });
};

test("40 concilia el 406 de nombre y responsable de una cuenta retirada", async () => {
  const entry = metadataSessionEntry();
  await api.putEntry(entry);
  let patches = 0;
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/get_table_session_for_sync")) return Response.json({exists:false,session:null});
    if (url.pathname.endsWith("/rpc/get_current_user")) return new Response(JSON.stringify({ id: "boss-1" }), { status: 200 });
    if (input.method === "GET") return new Response("[]", { status: 200 });
    if (input.method === "PATCH") patches += 1;
    return new Response("{}", { status: 406 });
  };
  await flushAsAuthenticatedApp("valid-token");
  const saved = (await api.listEntries())[0];
  assert.equal(patches, 0);
  assert.equal(saved.status, "confirmed");
  assert.equal(saved.operationId, entry.operationId);
});

test("41 renueva la credencial del 406 de nombre antes de conciliar", async () => {
  await api.putEntry(metadataSessionEntry({ headers: [["apikey", "test"], ["x-app-token", "expired-token"]] }));
  let patches = 0;
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/get_table_session_for_sync")) return Response.json({exists:false,session:null});
    assert.equal(input.headers.get("x-app-token"), "valid-token");
    if (url.pathname.endsWith("/rpc/get_current_user")) return new Response(JSON.stringify({ id: "boss-1" }), { status: 200 });
    if (input.method === "GET") return new Response("[]", { status: 200 });
    if (input.method === "PATCH") patches += 1;
    return new Response("{}", { status: 406 });
  };
  await flushAsAuthenticatedApp("valid-token");
  assert.equal(patches, 1);
  assert.equal((await api.listEntries())[0].status, "confirmed");
});

test("42 reintenta el nombre de una cuenta abierta y conserva el 406 si persiste", async () => {
  await api.putEntry(metadataSessionEntry());
  let patches = 0;
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/get_current_user")) return new Response(JSON.stringify({ id: "boss-1" }), { status: 200 });
    if (input.method === "GET") return new Response(JSON.stringify([{
      id: "session-1", status: "open", payer_name: "Otro"
    }]), { status: 200 });
    if (input.method === "PATCH") patches += 1;
    return new Response("{}", { status: 406 });
  };
  await flushAsAuthenticatedApp("valid-token");
  assert.equal(patches, 1);
  assert.equal((await api.listEntries())[0].status, "conflict");
});

test("43 no concilia nombre de mesa ausente si su creacion sigue pendiente", async () => {
  const update = metadataSessionEntry();
  await api.putEntry(update);
  await api.putEntry(pendingEntry({
    id: "create-session-1", entity: "table_sessions", recordId: "session-1", recordIds: ["session-1"],
    method: "POST", status: "failed", lastError: "401 Unauthorized",
    headers: [["x-app-token", "valid-token"]]
  }));
  remoteFetch = async (input) => new URL(input.url).pathname.endsWith("/rpc/get_current_user")
    ? new Response(JSON.stringify({ id: "boss-1" }), { status: 200 })
    : new Response("[]", { status: 200 });
  await flushAsAuthenticatedApp("valid-token");
  assert.equal((await api.listEntries()).find((entry) => entry.id === update.id).status, "conflict");
});

test("44 recupera tres aperturas 401 con una sola validacion de sesion", async () => {
  const entries = Array.from({ length: 3 }, (_, index) => pendingEntry({
    entity: "table_sessions", recordId: `session-${index}`, recordIds: [`session-${index}`],
    url: endpoint("table_sessions"), method: "POST", status: "failed", lastError: "401 Unauthorized",
    headers: [["apikey", "test"], ["x-app-token", "expired-token"]],
    payload: { id: `session-${index}`, status: "open" },
    body: JSON.stringify({ id: `session-${index}`, status: "open" })
  }));
  for (const entry of entries) await api.putEntry(entry);
  let validations = 0;
  let posts = 0;
  remoteFetch = async (input) => {
    assert.equal(input.headers.get("x-app-token"), "valid-token");
    if (new URL(input.url).pathname.endsWith("/rpc/get_current_user")) {
      validations += 1;
      return new Response(JSON.stringify({ id: "boss-1" }), { status: 200 });
    }
    posts += 1;
    return new Response("[]", { status: 201 });
  };
  await flushAsAuthenticatedApp("valid-token");
  assert.equal(validations, 1);
  assert.equal(posts, 3);
  assert.equal((await api.listEntries()).filter((entry) => entry.status === "confirmed").length, 3);
});

test("45 no reutiliza una sesion administrativa para una mesa de cliente", async () => {
  await api.putEntry(pendingEntry({
    entity: "table_sessions", url: endpoint("table_sessions"), method: "POST",
    status: "failed", lastError: "401 Unauthorized", headers: [["x-table-code", "mesa-1"]]
  }));
  let requests = 0;
  remoteFetch = async () => { requests += 1; return new Response("[]", { status: 201 }); };
  await flushAsAuthenticatedApp("valid-token");
  assert.equal(requests, 0);
  assert.equal((await api.listEntries())[0].status, "failed");
});

test("46 el estado de la cola identifica la mesa y el producto de cada operacion", async () => {
  await api.putEntry(pendingEntry({
    entity: "table_sessions", recordId: "other-session", recordIds: ["other-session"],
    url: endpoint("table_sessions", "?id=eq.other-session"), status: "failed", lastError: "401 Unauthorized"
  }));
  await api.putEntry(pendingEntry({
    entity: "session_items", recordId: "line-1", recordIds: ["line-1"],
    payload: { id: "line-1", session_id: "sale-session" }
  }));
  await api.putEntry(pendingEntry({
    entity: "menu_items", recordId: "product-1", recordIds: ["product-1"], status: "confirmed"
  }));
  const snapshot = await api.syncStatusSnapshot();
  assert.equal(snapshot.counts.failed, 1);
  assert.equal(snapshot.counts.pending, 1);
  assert.equal(snapshot.blockingRecords.length, 2);
  assert.deepEqual(Array.from(snapshot.blockingRecords[0].recordIds), ["other-session"]);
  assert.deepEqual(Array.from(snapshot.blockingRecords[1].sessionIds), ["sale-session"]);
  assert.equal(snapshot.issues.length, 1);
});

const acknowledgedEntry = (overrides = {}) => {
  const payload = { auth_token: "expired-token", ids: ["request-1"], acknowledged_at: "2026-10-07T20:00:00Z", message: "Atendido" };
  return pendingEntry({ entity: "rpc:acknowledge_service_requests", recordId: "", recordIds: [],
    url: endpoint("rpc/acknowledge_service_requests"), method: "POST",
    headers: [["apikey", "test"], ["content-type", "application/json"], ["x-app-token", "expired-token"]],
    payload, body: JSON.stringify(payload), status: "failed", lastError: "400", ...overrides });
};

test("47 recupera la RPC 400 con credencial validada en cuerpo y cabecera", async () => {
  const entry = acknowledgedEntry();
  await api.putEntry(entry);
  let validations = 0;
  let sends = 0;
  remoteFetch = async (input) => {
    assert.equal(input.headers.get("x-app-token"), "valid-token");
    const body = await input.json();
    assert.equal(body.auth_token, "valid-token");
    if (new URL(input.url).pathname.endsWith("/rpc/get_current_user")) {
      validations += 1;
      return new Response(JSON.stringify({ id: "staff-1" }), { status: 200 });
    }
    sends += 1;
    assert.deepEqual(body.ids, entry.payload.ids);
    assert.equal(body.acknowledged_at, entry.payload.acknowledged_at);
    assert.equal(body.message, entry.payload.message);
    return new Response("[]", { status: 200 });
  };
  await flushAsAuthenticatedApp("valid-token");
  const saved = (await api.listEntries())[0];
  assert.equal(validations, 1);
  assert.equal(sends, 1);
  assert.equal(saved.status, "confirmed");
  assert.equal(saved.operationId, entry.operationId);
  assert.equal(saved.id, entry.id);
});

test("48 conserva la RPC rechazada si la sesion nueva no valida", async () => {
  await api.putEntry(acknowledgedEntry());
  let sends = 0;
  remoteFetch = async (input) => {
    if (!new URL(input.url).pathname.endsWith("/rpc/get_current_user")) sends += 1;
    return new Response("{}", { status: 400 });
  };
  await flushAsAuthenticatedApp("invalid-token");
  assert.equal(sends, 0);
  assert.equal((await api.listEntries())[0].status, "failed");
  assert.equal((await api.listEntries())[0].payload.auth_token, "expired-token");
});

test("49 no reintenta la RPC con el mismo token ni modifica otros rechazos", async () => {
  await api.putEntry(acknowledgedEntry({ id: "same-token" }));
  await api.putEntry(acknowledgedEntry({ id: "bad-schema", lastError: "404" }));
  await api.putEntry(acknowledgedEntry({ id: "table-auth", headers: [["x-table-code", "mesa-1"]] }));
  let sends = 0;
  remoteFetch = async () => { sends += 1; return new Response("[]", { status: 200 }); };
  await flushAsAuthenticatedApp("expired-token");
  assert.equal(sends, 0);
  assert.equal((await api.listEntries()).filter((entry) => entry.status === "failed").length, 3);
});

test("50 conserva el mensaje real del 400 y no oculta un rechazo persistente", async () => {
  await api.putEntry(acknowledgedEntry());
  let sends = 0;
  remoteFetch = async (input) => {
    if (new URL(input.url).pathname.endsWith("/rpc/get_current_user")) return new Response(JSON.stringify({ id: "staff-1" }), { status: 200 });
    sends += 1;
    return new Response(JSON.stringify({ code: "P0001", message: "Solicitudes invalidas. valid-token", details: null }), { status: 400 });
  };
  await flushAsAuthenticatedApp("valid-token");
  await flushAsAuthenticatedApp("valid-token");
  const saved = (await api.listEntries())[0];
  assert.equal(sends, 1);
  assert.equal(saved.status, "failed");
  assert.match(saved.lastError, /400.*P0001.*Solicitudes invalidas/);
  assert.doesNotMatch(saved.lastError, /valid-token/);
});

test("51 recupera un consumo 406 con sesion nueva sin duplicar su identidad", async () => {
  const entry = pendingEntry({ entity: "session_items", method: "POST", url: endpoint("session_items"),
    status: "conflict", lastError: "406", headers: [["x-app-token", "expired-token"]] });
  await api.putEntry(entry);
  let sends = 0;
  remoteFetch = async (input) => {
    assert.equal(input.headers.get("x-app-token"), "valid-token");
    if (new URL(input.url).pathname.endsWith("/rpc/get_current_user")) return new Response(JSON.stringify({ id: "staff-1" }), { status: 200 });
    sends += 1;
    assert.equal(await input.text(), entry.body);
    return new Response(JSON.stringify({ id: "row-1" }), { status: 201 });
  };
  await flushAsAuthenticatedApp("valid-token");
  assert.equal(sends, 1);
  const saved = (await api.listEntries())[0];
  assert.equal(saved.status, "confirmed");
  assert.equal(saved.operationId, entry.operationId);
  assert.equal(saved.body, entry.body);
});

test("52 no descarta un consumo 406 cuya fila sigue sin ser visible", async () => {
  await api.putEntry(pendingEntry({ entity: "session_items", method: "PATCH", url: endpoint("session_items", "?id=eq.row-1"),
    status: "conflict", lastError: "406", headers: [["x-app-token", "expired-token"]] }));
  remoteFetch = async (input) => {
    if (new URL(input.url).pathname.endsWith("/rpc/get_current_user")) return new Response(JSON.stringify({ id: "staff-1" }), { status: 200 });
    return input.method === "GET" ? new Response("[]", { status: 200 }) : new Response("{}", { status: 406 });
  };
  await flushAsAuthenticatedApp("valid-token");
  assert.equal((await api.listEntries())[0].status, "conflict");
});

const sqlFailure = () => new Response(JSON.stringify({ code: "0A000",
  message: "WITH clause containing a data-modifying statement must be at the top level" }), { status: 400 });
const missingFailure = () => new Response(JSON.stringify({ code: "PGRST116",
  message: "Cannot coerce the result to a single JSON object", details: "The result contains 0 rows" }), { status: 406 });
const sqlRejectedEntry = (overrides = {}) => acknowledgedEntry({
  lastError: "400 · 0A000 · WITH clause containing a data-modifying statement must be at the top level", ...overrides
});
const completeItemEntry = (overrides = {}) => {
  const payload = { session_id: "session-1", table_id: "table-1", menu_item_id: "product-1",
    item_name: "Cerveza", quantity: 2, unit_price: 4500, status: "served", notes: "",
    updated_by_user_id: "staff-1" };
  return pendingEntry({ entity: "session_items", recordId: "item-1", recordIds: ["item-1"],
    url: endpoint("session_items", "?id=eq.item-1&select=*"), method: "PATCH",
    headers: [["apikey", "test"], ["x-app-token", "expired-token"], ["accept", "application/vnd.pgrst.object+json"]],
    status: "conflict", lastError: "406 · PGRST116 · The result contains 0 rows",
    payload, body: JSON.stringify(payload), ...overrides });
};

test("53 reproduce tres RPC 0A000 y consumo 406 de la foto, y libera la cola completa", async () => {
  const requests = new Map();
  for (let index = 0; index < 3; index += 1) {
    const payload = { ...acknowledgedEntry().payload, ids: [`request-${index}`] };
    requests.set(payload.ids[0], { id: payload.ids[0], status: "pending" });
    await api.putEntry(sqlRejectedEntry({ id: `rpc-${index}`, createdOrder: index + 1, payload, body: JSON.stringify(payload) }));
  }
  const item = completeItemEntry({ createdOrder: 4 });
  await api.putEntry(item);
  await api.putEntry(pendingEntry({ id: "next-write", createdOrder: 5 }));
  let savedItem = null;
  let inserts = 0;
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/acknowledge_service_requests")) return sqlFailure();
    if (url.pathname.endsWith("/rpc/get_current_user")) return Response.json({ id: "staff-1" });
    if (url.pathname.endsWith("/service_requests")) {
      const filter = url.searchParams.get("id");
      const rows = [...requests.values()].filter((row) => filter.includes(row.id));
      if (input.method === "PATCH") {
        const patch = await input.json();
        assert.equal(input.headers.get("accept"), "application/json");
        rows.forEach((row) => Object.assign(row, patch));
      }
      return Response.json(rows);
    }
    if (url.pathname.endsWith("/table_sessions")) return Response.json([{ id: "session-1", table_id: "table-1", status: "open" }]);
    if (url.pathname.endsWith("/session_items")) {
      if (input.method === "PATCH") return missingFailure();
      if (input.method === "POST") {
        inserts += 1;
        savedItem = await input.json();
        assert.equal(savedItem.id, item.recordId);
        return Response.json([savedItem], { status: 201 });
      }
      return Response.json(savedItem ? [savedItem] : []);
    }
    return Response.json([], { status: 201 });
  };
  // El token NO cambia: la causa de la foto es SQL, no una sesion vencida.
  await flushAsAuthenticatedApp("expired-token");
  assert.equal(inserts, 1);
  const saved = await api.listEntries();
  assert.equal(saved.length, 5);
  assert.equal(saved.filter((row) => row.status === "confirmed").length, 5);
  assert.equal(saved.find((row) => row.id === item.id).reconciledAs, "missing_item_restored");
  assert.equal(saved.find((row) => row.id === item.id).operationId, item.operationId);
  assert.equal(savedItem.quantity * savedItem.unit_price, 9000);
});

test("54 no aplica el fallback de solicitudes a un 400 distinto de 0A000", async () => {
  await api.putEntry(sqlRejectedEntry({ status: "pending" }));
  let patches = 0;
  remoteFetch = async (input) => {
    if (input.method === "PATCH") patches += 1;
    return Response.json({ code: "P0001", message: "Solicitudes invalidas." }, { status: 400 });
  };
  await api.flushQueue(true);
  assert.equal(patches, 0);
  assert.equal((await api.listEntries())[0].status, "failed");
});

test("55 no modifica solicitudes si la credencial no valida", async () => {
  await api.putEntry(sqlRejectedEntry());
  let patches = 0;
  remoteFetch = async (input) => {
    if (input.method === "PATCH") patches += 1;
    return new URL(input.url).pathname.endsWith("/rpc/acknowledge_service_requests")
      ? sqlFailure() : Response.json({}, { status: 401 });
  };
  await api.flushQueue(true);
  assert.equal(patches, 0);
  assert.equal((await api.listEntries())[0].status, "failed");
});

test("56 no confirma fallback REST 200 si el servidor no guardo el cambio", async () => {
  await api.putEntry(sqlRejectedEntry());
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/acknowledge_service_requests")) return sqlFailure();
    if (url.pathname.endsWith("/rpc/get_current_user")) return Response.json({ id: "staff-1" });
    return Response.json([{ id: "request-1", status: "pending" }]);
  };
  await api.flushQueue(true);
  assert.equal((await api.listEntries())[0].status, "failed");
});

test("57 una solicitud ya resuelta no se vuelve a abrir", async () => {
  await api.putEntry(sqlRejectedEntry());
  let patches = 0;
  remoteFetch = async (input) => {
    if (input.method === "PATCH") patches += 1;
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/acknowledge_service_requests")) return sqlFailure();
    if (url.pathname.endsWith("/rpc/get_current_user")) return Response.json({ id: "staff-1" });
    return Response.json([{ id: "request-1", status: "resolved" }]);
  };
  await api.flushQueue(true);
  assert.equal(patches, 0);
  assert.equal((await api.listEntries())[0].status, "confirmed");
});

test("58 no da por retirada una solicitud que todavia debe crearse", async () => {
  await api.putEntry(sqlRejectedEntry({ createdOrder: 1 }));
  const payload = { request_id: "request-1" };
  await api.putEntry(pendingEntry({ id: "later-create", entity: "rpc:create_service_request", payload,
    body: JSON.stringify(payload), createdOrder: 2, status: "failed", lastError: "401" }));
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/acknowledge_service_requests")) return sqlFailure();
    if (url.pathname.endsWith("/rpc/get_current_user")) return Response.json({ id: "staff-1" });
    return Response.json([]);
  };
  await api.flushQueue(true);
  assert.equal((await api.listEntries()).find((row) => row.entity === "rpc:acknowledge_service_requests").status, "failed");
});

const missingItemServer = ({ parent = "open", staffValid = true, invoice = null, rejectInsert = false } = {}) => {
  let restored = null;
  const calls = [];
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    calls.push({ method: input.method, path: url.pathname });
    if (url.hostname === "script.google.com") {
      const body = await input.json();
      assert.equal(body.action, "get_income_report");
      return Response.json({ ok: true, records: invoice ? [invoice] : [] });
    }
    if (url.pathname.endsWith("/rpc/get_current_user")) return staffValid
      ? Response.json({ id: "staff-1" }) : Response.json({}, { status: 401 });
    if (url.pathname.endsWith("/table_sessions")) return Response.json(parent === "absent" ? []
      : [{ id: "session-1", table_id: "table-1", status: parent }]);
    if (input.method === "PATCH") return missingFailure();
    if (input.method === "POST") {
      if (rejectInsert) return Response.json({}, { status: 409 });
      restored = await input.json();
      return Response.json([restored], { status: 201 });
    }
    return Response.json(restored ? [restored] : []);
  };
  return calls;
};

test("59 cancelacion de un consumo ausente no crea cargos nuevos", async () => {
  const payload = { status: "cancelled", updated_by_user_id: "staff-1" };
  await api.putEntry(completeItemEntry({ payload, body: JSON.stringify(payload) }));
  const calls = missingItemServer();
  await api.flushQueue(true);
  assert.equal((await api.listEntries())[0].reconciledAs, "already_removed");
  assert.equal(calls.filter((call) => call.method === "POST" && call.path.endsWith("/session_items")).length, 0);
});

test("60 un consumo oculto por credencial invalida no se considera retirado", async () => {
  const payload = { status: "cancelled" };
  await api.putEntry(completeItemEntry({ payload, body: JSON.stringify(payload) }));
  const calls = missingItemServer({ staffValid: false });
  await api.flushQueue(true);
  assert.equal((await api.listEntries())[0].status, "conflict");
  assert.equal(calls.filter((call) => call.path.endsWith("/table_sessions")).length, 0);
});

test("61 cuenta ausente sin factura comprobada conserva el consumo pendiente", async () => {
  await api.putEntry(completeItemEntry());
  const calls = missingItemServer({ parent: "absent" });
  await api.flushQueue(true);
  assert.equal((await api.listEntries())[0].status, "conflict");
  assert.equal(calls.filter((call) => call.method === "POST" && call.path.endsWith("/session_items")).length, 0);
});

const remoteInvoice = { sessionId: "session-1", items: [{ lineId: "item-1", name: "Cerveza",
  quantity: 2, unitPrice: 4500, menuItemId: "product-1" }] };
const configureArchiveRead = () => vm.runInContext(`archiveReadConfig = {
  url: "https://script.google.com/macros/s/test/exec", invoices: []
}`, context);

test("62 consumo facturado se verifica por UUID, precio y cantidad en el servidor", async () => {
  await api.putEntry(completeItemEntry());
  configureArchiveRead();
  const calls = missingItemServer({ parent: "absent", invoice: remoteInvoice });
  await api.flushQueue(true);
  assert.equal((await api.listEntries())[0].reconciledAs, "already_in_remote_invoice");
  assert.equal(calls.filter((call) => call.path.endsWith("/exec")).length, 1);
  assert.equal(calls.filter((call) => call.method === "POST" && call.path.endsWith("/session_items")).length, 0);
});

test("63 factura con cantidad distinta no libera el consumo", async () => {
  await api.putEntry(completeItemEntry());
  configureArchiveRead();
  missingItemServer({ parent: "closed", invoice: { ...remoteInvoice,
    items: [{ ...remoteInvoice.items[0], quantity: 1 }] } });
  await api.flushQueue(true);
  assert.equal((await api.listEntries())[0].status, "conflict");
});

test("64 un INSERT de recuperacion rechazado conserva la identidad y el conflicto", async () => {
  const entry = completeItemEntry();
  await api.putEntry(entry);
  missingItemServer({ rejectInsert: true });
  await api.flushQueue(true);
  const saved = (await api.listEntries())[0];
  assert.equal(saved.status, "conflict");
  assert.equal(saved.body, entry.body);
  assert.equal(saved.operationId, entry.operationId);
});

test("65 no omite la creacion pendiente del mismo consumo", async () => {
  await api.putEntry(completeItemEntry({ createdOrder: 1 }));
  await api.putEntry(completeItemEntry({ id: "unsaved-create", method: "POST", status: "failed", lastError: "401",
    createdOrder: 2 }));
  const calls = missingItemServer();
  await api.flushQueue(true);
  assert.equal((await api.listEntries()).find((row) => row.method === "PATCH").status, "conflict");
  assert.equal(calls.filter((call) => call.method === "POST" && call.path.endsWith("/session_items")).length, 0);
});

test("66 un POST 406 o respuesta singular con varias filas no se descarta", async () => {
  await api.putEntry(completeItemEntry({ method: "POST", status: "pending" }));
  remoteFetch = async () => missingFailure();
  await api.flushQueue(true);
  assert.equal((await api.listEntries())[0].status, "conflict");
  reset();
  await api.putEntry(completeItemEntry());
  remoteFetch = async (input) => input.method === "PATCH"
    ? Response.json({ code: "PGRST116", details: "The result contains 2 rows" }, { status: 406 })
    : Response.json([]);
  await api.flushQueue(true);
  assert.equal((await api.listEntries())[0].status, "conflict");
});

test("67 el mensaje real de la app configura solo la lectura de la factura remota", async () => {
  await api.putEntry(completeItemEntry());
  missingItemServer({ parent: "closed", invoice: remoteInvoice });
  await flushAsAuthenticatedApp("expired-token", {
    appsScriptUrl: "https://script.google.com/macros/s/test/exec",
    invoices: [{ id: "invoice-1", sessionId: "session-1" }]
  });
  assert.equal((await api.listEntries())[0].reconciledAs, "already_in_remote_invoice");
});

test("68 sin configuracion valida no envia credenciales ni descarta el conflicto", async () => {
  await api.putEntry(completeItemEntry());
  configureArchiveRead();
  const calls = missingItemServer({ parent: "absent", invoice: remoteInvoice });
  await flushAsAuthenticatedApp("expired-token", {
    appsScriptUrl: "https://otra-web.example/macros/s/test/exec", invoices: []
  });
  assert.equal((await api.listEntries())[0].status, "conflict");
  assert.equal(calls.filter((call) => call.path.endsWith("/exec")).length, 0);
});

const zonesEntry = (overrides = {}) => {
  const payload = { auth_token: "valid-token", outdoor_table_ids: ["table-1"] };
  return pendingEntry({ entity: "rpc:save_table_zones", recordId: "", recordIds: [],
    method: "POST", url: endpoint("rpc/save_table_zones"),
    headers: [["apikey", "test"], ["x-app-token", "valid-token"]], payload, body: JSON.stringify(payload),
    status: "failed", lastError: "400 · 21000 · UPDATE requires a WHERE clause", ...overrides });
};
const zonesFailure = () => Response.json({ code: "21000", message: "UPDATE requires a WHERE clause" }, { status: 400 });

test("69 reproduce la foto: zonas 21000 y cierre 406 se recuperan con el mismo token", async () => {
  await api.putEntry(zonesEntry({ createdOrder: 1 }));
  const close = closedSessionEntry({ createdOrder: 2 });
  await api.putEntry(close);
  const tables = [{ id: "table-1", is_outdoor: false }, { id: "table-2", is_outdoor: true },
    { id: "bar-1", qr_code: "interno-bar-1", is_outdoor: true }];
  let session = { id: "session-1", status: "open" };
  let closes = 0;
  remoteFetch = async (input) => {
    const url = new URL(input.url);
    if (url.pathname.endsWith("/rpc/get_current_user")) return Response.json({ id: "staff-1", role: "boss" });
    if (url.pathname.endsWith("/rpc/save_table_zones")) return zonesFailure();
    if (url.pathname.endsWith("/restaurant_tables")) {
      if (input.method === "PATCH") {
        assert.ok(url.searchParams.get("id"));
        const patch = await input.json();
        assert.deepEqual(Object.keys(patch), ["is_outdoor"]);
        tables.filter((row) => url.searchParams.get("id").includes(row.id)).forEach((row) => Object.assign(row, patch));
      }
      return Response.json(tables);
    }
    if (url.pathname.endsWith("/table_sessions")) {
      if (input.method === "PATCH") {
        closes += 1;
        assert.equal(url.searchParams.get("id"), "eq.session-1");
        assert.equal(url.searchParams.get("status"), "eq.open");
        session = { ...session, ...await input.json() };
      }
      return Response.json([session]);
    }
    throw Error('Destino no previsto');
  };
  await flushAsAuthenticatedApp("valid-token");
  const saved = await api.listEntries();
  assert.equal(saved.filter((row) => row.status === "confirmed").length, 2);
  assert.equal(closes, 1);
  assert.equal(session.total, 12000);
  assert.deepEqual(tables.map((row) => row.is_outdoor), [true, false, true]);
  assert.equal(saved.find((row) => row.id === close.id).operationId, close.operationId);
});

test("70 un rechazo de una cuenta no bloquea otra, pero conserva el orden de su propia cuenta", async () => {
  const rowA = closedSessionEntry({ id: "a", status: "pending", lastError: "", createdOrder: 1 });
  const rowB = closedSessionEntry({ id: "b", recordId: "session-2", recordIds: ["session-2"],
    url: endpoint("table_sessions", "?id=eq.session-2"), status: "pending", lastError: "", createdOrder: 2 });
  const rowC = closedSessionEntry({ id: "c", status: "pending", lastError: "", createdOrder: 3 });
  for (const row of [rowA, rowB, rowC]) await api.putEntry(row);
  const sent = [];
  remoteFetch = async (input) => {
    const id = new URL(input.url).searchParams.get("id");
    if (input.method === "GET") return Response.json([{ id: "session-2", ...rowB.payload }]);
    sent.push(id);
    return id === "eq.session-1" ? Response.json({ message: "Rechazo real" }, { status: 400 }) : Response.json([]);
  };
  await api.flushQueue(true);
  assert.deepEqual(sent, ["eq.session-1", "eq.session-2"]);
  const saved = await api.listEntries();
  assert.equal(saved.find((row) => row.id === "a").status, "failed");
  assert.equal(saved.find((row) => row.id === "b").status, "confirmed");
  assert.equal(saved.find((row) => row.id === "c").status, "pending");
});

test("71 no adelanta un cambio a la creacion del mismo producto en espera", async () => {
  await api.putEntry(pendingEntry({ id: "create", createdOrder: 1, nextAttemptAt: Date.now() + 60000 }));
  await api.putEntry(pendingEntry({ id: "change", createdOrder: 2, method: "PATCH" }));
  await api.putEntry(pendingEntry({ id: "other", recordId: "row-2", recordIds: ["row-2"],
    payload: { id: "row-2", name: "Otro" }, body: JSON.stringify({ id: "row-2", name: "Otro" }), createdOrder: 3 }));
  let sent = 0;
  remoteFetch = async () => { sent++; return Response.json([], { status: 201 }); };
  await api.flushQueue(false);
  assert.equal(sent, 1);
  assert.equal((await api.listEntries()).find((row) => row.id === "change").status, "pending");
  assert.equal((await api.listEntries()).find((row) => row.id === "other").status, "confirmed");
});

test("72 valida y renueva la credencial de catalogo y otras RPC sin cambiar el cuerpo operativo", async () => {
  const payload = { p_auth_token: "old-token", p_session_id: "chat-1" };
  await api.putEntry(pendingEntry({ id: "chat", entity: "rpc:close_chat_session", recordIds: [], recordId: "",
    url: endpoint("rpc/close_chat_session"), payload, body: JSON.stringify(payload),
    headers: [["x-app-token", "old-token"]], status: "failed", lastError: "400", createdOrder: 1 }));
  await api.putEntry(pendingEntry({ id: "product", headers: [["x-app-token", "old-token"]],
    status: "failed", lastError: "401", createdOrder: 2 }));
  let writes = 0;
  remoteFetch = async (input) => {
    assert.equal(input.headers.get("x-app-token"), "new-token");
    if (new URL(input.url).pathname.endsWith("/rpc/get_current_user")) return Response.json({ id: "boss", role: "boss" });
    writes++;
    if (new URL(input.url).pathname.endsWith("/close_chat_session")) assert.deepEqual(await input.json(),
      { p_auth_token: "new-token", p_session_id: "chat-1" });
    return Response.json([]);
  };
  await flushAsAuthenticatedApp("new-token");
  assert.equal(writes, 2);
  assert.equal((await api.listEntries()).every((row) => row.status === "confirmed"), true);
});

test("73 no usa permisos de mesero ni de administrador sin acceso a Marca para guardar zonas", async () => {
  for (const user of [{ id: "staff", role: "waiter" }, { id: "staff", role: "admin", permissions: ["accounts"] }]) {
    reset(); await api.putEntry(zonesEntry()); let patches = 0;
    remoteFetch = async (input) => {
      if (input.method === "PATCH") patches++;
      return new URL(input.url).pathname.endsWith("/get_current_user") ? Response.json(user) : zonesFailure();
    };
    await api.flushQueue(true);
    assert.equal(patches, 0); assert.equal((await api.listEntries())[0].status, "failed");
  }
});

test("74 la lectura por cuenta exige opt-in del cliente que preserva sus cambios pendientes", async () => {
  await api.putEntry(closedSessionEntry());
  const rpc = new Request(endpoint("rpc/get_admin_snapshot"), { method: "POST", body: "{}" });
  assert.equal((await api.directSupabaseRequest(rpc.clone(), new URL(rpc.url))).status, 503);
  listeners.get("message")({ data: { type: "SET_SCOPED_ADMIN_READ", enabled: true }, source: { id: "updated-admin" }, ports: [] });
  assert.equal((await api.directSupabaseRequest(rpc.clone(), new URL(rpc.url), "updated-admin")).status, 200);
  assert.equal((await api.directSupabaseRequest(rpc.clone(), new URL(rpc.url), "older-admin")).status, 503);
  assert.equal((await api.listEntries())[0].status, "conflict");
});

test("75 conserva los UUID de actualizaciones por lote y evita dependencias perdidas", async () => {
  const entry = await api.serializeRequest(request("table_sessions", "PATCH", { payer_name: "Cliente" }, "?id=in.(session-1,session-2)"));
  assert.deepEqual(Array.from(entry.recordIds), ["session-1", "session-2"]);
});

test("76 abono offline conserva el UUID y su hora y no encola aperturas remotas", async () => {
  const payload={auth_token:"valid-token",payment_id:"payment-1",p_session_id:"session-1",p_amount:5000,p_method:"cash",p_reference:"Parcial",p_created_at:"2026-10-07T18:00:00Z"};
  const entry=await api.serializeRequest(request("rpc/record_session_payment","POST",payload));
  assert.equal(entry.recordId,"payment-1");
  const payment=(await api.queuedResponse(entry).json()).payment;
  assert.equal(payment.id,payload.payment_id);assert.equal(payment.amount,5000);assert.equal(payment.created_at,payload.p_created_at);
  assert.equal(payment._offline_pending,true);
  assert.equal(api.isQueueableRpc(request("rpc/request_pos_drawer","POST",{}),new URL(endpoint("rpc/request_pos_drawer"))),false);
});
test("77 un abono rechazado bloquea solo el cierre de su cuenta", async () => {
  const payload={auth_token:"valid-token",payment_id:"payment-1",p_session_id:"session-1",p_amount:5000,p_method:"cash"};
  await api.putEntry({...await api.serializeRequest(request("rpc/record_session_payment","POST",payload)),createdOrder:1,status:"failed",lastError:"400 Saldo modificado"});
  await api.putEntry({...await api.serializeRequest(request("rpc/replay_table_session_change","POST",{auth_token:"valid-token",p_session_id:"session-1",p_patch:{status:"closed"}})),createdOrder:2});
  await api.putEntry({...await api.serializeRequest(request("rpc/replay_table_session_change","POST",{auth_token:"valid-token",p_session_id:"session-2",p_patch:{status:"closed"}})),createdOrder:3});
  const sent=[];remoteFetch=async(input)=>{sent.push(JSON.parse(await input.text()).p_session_id);return Response.json({session:{id:"session-2",status:"closed"}})};
  await api.flushQueue(true);assert.deepEqual(sent,["session-2"]);
  assert.equal((await api.syncStatusSnapshot()).blockingRecords.find(row=>row.entity==="rpc:replay_table_session_change").sessionStatus,"closed");
});
test("78 no descarta una cuenta por cero filas REST sin lectura autorizada del servidor", async () => {
  await api.putEntry(metadataSessionEntry());
  remoteFetch=async(input)=>{
    const url=new URL(input.url);
    if(url.pathname.endsWith("/get_current_user"))return Response.json({id:"staff-1"});
    if(url.pathname.includes("/rpc/"))return Response.json({message:"Funcion no disponible"},{status:404});
    return input.method==="GET"?Response.json([]):Response.json({code:"PGRST116",details:"The result contains 0 rows"},{status:406});
  };
  await flushAsAuthenticatedApp("valid-token");assert.equal((await api.listEntries())[0].status,"conflict");
});
test("79 recupera el 406 de la foto cuando REST no ve la cuenta abierta", async () => {
  const entry=metadataSessionEntry();await api.putEntry({...entry,status:"pending"});
  let replayed=null;
  remoteFetch=async(input)=>{
    const url=new URL(input.url);
    if(url.pathname.endsWith("/get_current_user"))return Response.json({id:"staff-1"});
    if(url.pathname.endsWith("/get_table_session_for_sync"))return Response.json({exists:true,session:{id:"session-1",status:"open"}});
    if(url.pathname.endsWith("/replay_table_session_change")){replayed=JSON.parse(await input.text());return Response.json({session:{id:"session-1",status:"open",...replayed.p_patch}})}
    return input.method==="GET"?Response.json([]):Response.json({code:"PGRST116",details:"The result contains 0 rows"},{status:406});
  };
  await api.flushQueue(true);const saved=(await api.listEntries())[0];
  assert.equal(saved.status,"confirmed");assert.equal(saved.operationId,entry.operationId);assert.deepEqual(replayed.p_patch,entry.payload);
  assert.equal(replayed.p_session_id,entry.recordId);assert.equal(saved.reconciledAs,"session_change_replayed_with_authorization");
});

test("80 cambio de responsable en una cuenta ya cerrada no bloquea su archivo", async () => {
  const payload={payer_name:"Nombre tardío",assigned_waiter_id:"waiter-1"};
  const entry=closedSessionEntry({payload,body:JSON.stringify(payload)});
  await api.putEntry(entry);
  let writes=0;
  remoteFetch=async input=>{
    const url=new URL(input.url);
    if(url.pathname.endsWith('/get_current_user'))return Response.json({id:'staff-1'});
    if(url.pathname.endsWith('/get_table_session_for_sync'))return Response.json({exists:true,session:{id:'session-1',status:'closed',subtotal:12000,total:12000}});
    if(input.method==='GET')return Response.json([{id:'session-1',status:'closed'}]);
    writes++;return Response.json({code:'PGRST116',details:'The result contains 0 rows'},{status:406});
  };
  await flushAsAuthenticatedApp('valid-token');
  assert.equal((await api.listEntries())[0].status,'confirmed');
  assert.equal(writes,0,'No modifica la cuenta cerrada ni vuelve a cobrarla.');
});

test("81 recupera los datos de una operación antigua aunque ya tenga metadatos básicos", async () => {
  const payload={payer_name:'Nombre'};
  const entry=closedSessionEntry({payload:undefined,recordId:undefined,recordIds:[],body:JSON.stringify(payload)});
  await api.putEntry(entry);
  const normalized=(await api.listEntries())[0];
  assert.equal(normalized.recordId,'session-1');
  assert.equal(normalized.payload.payer_name,'Nombre');
  assert.equal((await api.syncStatusSnapshot()).blockingRecords[0].recordIds[0],'session-1');
  assert.equal(normalized.operationId,entry.operationId);
  assert.equal(normalized.body,entry.body);
  assert.deepEqual(normalized.headers,entry.headers);
  assert.equal(normalized.status,'conflict');
});

test("82 no concilia cambios de cuenta cerrada sin autorización ni una creación local pendiente", async () => {
  const payload={payer_name:'Nombre tardío'};
  const entry=closedSessionEntry({payload,body:JSON.stringify(payload)});
  await api.putEntry(entry);
  remoteFetch=async()=>Response.json({message:'Sesión no autorizada'},{status:401});
  assert.equal(await api.verifySettledTableSessionPatch(entry),false);
  remoteFetch=async input=>{
    const url=new URL(input.url);
    if(url.pathname.endsWith('/get_current_user'))return Response.json({id:'staff-1'});
    if(url.pathname.endsWith('/get_table_session_for_sync'))return Response.json({exists:true,session:{id:'session-1',status:'closed'}});
    return Response.json([{id:'session-1',status:'closed'}]);
  };
  const creation=closedSessionEntry({method:'POST',payload:{id:'session-1',status:'open'},status:'pending',body:JSON.stringify({id:'session-1',status:'open'})});
  await api.putEntry(creation);
  assert.equal(await api.verifySettledTableSessionPatch(entry),false);
  const financial=closedSessionEntry({payload:{payer_name:'Nombre',total:5000}});
  assert.equal(await api.verifySettledTableSessionPatch(financial),false,'Los importes no se tratan como cambios de nombre.');
  assert.equal((await api.listEntries()).find(row=>row.id===entry.id).status,'conflict');
});

test('83 concilia un POST de cuenta 406 ya guardado aunque REST no permita leer la fila',async()=>{
  const payload={id:'session-1',table_id:'table-1',status:'open',payer_name:'Nombre inicial'};
  const entry=closedSessionEntry({method:'POST',url:endpoint('table_sessions'),payload,body:JSON.stringify(payload)});
  await api.putEntry(entry);
  remoteFetch=async input=>{
    const url=new URL(input.url);
    if(url.pathname.endsWith('/get_current_user'))return Response.json({id:'staff-1'});
    if(url.pathname.endsWith('/get_table_session_for_sync'))return Response.json({exists:true,session:{id:'session-1',table_id:'table-1',status:'open',payer_name:'Nombre más reciente'}});
    if(input.method==='GET')return Response.json([]);
    return Response.json({code:'PGRST116',details:'The result contains 0 rows'},{status:406});
  };
  await flushAsAuthenticatedApp('valid-token');
  const saved=(await api.listEntries())[0];
  assert.equal(saved.status,'confirmed','La creación ya existe con el mismo UUID y mesa; no queda detenida por RLS.');
  assert.equal(saved.body,entry.body);assert.equal(saved.operationId,entry.operationId);
});

test('84 no descarta un POST 406 sin prueba de su UUID y mesa',async()=>{
  for(const row of [null,{id:'session-1',table_id:'other-table',status:'open'}]){
    reset();
    const payload={id:'session-1',table_id:'table-1',status:'open'};
    const entry=closedSessionEntry({method:'POST',url:endpoint('table_sessions'),payload,body:JSON.stringify(payload)});
    await api.putEntry(entry);
    remoteFetch=async input=>{
      const url=new URL(input.url);
      if(url.pathname.endsWith('/get_current_user'))return Response.json({id:'staff-1'});
      if(url.pathname.endsWith('/get_table_session_for_sync'))return Response.json({exists:!!row,session:row});
      if(input.method==='GET')return Response.json([]);
      return Response.json({code:'PGRST116',details:'The result contains 0 rows'},{status:406});
    };
    await flushAsAuthenticatedApp('valid-token');assert.equal((await api.listEntries())[0].status,'conflict');
  }
});

test('85 avisa a BCA al confirmar cada cambio sin esperar otra escritura lenta', async () => {
  confirmedMessages.length = 0;
  const first = pendingEntry({ entity: 'menu_categories', recordId: 'category-first', recordIds: ['category-first'],
    url: endpoint('menu_categories'), payload: { id: 'category-first', name: 'Primera' },
    body: JSON.stringify({ id: 'category-first', name: 'Primera' }), createdOrder: 1 });
  const second = pendingEntry({ recordId: 'product-second', recordIds: ['product-second'],
    payload: { id: 'product-second', name: 'Segundo' }, body: JSON.stringify({ id: 'product-second', name: 'Segundo' }), createdOrder: 2 });
  await api.putEntry(first);
  await api.putEntry(second);
  let releaseSecond, secondStarted;
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
  const enteredSecond = new Promise((resolve) => { secondStarted = resolve; });
  remoteFetch = async (input) => {
    if (input.url.includes('/menu_categories')) return Response.json({ id: 'category-first' });
    secondStarted();
    await secondGate;
    return Response.json({ id: 'product-second' });
  };
  const flushing = api.flushQueue(true);
  await enteredSecond;
  await new Promise(setImmediate);
  assert.ok(confirmedMessages.some((message) => message.type === 'OFFLINE_MUTATION_CONFIRMED' && message.entity === 'menu_categories'),
    'El aviso de la primera escritura ya llegó mientras la segunda sigue en curso.');
  assert.equal(confirmedMessages.some((message) => message.type === 'OFFLINE_QUEUE_FLUSHED'), false);
  releaseSecond();
  await flushing;
  assert.equal(confirmedMessages.filter((message) => message.type === 'OFFLINE_MUTATION_CONFIRMED').length, 2);
});

test('86 no anuncia como confirmado un cambio local que el servidor rechazó', async () => {
  confirmedMessages.length = 0;
  await api.putEntry(pendingEntry());
  remoteFetch = async () => Response.json({ message: 'rechazado' }, { status: 400 });
  await api.flushQueue(true);
  assert.equal(confirmedMessages.some((message) => message.type === 'OFFLINE_MUTATION_CONFIRMED'), false);
  assert.equal((await api.listEntries())[0].status, 'failed');
});

test('87 conserva el orden entre liberar destino vacío, mover cuenta y actualizar sus consumos', async () => {
  const close = await api.serializeRequest(request('rpc/replay_table_session_change', 'POST', {
    auth_token: 'staff', p_session_id: 'empty-session', p_patch: { table_id: 'target', status: 'closed', subtotal: 0, total: 0 }
  }));
  const move = await api.serializeRequest(request('rpc/replay_table_session_change', 'POST', {
    auth_token: 'staff', p_session_id: 'source-session', p_patch: { table_id: 'target', sale_channel: 'table' }
  }));
  const items = await api.serializeRequest(request('session_items', 'PATCH', { table_id: 'target' }, '?session_id=eq.source-session'));
  assert.equal(api.writesAreRelated(close, move), true);
  assert.equal(api.writesAreRelated(move, items), true);
  await api.putEntry(close); await api.putEntry(move); await api.putEntry(items);
  const sent = [];
  remoteFetch = async (input) => { sent.push(input.url); return Response.json({ message: 'El destino ahora tiene consumo' }, { status: 400 }); };
  await api.flushQueue(true);
  assert.equal(sent.length, 1, 'Un destino rechazado impide mover o modificar los consumos dependientes.');
  const entries = await api.listEntries();
  assert.equal(entries.find(entry => entry.id === close.id).status, 'failed');
  assert.equal(entries.find(entry => entry.id === move.id).status, 'pending');
  assert.equal(entries.find(entry => entry.id === items.id).status, 'pending');
  records.clear();
});

test('88 una apertura atrasada nunca traslada un consumo cobrado a otra cuenta de la misma mesa', async () => {
  for (const kind of ['rpc', 'patch', 'during-lookup', 'during-patch']) {
    reset();
    const open = await api.serializeRequest(request('table_sessions', 'POST',
      { id: 'old', table_id: 'table-3', status: 'open', payer_name: 'Anterior' }));
    const item = await api.serializeRequest(request('session_items', 'POST',
      [{ id: 'line', session_id: 'old', table_id: 'table-3', quantity: 1, unit_price: 500 }]));
    const close = await api.serializeRequest(kind === 'patch'
      ? request('table_sessions', 'PATCH', { status: 'closed' }, '?id=eq.old')
      : request('rpc/replay_table_session_change', 'POST',
        { auth_token: 'test', p_session_id: 'old', p_patch: { status: 'closed', total: 500 } }));
    const closing = { ...close, createdOrder: 3 };
    await api.putEntry({ ...open, createdOrder: 1 });
    await api.putEntry({ ...item, createdOrder: 2 });
    if (!kind.startsWith('during')) await api.putEntry(closing);
    const changed = [];
    remoteFetch = async input => {
      const url = new URL(input.url);
      if (input.method === 'GET') {
        if (url.searchParams.has('table_id')) {
          if (kind === 'during-lookup') await api.putEntry(closing);
          return Response.json([{ id: 'new', table_id: 'table-3', status: 'open' }]);
        }
        return Response.json([]);
      }
      if (input.method === 'POST' && url.pathname.endsWith('/table_sessions')) return Response.json({}, { status: 409 });
      if (kind === 'during-patch' && input.method === 'PATCH') {
        await api.putEntry(closing);
        return Response.json([{ id: 'new' }]);
      }
      changed.push(input.url);
      return Response.json([{ id: 'new' }]);
    };
    await api.flushQueue(true);
    const entries = await api.listEntries();
    assert.deepEqual(changed, [], kind);
    assert.equal(entries.find(row => row.id === item.id).payload[0].session_id, 'old');
    assert.equal(entries.find(row => row.id === close.id).recordId, 'old');
    assert.equal(entries.some(row => row.status === 'confirmed'), false);
    assert.equal(entries.length, 3, 'Se conserva la cola para reintentar con la cuenta original.');
  }
});

test('89 renovar la sesión tarde no restaura una escritura confirmada o eliminada', async () => {
  for (const expired of ['confirmed', 'deleted', 'syncing']) {
    reset();
    const entry = pendingEntry({ entity: 'table_sessions', url: endpoint('table_sessions'),
      headers: [['x-app-token', 'previous']], status: 'pending' });
    await api.putEntry(entry);
    remoteFetch = async () => {
      if (expired === 'deleted') records.delete(entry.id);
      else await api.putEntry({ ...entry, status: expired });
      return Response.json({ id: 'staff' });
    };
    await api.refreshQueuedTableSessionAuth('new');
    assert.equal(records.get(entry.id)?.status || 'deleted', expired);
  }
});

test('90 una respuesta HTTP exitosa sin prueba del cierre correcto no libera la operación', async () => {
  for (const session of [null, { id: 'other', status: 'closed', total: 500 },
    { id: 'old', status: 'open', total: 500 }, { id: 'old', status: 'closed', total: 1500 },
    { id: 'old', status: 'closed', total: 500 }]) {
    reset();
    const close = await api.serializeRequest(request('rpc/replay_table_session_change', 'POST',
      { auth_token: 'staff', p_session_id: 'old', p_patch: { status: 'closed', total: 500 } }));
    await api.putEntry(close);
    remoteFetch = async () => Response.json({ session });
    await api.flushQueue(true);
    assert.equal((await api.listEntries())[0].status === 'confirmed',
      session?.id === 'old' && session.status === 'closed' && session.total === 500);
  }
});

test('91 una ventana cerrada no devuelve a la cola una escritura ya confirmada', async () => {
  const original = self.clients.matchAll;
  try {
    self.clients.matchAll = async () => [{ postMessage() { throw new Error('window closed'); } }];
    let writes = 0;
    remoteFetch = async () => { writes++; return Response.json([{ id: 'line' }]); };
    await api.putEntry(await api.serializeRequest(request('session_items', 'POST', [{ id: 'line', session_id: 'old' }])));
    await api.flushQueue(true);
    await api.flushQueue(true);
    assert.equal(writes, 1);
    assert.equal((await api.listEntries())[0].status, 'confirmed');
  } finally { self.clients.matchAll = original; }
});

test('92 un cierre rechazado y una resolución antigua no bloquean la bandeja ni un abono de otra mesa', async () => {
  const close = await api.serializeRequest(request('rpc/replay_table_session_change','POST',
    {auth_token:'staff',p_session_id:'a',p_patch:{status:'closed',closed_at:'2026-12-24T17:00:00Z',total:500}}));
  await api.putEntry({...close,status:'failed',lastError:'400 · P0001 · El consumo cambió. Actualiza la cuenta antes de cobrar.'});
  const legacy = await api.serializeRequest(request('service_requests','PATCH',{status:'resolved'},'?table_id=eq.old'));
  await api.putEntry(legacy);
  const payment = await api.serializeRequest(request('rpc/record_session_payment','POST',
    {payment_id:'p',p_session_id:'b',p_amount:200,p_method:'cash'}));
  assert.equal(api.writesAreRelated(close, payment), false);
  assert.equal(api.writesAreRelated(legacy, payment), false);
  const snapshot = await api.syncStatusSnapshot();
  assert.equal(snapshot.blockingRecords.find(row => row.requestResolution).entity,'service_requests');
  assert.equal(snapshot.blockingRecords.find(row => row.rejectedClosure).rejectedClosure,close.payload.p_patch.closed_at);
  const inbox = request('service_requests','GET',undefined,'?status=eq.pending');
  await assert.rejects(api.networkFirst(inbox), /pending_local_writes/);
  inbox.headers.set('x-app-token','staff');
  remoteFetch = async () => Response.json([{id:'new',status:'pending'}]);
  assert.equal((await (await api.networkFirst(inbox)).json())[0].id,'new');
  let target;
  remoteFetch = async input => {target = new URL(input.url); return Response.json([]);};
  await api.flushQueue(true);
  assert.equal(target.searchParams.get('created_at'),'lte.' + legacy.createdAt);
  assert.equal(records.get(close.id).status,'failed');
  let original;
  remoteFetch = async input => {
    original = await input.text();
    return Response.json({ session: {id:'a',...close.payload.p_patch} });
  };
  await api.retryMatchedClosure({sessionId:'a',closedAt:'other',authToken:'staff'});
  assert.equal(original,undefined);
  await api.retryMatchedClosure({sessionId:'a',closedAt:close.payload.p_patch.closed_at,authToken:'staff'});
  assert.equal(original,close.body);
  assert.equal(records.get(close.id).status,'confirmed');
});

test('93 un HTTP 200 de otra cuenta no confirma un abono en cola', async () => {
  const payment = await api.serializeRequest(request('rpc/record_session_payment','POST',
    {payment_id:'p',p_session_id:'a',p_amount:200,p_method:'cash'}));
  await api.putEntry(payment);
  remoteFetch = async () => Response.json({payment:{id:'p',session_id:'other',amount:200,payment_method:'cash'}});
  await api.flushQueue(true);
  assert.equal(records.get(payment.id).status,'failed');
});

(async () => {
  let passed = 0;
  for (const scenario of tests) {
    reset();
    try {
      await scenario.run();
      passed += 1;
      console.log(`PASS ${scenario.name}`);
    } catch (error) {
      console.error(`FAIL ${scenario.name}`);
      console.error(error);
      process.exitCode = 1;
      break;
    }
  }
  console.log(`${passed}/${tests.length} escenarios de sincronización aprobados`);
})();
