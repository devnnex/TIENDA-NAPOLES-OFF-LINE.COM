const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../app.js'),'utf8');
test('buscar repetidamente conserva el indice y una edicion del catalogo invalida codigos y duplicados',()=>{
 let reads=0;
 const state={items:Array.from({length:10000},(_,i)=>({id:String(i),get barcode(){reads++;return '00'+i;},is_active:true}))};
 const start=source.indexOf('  let barcodeCatalogItems ='),end=source.indexOf('  const queueBarcodeInput =',start);
 assert.ok(start>=0&&end>start);
 const context=vm.createContext({state});vm.runInContext(source.slice(start,end)+';globalThis.lookup=code=>getBarcodeCatalog().get(code);',context);
 for(let i=0;i<200;i++)assert.equal(context.lookup('009999')[0].id,'9999');
 assert.equal(reads,10000,'A catalog of 10000 products is read once for 200 scans.');
 state.items=state.items.map(item=>item.id==='9999'?{id:'9999',barcode:'NEW',is_active:true}:item);
 assert.equal(context.lookup('009999'),undefined);assert.equal(context.lookup('NEW')[0].id,'9999');
 state.items=[...state.items,{id:'duplicate',barcode:'NEW',is_active:true}];
 assert.equal(context.lookup('NEW').length,2,'An ambiguous code cannot select an arbitrary product.');
 state.items=state.items.map(item=>item.id==='duplicate'?{...item,is_active:false}:item);
 assert.equal(context.lookup('NEW').length,1);
});
