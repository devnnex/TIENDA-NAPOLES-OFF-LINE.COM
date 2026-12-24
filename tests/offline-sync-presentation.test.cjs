const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(root, "app.js"), "utf8");
const html = fs.readFileSync(path.join(root, "admin.html"), "utf8");
const css = fs.readFileSync(path.join(root, "style.css"), "utf8");
const statusStart = source.indexOf("  const setGlobalSyncStatus =");
const statusEnd = source.indexOf("  const isSupabaseWriteBlockingJob =", statusStart);
const pinStart = source.indexOf("  const resetUserFormPresentation =");
const pinEnd = source.indexOf("  const toggleUserAccess =", pinStart);
assert.ok(statusStart > 0 && statusEnd > statusStart && pinStart > 0 && pinEnd > pinStart);

const badge = { hidden: true, dataset: {}, title: "", className: "", innerHTML: "" };
const retryButton = { hidden: true };
const navigator = { onLine: true };
let now = 1000;
let pendingTimer = null;
let queueStatus = { controllerAvailable: true, pending: 2, syncing: 0, failed: 0, conflict: 0, issues: [] };
const statusContext = vm.createContext({
  $: (selector) => selector === "#globalSyncStatus" ? badge : selector === "#retryPendingSync" ? retryButton : null,
  navigator,
  Date: { now: () => now },
  window: {
    setTimeout: (callback, delay) => { pendingTimer = { callback, delay }; return 1; },
    clearTimeout: () => { pendingTimer = null; }
  },
  icon: (name) => name,
  escapeHTML: (value) => value,
  refreshIcons: () => undefined,
  getOfflineSyncStatus: async () => queueStatus,
  flushDurableWrites: async () => true,
  readLocalJson: () => ({}), CHECKOUT_INTENTS_KEY: 'intents',
  readAppsScriptOutbox: () => []
});
vm.runInContext(`${source.slice(statusStart, statusEnd)}
;globalThis.testStatus = { updateGlobalSyncStatus, syncBadgeDisplayPhase };`, statusContext);

const toggle = {
  title: "Mostrar PIN",
  innerHTML: "",
  attributes: {},
  setAttribute(name, value) { this.attributes[name] = value; },
  closest() { return form; }
};
const pin = { type: "password" };
const form = {
  pin,
  elements: { pin },
  querySelector(selector) { return selector === "[data-toggle-user-pin]" ? toggle : null; }
};
const pinContext = vm.createContext({
  $: () => form,
  icon: (name) => name,
  refreshIcons: () => undefined
});
vm.runInContext(`${source.slice(pinStart, pinEnd)}
;globalThis.testPin = { toggleUserPinVisibility, resetUserPinVisibility };`, pinContext);

