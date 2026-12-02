const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
const slice = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

test('healthy chat reads only reconcile periodically while explicit events and fallback remain immediate', async () => {
  let now = 0, reads = 0;
  const state = { page:'client',currentTable:{id:'table',qr_code:'code'},currentSession:{id:'session'},clientRealtimeConnected:true,adminChats:new Map() };
  const context = vm.createContext({ state,document:{hidden:false},CHAT_SYNC_INTERVAL_MS:1200, Map,
    Date:class extends Date {static now(){return now;}}, window:{setTimeout},fetchChatMessages:async()=>{reads++;return true;} });
  vm.runInContext(slice('  const createReadBudget =','  const state =') + ';state.readBudget=createReadBudget();' + slice('  const chatReads =','  const persistChatMessage =')+';globalThis.read=loadChatMessages;', context);
  for(now=0;now<60000;now+=1200)await context.read(undefined,undefined,{periodic:true});
  assert.ok(reads<=10,'Connected realtime should replace most repeated idle chat requests: '+reads);
  const before=reads;
  await context.read();assert.equal(reads,before+1,'A realtime event or user action bypasses the periodic budget.');
  state.clientRealtimeConnected=false;now+=1200;
  await context.read(undefined,undefined,{periodic:true});assert.equal(reads,before+2,'A disconnected channel immediately restores the 1.2 second reader.');
  console.log('Chat checks per idle connected minute:',before,'(previously 50); event and fallback preserved');
});
