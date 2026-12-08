// Offline tests; no real DB, website, or credentials are used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const clone = x => JSON.parse(JSON.stringify(x));
let inventory, stores, calls;
const pool = { async query(sql, args) {
  if (sql.startsWith('SELECT * FROM products WHERE id')) return {rows: inventory.filter(p=>p.id===args[0]).map(clone)};
  if (sql.startsWith('SELECT id FROM products WHERE LOWER')) return {rows: inventory.filter(p=>p.id!==args[1] && p.sku.toLowerCase()===args[0])};
  if (sql.startsWith('SELECT id FROM products WHERE ')) { const col=sql.match(/WHERE (\w+) =/)[1]; return {rows: inventory.filter(p=>p.id!==args[1] && p[col]===args[0])}; }
  if (sql.startsWith('UPDATE products SET ')) { const col=sql.match(/SET (\w+) =/)[1]; inventory.find(p=>p.id===args[1])[col]=args[0]; return {rows:[]}; }
  throw new Error('Unexpected DB query: '+sql);
}};
function fakeClient(label) { return {
  async get(path, opts={}) {
    if (path==='/products') return {data:clone(stores[label].filter(r=>r.sku.toLowerCase()===String(opts.params.sku).toLowerCase()))};
    if (path==='/products/categories') return {data:[{id:8,name:'Cables',parent:0}]};
    const id=Number(path.split('/').pop()); const item=stores[label].find(p=>p.id===id);
    if (!item) throw new Error('missing '+label+' '+id);
    return {data:clone(item)};
  },
  async put(path, payload) { const id=Number(path.split('/').pop()); const item=stores[label].find(p=>p.id===id); if (!item) throw new Error('not found'); calls.push({label,method:'PUT',id,payload:clone(payload)}); Object.assign(item,clone(payload)); return {data:clone(item)}; },
  async post(path,payload) { calls.push({label,method:'POST',path}); throw new Error('Unexpected create'); }
}; }
const oldLoad=Module._load;
Module._load=function(name,parent,...rest) {
  if (name==='axios') return {create:({baseURL})=>fakeClient(baseURL.includes('voltbank')?'VoltBank':'Electrox')};
  if (name==='../config/db') return pool;
  if (name==='dotenv') return {config(){}};
  return oldLoad.call(this,name,parent,...rest);
};
const {syncProductToWoo}=require('../src/controllers/wooSync');
const {makePlan,applyRow}=require('../src/scripts/reconcileWebsiteSkus');
Module._load=oldLoad;
Object.assign(process.env,{WC_STORE_URL:'https://electrox.invalid',WC_CONSUMER_KEY:'test',WC_CONSUMER_SECRET:'test',VB_STORE_URL:'https://voltbank.invalid',VB_CONSUMER_KEY:'test',VB_CONSUMER_SECRET:'test'});
function reset({linked=true,history=true}={}) {
  inventory=[{id:1,sku:'NEW-001',name:'USB Cable',category:'Cables',woo_product_id:101,voltbank_product_id:linked?202:null,sku_sync_history:history?['OLD-001']:[],sync_to_website:true}];
  stores={Electrox:[{id:101,sku:'OLD-001',name:'USB Cable'}],VoltBank:[{id:202,sku:'OLD-001',name:'USB Cable'}]}; calls=[];
}
test('updates different saved IDs in both stores without creating products',async()=>{reset(); await syncProductToWoo({...inventory[0],_allowCreate:false}); assert.equal(stores.Electrox[0].sku,'NEW-001'); assert.equal(stores.VoltBank[0].sku,'NEW-001'); assert.equal(inventory[0].voltbank_product_id,202); assert.ok(calls.every(c=>c.method==='PUT'&&c.id===(c.label==='Electrox'?101:202)));});
test('finds previous VoltBank SKU and stores its independent ID',async()=>{reset({linked:false});await syncProductToWoo({...inventory[0],_allowCreate:false});assert.equal(inventory[0].voltbank_product_id,202);assert.equal(stores.VoltBank[0].sku,'NEW-001');});
test('does not create a duplicate or overwrite an existing target SKU',async()=>{reset();stores.VoltBank.push({id:303,sku:'NEW-001',name:'Different product'});await assert.rejects(syncProductToWoo({...inventory[0],_allowCreate:false}),/VoltBank/);assert.equal(stores.VoltBank[0].sku,'OLD-001');assert.ok(calls.every(c=>c.label!=='VoltBank'));assert.equal(stores.Electrox[0].sku,'NEW-001');});
test('old SKU without history requires explicit name review, then SKU-only apply',async()=>{reset({linked:false,history:false});const [row]=makePlan(inventory,stores.VoltBank,'VoltBank');assert.equal(row.status,'review');assert.equal(row.websiteId,202);await applyRow(fakeClient('VoltBank'),row);assert.equal(inventory[0].voltbank_product_id,202);assert.equal(stores.VoltBank[0].sku,'NEW-001');assert.deepEqual(Object.keys(calls[0].payload).sort(),['meta_data','sku']);});
test('reconciliation does not map ambiguous names or another inventory marker',()=>{reset({linked:false,history:false});stores.VoltBank.push({id:303,sku:'OTHER',name:'USB Cable'});assert.equal(makePlan(inventory,stores.VoltBank,'VoltBank')[0].status,'conflict');stores.VoltBank.pop();stores.VoltBank[0].meta_data=[{key:'electrox_inventory_product_id',value:'9'}];assert.equal(makePlan(inventory,stores.VoltBank,'VoltBank')[0].status,'conflict');});