(async () => {
  await statusContext.testStatus.updateGlobalSyncStatus();
  assert.equal(badge.hidden, true, "Los pendientes se conservan sin mostrar el indicador.");

  navigator.onLine = false;
  await statusContext.testStatus.updateGlobalSyncStatus();
  assert.equal(badge.hidden, false);
  assert.match(badge.innerHTML, /Sin conexión · listo para sincronizar/);
  assert.doesNotMatch(badge.innerHTML, /Sincronizando|\b2\b/);

  navigator.onLine = true;
  now = 2000;
  await statusContext.testStatus.updateGlobalSyncStatus();
  assert.equal(badge.hidden, true);
  assert.equal(pendingTimer.delay, 60000);

  const closure = { entity: "rpc:replay_table_session_change", status: "failed", consumptionConflict: "session-a",
    error: "400 · P0001 · El consumo cambió. Actualiza la cuenta antes de cobrar." };
  const savedQueue = queueStatus;
  for (const entry of [closure, { ...closure, consumptionConflict: undefined }]) {
    queueStatus = { ...savedQueue, pending: 0, failed: 1, issues: [entry] };
    const before = structuredClone(queueStatus);
    for (now of [3000, 63000]) {
      await statusContext.testStatus.updateGlobalSyncStatus();
      assert.equal(badge.hidden, true, "La conciliación no muestra un error ni una confirmación verde.");
      assert.equal(badge.title, "");
      assert.equal(retryButton.hidden, true);
      assert.deepEqual(queueStatus, before);
    }
    queueStatus = { ...queueStatus, failed: 2, issues: [entry, { entity: "rpc:record_session_payment", status: "failed", error: "Abono rechazado" }] };
    await statusContext.testStatus.updateGlobalSyncStatus();
    assert.equal(badge.hidden, false);
    assert.equal(retryButton.hidden, false);
    assert.match(badge.innerHTML, /1 operación por revisar.*abonos/);
    assert.match(badge.title, /Abono rechazado/);
    assert.doesNotMatch(badge.title, /P0001|consumo|replay_table_session_change/);
  }
  queueStatus = savedQueue;
  now = 62000;
  await statusContext.testStatus.updateGlobalSyncStatus();
  assert.equal(badge.hidden, true, "El tiempo no convierte pendientes en confirmados.");
  assert.equal(queueStatus.pending, 2);
  queueStatus = { ...queueStatus, pending: 0 };
  await statusContext.testStatus.updateGlobalSyncStatus();
  assert.match(badge.innerHTML, /Sincronizado/);
  assert.match(badge.className, /is-synced/);
  await statusContext.testStatus.updateGlobalSyncStatus();
  assert.match(badge.innerHTML, /Sincronizado/, "El verde permanece hasta una nueva desconexión.");

  navigator.onLine = false;
  await statusContext.testStatus.updateGlobalSyncStatus();
  assert.match(badge.innerHTML, /Sin conexión/);

  queueStatus = { ...queueStatus, failed: 1, issues: [{ entity: "record_sale", status: "failed", error: "rechazada" }] };
  await statusContext.testStatus.updateGlobalSyncStatus();
  assert.match(badge.innerHTML, /Error de sincronización/,
    "Una falla real no se oculta detrás del estado visual.");

  const legacyNotice = { entity: "table_sessions", status: "conflict", operationId: "old-account",
    error: "406 · PGRST116 · Cannot coerce the result to a single JSON object · The result contains 0 rows" };
  queueStatus = { ...queueStatus, failed: 0, conflict: 1, issues: [legacyNotice] };
  const original = structuredClone(queueStatus);
  await statusContext.testStatus.updateGlobalSyncStatus();
  assert.match(badge.innerHTML, /Error de sincronización/);
  assert.match(badge.title, /PGRST116/);
  assert.deepEqual(queueStatus, original, "El cambio visual no elimina ni modifica la operación pendiente.");
  queueStatus = { ...queueStatus, failed: 1,
    issues: [legacyNotice, { entity: "menu_items", status: "failed", error: "Producto rechazado" }] };
  await statusContext.testStatus.updateGlobalSyncStatus();
  assert.match(badge.innerHTML, /2 operaciones por revisar/);
  assert.match(badge.title, /Producto rechazado/);
  assert.match(badge.title, /PGRST116/);
  for (const error of ["400 · Importe inválido", "406 · PGRST116 · The result contains 2 rows"]) {
    queueStatus = { ...queueStatus, failed: 0, conflict: 1,
      issues: [{ entity: "table_sessions", status: "conflict", error }] };
    await statusContext.testStatus.updateGlobalSyncStatus();
    assert.match(badge.innerHTML, /Error de sincronización/, "Los demás errores siguen visibles.");
  }

  assert.match(html, /data-toggle-user-pin aria-label="Mostrar PIN"/);
  assert.match(css, /\.user-pin-toggle \{/);
  pinContext.testPin.toggleUserPinVisibility(toggle);
  assert.equal(pin.type, "text");
  assert.equal(toggle.attributes["aria-label"], "Ocultar PIN");
  pinContext.testPin.toggleUserPinVisibility(toggle);
  assert.equal(pin.type, "password");
  pinContext.testPin.toggleUserPinVisibility(toggle);
  pinContext.testPin.resetUserPinVisibility(form);
  assert.equal(pin.type, "password");
  assert.equal(toggle.attributes["aria-label"], "Mostrar PIN");

  console.log("PASS conexión, pendientes nunca confirmados por tiempo, errores visibles y PIN");
})().catch((error) => { console.error(error); process.exitCode = 1; });

{
 const inventoryBadge={hidden:false,innerHTML:'46 cambios pendientes'},start=source.indexOf('  const setInventorySyncStatus ='),end=source.indexOf('  const readAppsScriptOutbox =',start);
 const context=vm.createContext({$:()=>inventoryBadge,icon:String,escapeHTML:String,refreshIcons(){}});
 vm.runInContext(source.slice(start,end)+';globalThis.setStatus=setInventorySyncStatus;',context);
 context.setStatus('46 cambios pendientes','pending','refresh-cw');assert.equal(inventoryBadge.hidden,true);assert.equal(inventoryBadge.innerHTML,'');
 context.setStatus('Movimiento rechazado','error','cloud-off');assert.equal(inventoryBadge.hidden,false);assert.match(inventoryBadge.innerHTML,/Movimiento rechazado/);
 assert.match(html,/id="inventorySyncStatus" hidden/);
}
