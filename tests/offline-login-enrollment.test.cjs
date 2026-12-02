const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const startServer = require('./helpers/online-login-server.cjs');

test('local enrollment accepts only online credentials and stores the server profile instead of client privileges', async t => {
  const username = 'test_' + randomUUID().slice(0, 12), pin = '643821';
  const canonical = { id: randomUUID(), username, full_name: 'Staff', role: 'waiter', is_active: true, is_developer: false };
  const developer = { id:randomUUID(),username:username+'_dev',full_name:'Technical',role:'boss',is_active:true,is_developer:true };
  const port = await new Promise(resolve => { const probe = http.createServer().listen(0, '127.0.0.1', () => { const n=probe.address().port; probe.close(()=>resolve(n)); }); });
  const server = startServer(path.resolve(__dirname, '..'), port, [
    { username, pin, token:'canonical-session', user:canonical },
    { username:developer.username, pin, token:'canonical-dev-session', user:developer },
    { username:username+'_mismatch', pin, token:'mismatch-session', user:canonical }
  ]);
  const send = async payload => {
    const response = await fetch(`http://127.0.0.1:${port}/__tienda_napoles_login`, { method:'POST', headers:{Origin:`http://127.0.0.1:${port}`,'Content-Type':'application/json','X-Tienda-Napoles-Login':'1'}, body:JSON.stringify(payload) });
    return {status:response.status,body:await response.json()};
  };
  t.after(async()=>{for(const name of [username,developer.username])try{await send({action:'forget',username:name});}catch{}server.kill();});
  for(let n=0;n<80;n++){try{if((await fetch(`http://127.0.0.1:${port}/__tienda_napoles_login_health`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
  const forged = { ...canonical, role:'boss', is_developer:true };
  for (const wrong of [null, '', '000000']) {
    const rejected = await send({action:'enroll',username,pin:wrong,token:'forged',user:forged});
    assert.notEqual(rejected.status,200);
    assert.equal((await send({action:'verify',username,pin})).body.status,'missing');
  }
  assert.equal((await send({action:'enroll',username,pin,token:'forged',user:forged})).status,200);
  const verified = await send({action:'verify',username,pin});
  assert.equal(verified.body.status,'ok');
  assert.equal(verified.body.token,'canonical-session');
  assert.deepEqual(verified.body.user,canonical);
  assert.notEqual((await send({action:'enroll',username:username+'_mismatch',pin,user:forged})).status,200);
  assert.equal((await send({action:'enroll',username:developer.username,pin,user:canonical})).status,200);
  assert.deepEqual((await send({action:'verify',username:developer.username,pin})).body.user,developer,'Real developer privileges come only from online verification.');
});
