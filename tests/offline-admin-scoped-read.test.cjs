const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '..', 'app.js'), 'utf8');
const from = source.indexOf('  const pendingAdminReadScope =');
const to = source.indexOf('  const setScopedAdminRead =', from);
assert.ok(from > 0 && to > from);
const context = vm.createContext({});
vm.runInContext(source.slice(from, to) + ';globalThis.api={pendingAdminReadScope,mergePendingAdminRows}', context);
const { pendingAdminReadScope, mergePendingAdminRows } = context.api;
const cached = { requests: [{ id: 'request-a', status: 'acknowledged' }], sessions: [
  { id: 'a', payer_name: 'Cliente pendiente', session_items: [{ id: 'item-a', quantity: 2, unit_price: 4500 }] },
  { id: 'b', session_items: [{ id: 'item-b', quantity: 1, unit_price: 3000 }] }
] };
const remote = { requests: [{ id: 'request-a', status: 'pending' }, { id: 'request-b', status: 'pending' }],
  sessions: [{ id: 'a', session_items: [] }, { id: 'b', session_items: [{ id: 'item-b', quantity: 4, unit_price: 3000 }] }, { id: 'c', session_items: [] }] };
const record = (entity, recordIds, sessionIds = [], sessionStatus = '') => ({ entity, recordIds, sessionIds, sessionStatus });
let scope = pendingAdminReadScope(cached, { blockingRecords: [record('session_items', ['item-a'], ['a'])] });
assert.equal(scope.safe, true);
let merged = mergePendingAdminRows(remote, cached, scope);
assert.equal(merged.sessions.find(row => row.id === 'a').session_items[0].quantity * 4500, 9000);
assert.equal(merged.sessions.find(row => row.id === 'b').session_items[0].quantity, 4);
assert.ok(merged.sessions.some(row => row.id === 'c'));
scope = pendingAdminReadScope(cached, { blockingRecords: [record('table_sessions', ['a'], [], 'closed')] });
assert.equal(mergePendingAdminRows(remote, cached, scope).sessions.some(row => row.id === 'a'), false);
scope = pendingAdminReadScope({ ...cached, sessions: [] }, { blockingRecords: [record('table_sessions', ['a'], [], 'closed')] });
assert.equal(scope.safe, true, 'El cierre pendiente no reaparece al caducar una lapida temporal.');
scope = pendingAdminReadScope(cached, { blockingRecords: [record('rpc:acknowledge_service_requests', ['request-a'])] });
merged = mergePendingAdminRows(remote, cached, scope);
assert.equal(merged.requests.find(row => row.id === 'request-a').status, 'acknowledged');
assert.ok(merged.requests.some(row => row.id === 'request-b'));
assert.equal(pendingAdminReadScope(null, { blockingRecords: [record('session_items', ['item-a'], ['a'])] }).safe, true,'Sin copia local, la cola conserva el cambio y se muestra el estado actual del servidor.');
assert.equal(pendingAdminReadScope(cached, { blockingRecords: [record('session_items', ['unknown-item'])] }).safe, false);
assert.equal(pendingAdminReadScope(cached, { blockingRecords: null }).safe, false);
scope = pendingAdminReadScope(cached, { blockingRecords: [record('rpc:record_session_payment', ['payment-a'], ['a'])] });
assert.equal(scope.safe,true);assert.equal(mergePendingAdminRows(remote,cached,scope).sessions.find(row=>row.id==='a').session_items[0].quantity,2);
scope = pendingAdminReadScope(cached, { blockingRecords: [record('rpc:replay_table_session_change', ['a'], ['a'],'closed')] });
assert.equal(scope.safe,true);assert.equal(mergePendingAdminRows(remote,cached,scope).sessions.some(row=>row.id==='a'),false);
scope = pendingAdminReadScope({requests:[],sessions:[]}, {blockingRecords:[record('table_sessions',['old-account'])]});
assert.equal(scope.safe,true,'Un conflicto antiguo identificado sin copia local no congela las demás cuentas.');
assert.equal(mergePendingAdminRows(remote,{requests:[],sessions:[]},scope).sessions.length,3);
scope = pendingAdminReadScope({requests:[],sessions:[]}, {blockingRecords:[record('table_sessions',['a'])]});
assert.equal(mergePendingAdminRows(remote,{requests:[],sessions:[]},scope).sessions.find(row=>row.id==='a').id,'a','Sin copia local se muestra la lectura remota; la operación sigue en la cola.');
const live={requests:[],sessions:[{id:'a',payer_name:'Nombre remoto',session_items:[{id:'item-a',quantity:7,unit_price:4500},{id:'item-remote',quantity:1,unit_price:9000}],session_payments:[{id:'remote-payment',amount:5000}]}]};
scope=pendingAdminReadScope(cached,{blockingRecords:[{...record('table_sessions',['a']),method:'PATCH',changedFields:['payer_name']}]});
merged=mergePendingAdminRows(live,cached,scope);
assert.equal(merged.sessions[0].payer_name,'Cliente pendiente');
assert.equal(merged.sessions[0].session_items[0].quantity,7,'Un nombre pendiente no congela consumos recientes de la misma cuenta.');
assert.equal(merged.sessions[0].session_items.length,2);
assert.equal(merged.sessions[0].session_payments[0].id,'remote-payment');
scope=pendingAdminReadScope(cached,{blockingRecords:[{...record('session_items',['item-a'],['a']),method:'PATCH',changedFields:['quantity']}]});
merged=mergePendingAdminRows(live,cached,scope);
assert.equal(merged.sessions[0].session_items.find(i=>i.id==='item-a').quantity,2);
assert.ok(merged.sessions[0].session_items.some(i=>i.id==='item-remote'),'Solo se protege la línea pendiente, no toda la cuenta.');
assert.equal(merged.sessions[0].session_payments[0].amount,5000);
console.log('Lectura por cuenta y campo: conserva pendientes y muestra cambios recientes de la misma cuenta y otras cuentas.');

