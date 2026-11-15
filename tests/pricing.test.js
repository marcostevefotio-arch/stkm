const test=require('node:test');
const assert=require('node:assert/strict');
const {ALL_MODULES,DEFAULT_PLANS,getPlanModules,getTermPrice,withIncludedSubscriptionModules}=require('../src/config/pricing');

test('default Starter and Ultimate plans expose all three configured prices',()=>{
 const starter=DEFAULT_PLANS.find(plan=>plan.code==='starter');
 const ultimate=DEFAULT_PLANS.find(plan=>plan.code==='ultimate');
 assert.deepEqual([starter.monthly_price,starter.annual_price,starter.biennial_price],[15000,150000,280000]);
 assert.deepEqual([ultimate.monthly_price,ultimate.annual_price,ultimate.biennial_price],[25000,350000,600000]);
 assert.equal(ultimate.is_active,true);
});

test('Customized has a price for every billable module and billing interval',()=>{
 const customized=DEFAULT_PLANS.find(plan=>plan.code==='customized');
 assert.equal(customized.is_active,true);
 assert.deepEqual(customized.included_modules,ALL_MODULES);
 for(const module of ALL_MODULES.filter(module=>module!=='reports')){
  assert.deepEqual(Object.keys(customized.module_prices[module]),['monthly','annual','biennial']);
 }
 assert.equal(customized.module_prices.reports,undefined);
 assert.deepEqual(customized.module_prices.stock,{monthly:12000,annual:120000,biennial:240000});
 assert.deepEqual(customized.module_prices.procurement,{monthly:10000,annual:120000,biennial:240000});
 assert.equal(getTermPrice(customized,'monthly',['stock','procurement'],1),22000);
 assert.equal(getTermPrice(customized,'annual',['stock','procurement'],1),240000);
 assert.equal(getTermPrice(customized,'biennial',['stock','procurement'],1),480000);
});

test('Rapports & analyses is included free in every plan',()=>{
 const customized=DEFAULT_PLANS.find(plan=>plan.code==='customized');
 for(const plan of DEFAULT_PLANS)assert.ok(getPlanModules(plan).includes('reports'),plan.code);
 assert.ok(getPlanModules({plan_type:'customized',included_modules:'["stock"]'}).includes('reports'));
 assert.equal(getTermPrice({...customized,module_prices:{...customized.module_prices,reports:{monthly:9999}}},'monthly',['stock','reports'],1),12000);
 assert.throws(()=>getTermPrice(customized,'monthly',['reports'],1),/au moins une fonctionnalité/);
 assert.equal(withIncludedSubscriptionModules('["stock","procurement","sales","cash"]'),'["stock","procurement","sales","cash","reports"]');
 assert.equal(withIncludedSubscriptionModules(['stock','reports']),'["stock","reports"]');
 assert.equal(withIncludedSubscriptionModules(null),null);
});