for (const status of ['failed', 'conflict']) {
  const rejected = { ...record('rpc:replay_table_session_change', ['a'], ['a'], 'closed'), status };
  scope = pendingAdminReadScope(cached, { blockingRecords: [rejected] });
  const current = mergePendingAdminRows(live, cached, scope).sessions.find(row => row.id === 'a');
  assert.ok(current?.session_items.some(item => item.id === 'item-remote'),
    'Si se rechaza el cierre, las líneas nuevas requieren revisión y no se deben ocultar.');
}

{
  const messages = [];
  const current = {id:'a',status:'open',session_items:[{id:'line',quantity:1,unit_price:500}],session_payments:[]};
  const env = vm.createContext({ state:{checkoutClosures:{}}, sessionPaid:r=>r.session_payments.reduce((sum,p)=>sum+p.amount,0),
    sessionTotals:()=>({total:500}), navigator:{serviceWorker:{controller:{postMessage:m=>messages.push(m)}}} });
  const block = (a,b) => source.slice(source.indexOf('  const '+a+' ='), source.indexOf('  const '+b+' ='));
  vm.runInContext(block('checkoutLinesSignature','checkoutReceiptCovers') + block('retryVerifiedClosures','loadAdminData')
    + ';globalThis.retry=retryVerifiedClosures;globalThis.signature=checkoutSessionSignature;',env);
  env.state.checkoutClosures.a = {signature:env.signature(current),closedAt:'time'};
  const rejected = {entity:'rpc:replay_table_session_change',sessionIds:['a'],sessionStatus:'closed',status:'failed',rejectedClosure:'time'};
  const resolution = {entity:'service_requests',requestResolution:true,recordIds:[]};
  assert.equal(pendingAdminReadScope(cached,{blockingRecords:[rejected,resolution]}).safe,true);
  for (const row of [{...current,session_items:[{...current.session_items[0],id:'other'}]},
    {...current,session_payments:[{amount:10}]},{...current,session_payments:undefined},{...current,status:'closed'}]) {
    env.retry([rejected],{sessions:[row]},'staff');
  }
  assert.equal(messages.length,0);
  env.retry([rejected],{sessions:[current]},'staff');
  assert.equal(messages.length,1);
  assert.equal(messages[0].sessionId,'a');
}
