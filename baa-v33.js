'use strict';
// V33 BAA receiving and inventory. Isolated from Newstart and accounting.
const crypto=require('crypto');
const ExcelJS=require('exceljs');
module.exports=function(app,{read,write,priceSheets,priceFor,auth,manager,norm}){
 const json=require('express').json({limit:'128kb'});
 const key='v33-receiving-ledger';
 const empty=()=>({reports:[],inventory:{},movements:[],recoveries:[],matches:[],reportRecycleBin:[],activeId:null,updatedAt:null});
 let busy=false;
 async function state(){const s={...empty(),...await read(key,empty())};s.reportRecycleBin=Array.isArray(s.reportRecycleBin)?s.reportRecycleBin:[];return s;}
 const stamp=()=>new Date().toISOString();
 // Source-level balances are reconciled to the existing authoritative part totals.
 // Historical transfers without source metadata cannot be assigned to a vendor reliably.
 function buckets(s){
  if(s.sourceBuckets&&typeof s.sourceBuckets==='object')return s.sourceBuckets;
  const b={};const add=(part,source,qty)=>{if(!part||!source||!qty)return;const k=part+'\u0001'+source;b[k]=(b[k]||0)+qty;};
  for(const m of s.movements||[]){const q=Number(m.qty)||0;if(q<=0)continue;
   if(m.action==='intake')add(m.part,m.supplierName||((s.reports||[]).find(r=>r.id===m.reportId)?.supplierName)||m.source||'Unassigned historical',q);
   else if(m.action==='manual-add')add(m.part,m.reason||'Manual adjustment',q);
   else if(m.action==='manager-correction-add')add(m.part,'Unassigned historical',q);
  }
  const parts=new Set([...Object.keys(s.inventory||{}),...Object.keys(b).map(k=>k.split('\u0001')[0])]);
  for(const part of parts){const target=Number(s.inventory[part]||0),keys=Object.keys(b).filter(k=>k.startsWith(part+'\u0001'));let sum=keys.reduce((n,k)=>n+b[k],0);
   if(sum>target){ // Source-free historical deductions cannot be attributed safely.
    for(const k of keys)delete b[k];if(target)add(part,'Unassigned historical',target);
   }else if(sum<target)add(part,'Unassigned historical',target-sum);
  }
  s.sourceBuckets=Object.fromEntries(Object.entries(b).filter(([,q])=>q>0));return s.sourceBuckets;
 }
 function sourceRows(s){return Object.entries(buckets(s)).filter(([,qty])=>qty>0).map(([k,qty])=>{const [part,source]=k.split('\u0001');return {part,source,qty};}).sort((a,b)=>a.part.localeCompare(b.part)||a.source.localeCompare(b.source));}
 function changeBucket(s,part,source,delta){const b=buckets(s),k=part+'\u0001'+source,n=(b[k]||0)+delta;if(n<0)fail('Insufficient inventory for this supplier / reason',409);if(n)b[k]=n;else delete b[k];}

 const positive=(n,max=100000)=>Number.isSafeInteger(Number(n))&&Number(n)>0&&Number(n)<=max;
 const safePart=s=>/^[A-Z0-9._-]{1,60}$/.test(norm(s));
 function scrapCost(r){return r.scrapPieces===null||r.scrapPieces===undefined?0:(Number.isFinite(Number(r.scrapUnitPrice))&&r.scrapUnitPrice!==null&&r.scrapUnitPrice!==undefined?Number(r.scrapUnitPrice)*r.scrapPieces:0);}
 function purchaseRows(r){const rows=[...r.items];if(r.scrapPieces!==null&&r.scrapPieces!==undefined&&r.scrapPieces>0&&r.scrapUnitPrice!==null&&r.scrapUnitPrice!==undefined)rows.push({part:'SCRAP',qty:r.scrapPieces,purchasePrice:Number(r.scrapUnitPrice)});return rows;}
 function projections(r){const good=r.items.filter(x=>x.kind==='good'),hold=r.items.filter(x=>x.kind==='not-on-buy-list');const goodQty=good.reduce((s,x)=>s+x.qty,0),holdQty=hold.reduce((s,x)=>s+x.qty,0);const sales=good.reduce((s,x)=>s+x.qty*x.salePrice,0)+holdQty*10;const unknown=r.items.some(x=>x.purchasePrice===null);const scrapUnknown=r.scrapPieces!==null&&r.scrapPieces>0&&(r.scrapUnitPrice===null||r.scrapUnitPrice===undefined);const costs=unknown||scrapUnknown?null:r.items.reduce((s,x)=>s+x.qty*x.purchasePrice,0)+scrapCost(r);return {good:goodQty,notOnBuyList:holdQty,scrap:r.scrapPieces,estimatedScrapLbs:r.scrapPieces===null?null:r.scrapPieces*14,totalReceived:goodQty+holdQty+(r.scrapPieces||0),projectedSales:Math.round(sales*100)/100,purchaseCosts:costs===null?null:Math.round(costs*100)/100,projectedProfit:costs===null?null:Math.round((sales-costs)*100)/100,marginPercent:costs===null||!sales?null:Math.round((sales-costs)/sales*10000)/100,pricingVerificationRequired:unknown||scrapUnknown,scrapPurchaseCost:Math.round(scrapCost(r)*100)/100,scrapUnitPrice:r.scrapUnitPrice??null};}
 async function suppliers(){const su=(process.env.SUPABASE_URL||'').replace(/\/$/,''),sk=process.env.SUPABASE_SECRET_KEY||process.env.SUPABASE_SERVICE_ROLE_KEY||'',bucket=process.env.PAL_SUPABASE_BUCKET||'pal-private-documents';if(!su||!sk)return [];const headers={apikey:sk,Authorization:'Bearer '+sk,'Content-Type':'application/json'};const prefix='born-again-air/core-suppliers/';const r=await fetch(`${su}/storage/v1/object/list/${encodeURIComponent(bucket)}`,{method:'POST',headers,body:JSON.stringify({prefix,limit:1000})});if(!r.ok)throw Error('Supplier list unavailable');const ids=(await r.json()).map(x=>x.name).filter(x=>/^[a-f0-9]{24}\.json$/.test(x));const results=await Promise.all(ids.map(async id=>{const x=await fetch(`${su}/storage/v1/object/${bucket}/${prefix}${id}`,{headers});return x.ok?x.json():null;}));return results.filter(Boolean);}
 async function purchase(supplier,part){if(!supplier||supplier.id==='found-in-shop')return null;if(supplier.pricingType==='flat')return Number(supplier.flatRate);if(!supplier.priceList?.path)return null;const su=(process.env.SUPABASE_URL||'').replace(/\/$/,''),sk=process.env.SUPABASE_SECRET_KEY||process.env.SUPABASE_SERVICE_ROLE_KEY||'',bucket=process.env.PAL_SUPABASE_BUCKET||'pal-private-documents';const response=await fetch(`${su}/storage/v1/object/${bucket}/${supplier.priceList.path}`,{headers:{apikey:sk,Authorization:'Bearer '+sk}});if(!response.ok)return null;const buffer=Buffer.from(await response.arrayBuffer());let rows=[];if(/\.csv$/i.test(supplier.priceList.filename)){rows=buffer.toString('utf8').split(/\r?\n/).map(x=>x.split(','));}else{const wb=new ExcelJS.Workbook();await wb.xlsx.load(buffer);rows=wb.worksheets[0]?.getSheetValues().filter(Boolean).map(r=>r.slice(1).map(v=>typeof v==='object'?(v?.result??v?.text??''):v))||[];}const header=rows.findIndex(r=>r.some(x=>/part|sku|core/i.test(String(x)))&&r.some(x=>/price|cost|rate/i.test(String(x))));if(header<0)return null;const partCol=rows[header].findIndex(x=>/part|sku|core/i.test(String(x))),priceCol=rows[header].findIndex(x=>/price|cost|rate/i.test(String(x)));const values=rows.slice(header+1).filter(r=>norm(r[partCol])===norm(part)).map(r=>Number(String(r[priceCol]??'').replace(/[$,]/g,''))).filter(x=>Number.isFinite(x)&&x>=0);return new Set(values).size===1?values[0]:null;}
 async function mutate(res,fn){if(busy)return res.status(409).json({error:'Another receiving change is in progress. Retry.'});busy=true;try{const s=await state(),out=await fn(s);s.updatedAt=stamp();await write(key,s);res.json(out??{ok:true});}catch(e){res.status(e.status||400).json({error:e.message});}finally{busy=false;}}
 const fail=(message,status=400)=>{const e=Error(message);e.status=status;throw e;};
 app.get('/api/baa/v33',manager,async(_req,res)=>{try{const s=await state();res.set('Cache-Control','no-store');res.json({...s,inventoryRows:sourceRows(s),reports:s.reports.map(r=>({...r,projection:projections(r)})),suppliers:await suppliers()});}catch(e){res.status(500).json({error:e.message});}});
 // BAA supplier report recycle bin: same 14-day retention and PIN as existing BAA box recycle flow.
 const reportRecycleMs=14*24*60*60*1000;
 const reportPin=req=>String(req.body?.pin??'').trim()==='225';
 function purgeReportBin(s){const now=Date.now();s.reportRecycleBin=s.reportRecycleBin.filter(x=>Date.parse(x.expiresAt)>now);}
 app.get('/api/baa/v33/report-recycle-bin',manager,async(req,res)=>{try{const s=await state();purgeReportBin(s);await write(key,s);res.json(s.reportRecycleBin.map(({report,...entry})=>({...entry,name:report.name,supplierName:report.supplierName})));}catch(e){res.status(500).json({error:e.message});}});
 app.post('/api/baa/v33/reports/:id/recycle',manager,json,async(req,res)=>mutate(res,async s=>{if(!reportPin(req))fail('Incorrect management PIN',403);purgeReportBin(s);const i=s.reports.findIndex(r=>r.id===req.params.id);if(i<0)fail('Supplier report not found',404);if(s.activeId===req.params.id)fail('Finish this supplier supply before recycling its report',409);const [report]=s.reports.splice(i,1);const deletedAt=stamp(),expiresAt=new Date(Date.now()+reportRecycleMs).toISOString();s.reportRecycleBin.push({id:report.id,report,deletedAt,expiresAt});return {ok:true,expiresAt};}));
 app.post('/api/baa/v33/reports/:id/restore',manager,json,async(req,res)=>mutate(res,async s=>{purgeReportBin(s);const i=s.reportRecycleBin.findIndex(x=>x.id===req.params.id);if(i<0)fail('Report not found in recycling bin',404);const [entry]=s.reportRecycleBin.splice(i,1);if(s.reports.some(r=>r.id===entry.id))fail('Report already exists',409);s.reports.push(entry.report);return {ok:true};}));
 app.post('/api/baa/v33/start',manager,json,async(req,res)=>mutate(res,async s=>{if(s.activeId)fail('Finish the active supplier supply first',409);const all=await suppliers(),supplier=all.find(x=>x.id===req.body.supplierId);if(!supplier&&!['found-in-shop','no-supplier'].includes(req.body.supplierId))fail('Choose a saved supplier');const now=stamp(),id=crypto.randomUUID(),name=req.body.supplierId==='no-supplier'?'No Supplier':supplier?.name||'Found in Shop';const r={id,supplierId:req.body.supplierId==='no-supplier'?'no-supplier':supplier?.id||'found-in-shop',supplierName:name,name:name+' - '+new Date(now).toLocaleDateString('en-US'),status:'in-progress',startedAt:now,finishedAt:null,scrapPieces:null,scrapUnitPrice:supplier?(supplier.pricingType==='flat'?Number(supplier.flatRate):7.5):null,items:[]};s.reports.push(r);s.activeId=id;return {report:r};}));
 app.post('/api/baa/v33/finish',manager,json,async(req,res)=>mutate(res,async s=>{const r=s.reports.find(x=>x.id===s.activeId);if(!r)fail('No active supplier report',409);if(r.supplierId==='no-supplier'||/^gold$/i.test(String(r.supplierName||'').trim())){r.scrapPieces=0;r.status='completed';r.finishedAt=stamp();s.activeId=null;return {report:{...r,projection:projections(r)}};}const n=Number(req.body.scrapPieces);if(req.body.scrapPieces===''||req.body.scrapPieces==null||!Number.isSafeInteger(n)||n<0||n>1000000)fail('Enter a whole scrap count (zero allowed)');if(r.scrapUnitPrice===undefined){const supplier=(await suppliers()).find(x=>x.id===r.supplierId);r.scrapUnitPrice=supplier?(supplier.pricingType==='flat'?Number(supplier.flatRate):7.5):null;}if(n>0&&(!Number.isFinite(r.scrapUnitPrice)||r.scrapUnitPrice<0))fail('Supplier scrap purchase price is missing');r.scrapPieces=n;r.status='completed';r.finishedAt=stamp();s.activeId=null;return {report:{...r,projection:projections(r)}};}));
 app.post('/api/baa/v33/intake',manager,json,async(req,res)=>mutate(res,async s=>{const r=s.reports.find(x=>x.id===s.activeId);if(!r)fail('Start a supplier report first',409);const part=norm(req.body.part),qty=Number(req.body.qty||1),kind=req.body.kind;if(!safePart(part)||!positive(qty)||!['good','not-on-buy-list'].includes(kind))fail('Valid part, quantity and category required');const ss=await suppliers(),supplier=ss.find(x=>x.id===r.supplierId);if(kind==='not-on-buy-list'&&/^gold$/i.test(r.supplierName.trim()))return {skipped:true,reason:'Gold discards are not recorded'};if(r.supplierId==='no-supplier')return {skipped:true,reason:'No Supplier mode does not track receiving'};const sheets=await priceSheets(),sale=priceFor(sheets.current,part,'').price;
 // Supplier agreement prices always take priority. For a missing part on a supplier's
 // per-part price list, pay 70% of the current 4 Seasons price, rounded to whole USD.
 // A missing/ambiguous 4 Seasons price is never estimated; flat-rate terms stay intact.
 let cost=await purchase(supplier,part);
 let purchasePriceSource=cost===null?'unverified':'supplier-agreement';
 if(cost===null&&supplier&&supplier.pricingType!=='flat'&&supplier.priceList?.path&&Number.isFinite(sale)&&sale>=0){
   cost=Math.round((sale*70/100)+Number.EPSILON);
   purchasePriceSource='70-percent-current-price-fallback';
 }
 // Double-missing mislabeled cores from a list-priced supplier are purchased at $7.50.
 if(cost===null&&kind==='not-on-buy-list'&&supplier&&supplier.pricingType!=='flat'&&(sale===null||!Number.isFinite(sale))){
   cost=7.5;purchasePriceSource='not-on-buy-list-flat-7.50';
 }if(kind==='good'&&(sale===null||!Number.isFinite(sale)))fail('Part is not on Current Price List. Use Not on Buy List');const item={id:crypto.randomUUID(),kind,part,qty,purchasePrice:cost,purchasePriceSource,salePrice:kind==='good'?sale:10,boxId:req.body.boxId||null,orderId:req.body.orderId||null,at:stamp()};r.items.push(item);if(kind==='not-on-buy-list'){buckets(s);s.inventory[part]=(s.inventory[part]||0)+qty;changeBucket(s,part,r.supplierName,qty);s.movements.push({id:crypto.randomUUID(),at:item.at,part,qty,action:'intake',source:r.name,supplierName:r.supplierName,reportId:r.id});}return {item,projection:projections(r)};}));
 app.post('/api/baa/v33/inventory',manager,json,async(req,res)=>mutate(res,async s=>{const part=norm(req.body.part),qty=Number(req.body.qty),source=String(req.body.reason||'Manual adjustment').trim().slice(0,200);if(!safePart(part)||!positive(qty)||!source)fail('Enter a part, positive quantity and source / reason');buckets(s);changeBucket(s,part,source,qty);s.inventory[part]=(s.inventory[part]||0)+qty;s.movements.push({id:crypto.randomUUID(),at:stamp(),part,qty,action:'manual-add',source,reason:source});s.matches=await matches(s);return {inventory:s.inventory};}));
 app.post('/api/baa/v33/inventory/edit',manager,json,async(req,res)=>mutate(res,async s=>{const part=norm(req.body.part),newPart=norm(req.body.newPart),source=String(req.body.source||'').trim(),newSource=String(req.body.newSource||'').trim().slice(0,200),quantity=Number(req.body.quantity);if(!safePart(part)||!safePart(newPart)||!source||!newSource||!Number.isSafeInteger(quantity)||quantity<0||quantity>100000)fail('Valid part, source and nonnegative whole quantity required');if(quantity===0&&!reportPin(req))fail('Deletion PIN required',403);const old=buckets(s)[part+'\u0001'+source];if(!old)fail('Inventory source row no longer exists',409);const delta=quantity-old;changeBucket(s,part,source,-old);if(quantity)changeBucket(s,newPart,newSource,quantity);s.inventory[part]=(s.inventory[part]||0)-old;if(!s.inventory[part])delete s.inventory[part];if(quantity)s.inventory[newPart]=(s.inventory[newPart]||0)+quantity;s.movements.push({id:crypto.randomUUID(),at:stamp(),part,qty:-old,action:'manager-correction-remove',source,reason:'Source-level inventory edit'});if(quantity)s.movements.push({id:crypto.randomUUID(),at:stamp(),part:newPart,qty:quantity,action:'manager-correction-add',source:newSource,reason:'Source-level inventory edit'});s.matches=await matches(s);return {inventory:s.inventory};}));
 async function matches(s){const sheets=await priceSheets();return Object.entries(s.inventory).filter(([,qty])=>qty>0).map(([part,qty])=>{const p=priceFor(sheets.current,part,'');return p.price===null?null:{part,qty,price:p.price,potentialSales:qty*p.price,additionalPotentialValue:qty*(p.price-10)};}).filter(Boolean);}
 app.post('/api/baa/v33/recheck',manager,json,async(req,res)=>mutate(res,async s=>{s.matches=await matches(s);return {matches:s.matches};}));
 // Manager may clear test recovery scoreboard rows without reversing completed box/inventory transfers.
 app.post('/api/baa/v33/recoveries/delete',manager,json,async(req,res)=>mutate(res,async s=>{if(!reportPin(req))fail('Deletion PIN required',403);const id=String(req.body.id||'');const index=s.recoveries.findIndex(x=>x.id===id);if(index<0)fail('Recovery record not found',404);const [removed]=s.recoveries.splice(index,1);s.movements.push({id:crypto.randomUUID(),at:stamp(),part:removed.part,qty:0,action:'recovery-report-delete',source:'Manager',reason:'Recovery report entry removed; inventory and box unchanged',recoveryId:id});return {ok:true};}));
 // Transfer matched cores to an existing draft Core Shipping box. Write the box first,
 // then the ledger; restore the box on ledger failure. This compensating write is not
 // a cross-process database transaction, so concurrent Render instances require a
 // transactional backend before production-scale multi-writer guarantees.
 app.post('/api/baa/v33/transfer',manager,json,async(req,res)=>{
  if(busy)return res.status(409).json({error:'Receiving update in progress. Retry.'});
  busy=true;
  let original=null,boxKey=null,boxWritten=false;
  try{
   const s=await state(),part=norm(req.body.part),qty=Number(req.body.qty),orderId=String(req.body.orderId||''),boxId=String(req.body.boxId||'');
   if(!safePart(part)||!positive(qty)||!crypto.randomUUID||!(/^[0-9a-f-]{36}$/i.test(boxId))||!(/^[0-9a-f-]{36}$/i.test(orderId)))fail('Valid part, quantity, order and box required');
   if((s.inventory[part]||0)<qty)fail('Insufficient available inventory',409);const source=String(req.body.source||'').trim();if(!source)fail('Select the inventory supplier / reason to transfer',400);if((buckets(s)[part+'\u0001'+source]||0)<qty)fail('Insufficient inventory for selected source',409);
   const sheets=await priceSheets(),resolved=priceFor(sheets.current,part,'');
   if(resolved.price===null||!Number.isFinite(resolved.price))fail('Part must have a current unambiguous 4 Seasons selling price',409);
   const ids=await read('box-index',[]);if(!ids.includes(boxId))fail('Box not found in active orders',404);
   boxKey='box-'+boxId;const box=await read(boxKey,null);
   if(!box||box.type!=='core-shipping'||box.orderId!==orderId||!['draft','finished'].includes(box.status))fail('Select an existing Core Shipping box',409);
   original=JSON.parse(JSON.stringify(box));
   const matches=box.items.filter(x=>norm(x.part)===part);
   if(matches.some(x=>x.price!==resolved.price))fail('Existing box contains this part at a different price. Review it before transfer.',409);
   const at=stamp(),id=crypto.randomUUID();
   if(matches.length){matches[0].qty+=qty;}
   else box.items.push({id,part,core:'',qty,price:resolved.price,priceSource:'current',recoveredInventory:true});
   box.audit=box.audit||[];box.audit.push({action:'v33-recovered-inventory',part,qty,by:auth.user(req),at});box.updatedAt=at;
   changeBucket(s,part,source,-qty);s.inventory[part]-=qty;if(s.inventory[part]===0)delete s.inventory[part];
   s.movements.push({id:crypto.randomUUID(),at,part,qty:-qty,action:'transfer-to-box',source,orderId,boxId});
   const recovery={id,at,part,qty,unitPrice:resolved.price,baselineUnitValue:10,projectedSales:qty*resolved.price,additionalProjectedValue:qty*(resolved.price-10),orderId,orderReference:box.orderReference||'',boxId,boxNumber:box.boxNumber,source};
   s.recoveries.push(recovery);s.matches=await matchesForState(s);s.updatedAt=at;
   await write(boxKey,box);boxWritten=true;
   await write(key,s);
   res.json({ok:true,recovery});
  }catch(e){
   if(boxWritten&&original&&boxKey){try{await write(boxKey,original);}catch(rollbackError){console.error('CRITICAL V33 transfer rollback failed',boxKey,rollbackError);return res.status(500).json({error:'Transfer failed and box rollback failed. Stop edits and contact administrator.'});}}
   res.status(e.status||400).json({error:e.message});
  }finally{busy=false;}
 });
 async function matchesForState(s){return matches(s);}
 const moneyFormat='"$"#,##0.00;[Red]("$"#,##0.00)';
 function moneyCell(cell){cell.numFmt=moneyFormat;}
 function lineItems(ws,items,priceKey){
  const grouped=new Map();
  for(const x of items){const price=x[priceKey];const k=x.part+'|'+price;const entry=grouped.get(k)||{part:x.part,qty:0,price};entry.qty+=Number(x.qty)||0;grouped.set(k,entry);}
  const first=ws.rowCount+1;
  for(const x of grouped.values()){
   const n=ws.rowCount+1;
   ws.addRow([x.part,x.qty,x.price===null||x.price===undefined?'VERIFY':Number(x.price),x.price===null||x.price===undefined?'VERIFY':{formula:`B${n}*C${n}`,result:Math.round(x.qty*x.price*100)/100}]);
   if(typeof x.price==='number'&&Number.isFinite(x.price)){moneyCell(ws.getCell(`C${n}`));moneyCell(ws.getCell(`D${n}`));}
  }
  return {first,last:ws.rowCount};
 }
 function totalFormula(ws,label,range){const n=ws.rowCount+1;const total=range.last>=range.first?Array.from({length:range.last-range.first+1},(_,i)=>ws.getCell(`D${range.first+i}`).value).reduce((sum,v)=>sum+(Number(v?.result)||0),0):0;ws.addRow([label,'','',range.last>=range.first?{formula:`SUM(D${range.first}:D${range.last})`,result:Math.round(total*100)/100}:0]);moneyCell(ws.getCell(`D${n}`));ws.getRow(n).font={bold:true};return n;}
 function exportResponse(res,wb,name){res.set('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.set('Content-Disposition',`attachment; filename="${name}"`);return wb.xlsx.writeBuffer().then(buffer=>res.send(Buffer.from(buffer)));}
 app.get('/api/baa/v33/export/purchase-order/:id',manager,async(req,res)=>{try{
  const s=await state(),r=s.reports.find(x=>x.id===req.params.id&&x.supplierId!=='found-in-shop');
  if(!r)return res.status(404).json({error:'Supplier report not found'});
  const wb=new ExcelJS.Workbook(),ws=wb.addWorksheet('Purchase Order');wb.calcProperties.fullCalcOnLoad=true;ws.columns=[{width:29},{width:15},{width:23},{width:23}];
  ws.addRow(['PURCHASE ORDER']);ws.getRow(1).font={bold:true,size:16};
  ws.addRow(['Supplier',r.supplierName]);ws.addRow([]);
  ws.addRow(['Part Number','Quantity','Supplier Cost / Unit','Total Cost']);ws.getRow(4).font={bold:true};
  const purchased=purchaseRows(r);
  const range=lineItems(ws,purchased,'purchasePrice');
  const qtyRow=ws.rowCount+1;
  const totalQuantity=purchased.reduce((sum,x)=>sum+Number(x.qty||0),0);
  ws.addRow(['TOTAL QUANTITY',range.last>=range.first?{formula:`SUM(B${range.first}:B${range.last})`,result:totalQuantity}:0]);
  ws.getRow(qtyRow).font={bold:true};
  const missing=r.items.some(x=>x.purchasePrice===null||x.purchasePrice===undefined)||(r.scrapPieces>0&&(r.scrapUnitPrice===null||r.scrapUnitPrice===undefined));
  if(missing){ws.addRow(['Total Supplier Cost','','','VERIFY PRICING']);ws.addRow(['Supplier Pricing Verification Required']);}
  else totalFormula(ws,'Total Supplier Cost',range);
  await exportResponse(res,wb,`BAA_${r.supplierName.replace(/[^a-z0-9_-]/gi,'_')}_Purchase_Order.xlsx`);
 }catch(e){res.status(500).json({error:e.message});}});
 app.get('/api/baa/v33/export/projection/:id',manager,async(req,res)=>{try{
  const s=await state(),r=s.reports.find(x=>x.id===req.params.id);if(!r)return res.status(404).json({error:'Supplier report not found'});
  const wb=new ExcelJS.Workbook(),ws=wb.addWorksheet('Profitability Projection'),p=projections(r);wb.calcProperties.fullCalcOnLoad=true;
  ws.columns=[{width:36},{width:17},{width:25},{width:24}];
  ws.addRow([r.supplierName+' | Profitability Projection']);ws.getRow(1).font={bold:true,size:15};
  ws.addRow(['Status',r.status]);ws.addRow([]);
  const section=(title,items,priceKey)=>{ws.addRow([title]);ws.getRow(ws.rowCount).font={bold:true};ws.addRow(['Part Number','Units','Price / Unit','Total']);ws.getRow(ws.rowCount).font={bold:true};const range=lineItems(ws,items,priceKey);const total=totalFormula(ws,'Subtotal',range);ws.addRow([]);return total;};
  const good=section('Sold to 4 Seasons | Projected Revenue',r.items.filter(x=>x.kind==='good'),'salePrice');
  const nobuy=section('Not on Buy List | $10 Projected Revenue',r.items.filter(x=>x.kind==='not-on-buy-list'),'salePrice');
  ws.addRow(['Supplier Purchase Costs | '+r.supplierName]);ws.getRow(ws.rowCount).font={bold:true};
  ws.addRow(['Part Number','Units','Supplier Cost / Unit','Total Cost']);ws.getRow(ws.rowCount).font={bold:true};
  const costs=lineItems(ws,purchaseRows(r),'purchasePrice');const missing=r.items.some(x=>x.purchasePrice===null||x.purchasePrice===undefined)||(r.scrapPieces>0&&(r.scrapUnitPrice===null||r.scrapUnitPrice===undefined));
  const costTotal=missing?null:totalFormula(ws,'Total Supplier Purchase Cost',costs);
  if(missing)ws.addRow(['Total Supplier Purchase Cost','','','VERIFY PRICING']);
  ws.addRow([]);ws.addRow(['Scrap Pieces',p.scrap??'Pending']);ws.addRow(['Scrap Purchase Cost / Piece',p.scrapUnitPrice??'Pending']);if(p.scrapUnitPrice!==null)moneyCell(ws.getCell(`B${ws.rowCount}`));ws.addRow(['Estimated Scrap Pounds',p.estimatedScrapLbs??'Pending']);ws.addRow([]);
  const revenueRow=ws.rowCount+1;ws.addRow(['Total Projected Revenue','','',{formula:`D${good}+D${nobuy}`,result:p.projectedSales}]);moneyCell(ws.getCell(`D${revenueRow}`));
  const profitRow=ws.rowCount+1;ws.addRow(['Projected Profit','','',missing?'VERIFY PRICING':{formula:`D${revenueRow}-D${costTotal}`,result:p.projectedProfit}]);if(!missing)moneyCell(ws.getCell(`D${profitRow}`));
  const marginRow=ws.rowCount+1;ws.addRow(['Projected Margin','','',missing?'VERIFY PRICING':{formula:`IF(D${revenueRow}=0,0,D${profitRow}/D${revenueRow})`,result:p.projectedSales?p.projectedProfit/p.projectedSales:0}]);if(!missing)ws.getCell(`D${marginRow}`).numFmt='0.0%';
  ws.addRow(['Projected Profit + Scrap',missing?'VERIFY PRICING':'Pending']);
  // Replace formula reference with the actual scrap-weight row, not a relative guess.
  const scrapWeightRow=ws.getRows(1,ws.rowCount).find(x=>x.getCell(1).value==='Estimated Scrap Pounds')?.number;
  const summary=ws.getRow(ws.rowCount).getCell(2);
  if(!missing&&scrapWeightRow)summary.value={formula:`TEXT(D${profitRow},"$#,##0.00")&" + "&IF(ISNUMBER(B${scrapWeightRow}),B${scrapWeightRow}&" pounds","Pending")`,result:`$${p.projectedProfit.toFixed(2)} + ${p.estimatedScrapLbs===null?"Pending":p.estimatedScrapLbs+" pounds"}`};
  ws.addRow([]);ws.addRow(['Profitability Projection: Not on Buy List cores are valued at $10 each.']);ws.addRow(['This projection excludes additional revenue from future Current Price Lists.']);
  await exportResponse(res,wb,`BAA_${r.supplierName.replace(/[^a-z0-9_-]/gi,'_')}_Profitability_Projection.xlsx`);
 }catch(e){res.status(500).json({error:e.message});}});
 app.get('/api/baa/v33/export/:type',manager,async(req,res)=>{try{const s=await state(),wb=new ExcelJS.Workbook(),type=req.params.type;const sheet=wb.addWorksheet('BAA '+type.slice(0,20));let headers=[],rows=[];if(type==='reports'){headers=['Supplier','Report','Status','Good','Not on Buy List','Scrap','Scrap lbs','Total Received','Projected Sales','Purchase Costs','Projected Profit','Margin %','Pricing Verification'];rows=s.reports.map(r=>{const p=projections(r);return [r.supplierName,r.name,r.status,p.good,p.notOnBuyList,p.scrap??'Pending',p.estimatedScrapLbs??'Pending',p.totalReceived,p.projectedSales,p.purchaseCosts??'VERIFY',p.projectedProfit??'VERIFY',p.marginPercent??'',p.pricingVerificationRequired?'Required':'Verified'];});}else if(type==='inventory'){headers=['Part Number','Quantity','Supplier / Reason'];rows=sourceRows(s).map(x=>[x.part,x.qty,x.source]);const totals={};for(const x of sourceRows(s))totals[x.source]=(totals[x.source]||0)+x.qty;rows.push([]);for(const [source,total] of Object.entries(totals).sort())rows.push(['SOURCE TOTAL',total,source]);rows.push(['GRAND TOTAL',Object.values(totals).reduce((a,b)=>a+b,0),'']);}else if(type==='movements'){headers=['Date','Part Number','Quantity Change','Action','Source','Reason'];rows=s.movements.map(x=>[x.at,x.part,x.qty,x.action,x.source,x.reason||'']);}else if(type==='matches'){headers=['Part Number','Quantity','New Unit Price','Potential Sales','Additional Potential Value'];rows=s.matches.map(x=>[x.part,x.qty,x.price,x.potentialSales,x.additionalPotentialValue]);}else if(type==='recoveries'){headers=['Date','Part Number','Quantity','Current Selling Price','Original $10 Baseline','Projected Sales','Additional Projected Value','Order','Box'];rows=s.recoveries.map(x=>[x.at,x.part,x.qty,x.unitPrice,x.baselineUnitValue,x.projectedSales,x.additionalProjectedValue,x.orderReference,x.boxNumber]);}else if(type==='supplier-payments'){headers=['Supplier','Report','Status','Good','Not on Buy List','Scrap','Purchase Costs','Pricing Verification'];rows=s.reports.map(r=>{const p=projections(r);return [r.supplierName,r.name,r.status,p.good,p.notOnBuyList,p.scrap??'Pending',p.purchaseCosts??'VERIFY',p.pricingVerificationRequired?'Required':'Verified'];});}else if(type==='scrap'){headers=['Supplier','Report','Status','Scrap Pieces','Estimated Weight (lbs)'];rows=s.reports.map(r=>[r.supplierName,r.name,r.status,r.scrapPieces??'Pending',r.scrapPieces===null?'Pending':r.scrapPieces*14]);}else if(type==='receiving'){headers=['Report','Supplier','Status','Date','Category','Part Number','Quantity','Purchase Unit Cost','Projected Sale Unit Value','Box','Order'];rows=s.reports.flatMap(r=>r.items.map(x=>[r.name,r.supplierName,r.status,x.at,x.kind,x.part,x.qty,x.purchasePrice??'VERIFY',x.salePrice,x.boxId||'',x.orderId||'']));}else return res.status(404).json({error:'Unknown export'});sheet.addRow(headers);sheet.getRow(1).font={bold:true};for(const r of rows)sheet.addRow(r);sheet.columns=headers.map(x=>({width:Math.max(16,Math.min(35,x.length+6))}));
 const moneyHeaders=/price|cost|sales|value|profit|baseline/i;
 headers.forEach((h,i)=>{if(moneyHeaders.test(h)){for(let n=2;n<=sheet.rowCount;n++){const cell=sheet.getRow(n).getCell(i+1);if(typeof cell.value==='number')moneyCell(cell);}}});
 // Editable derived totals in inventory match and recovery exports.
 if(type==='matches'||type==='recoveries'){
  for(let n=2;n<=sheet.rowCount;n++){
   if(type==='matches'){
    sheet.getCell(`D${n}`).value={formula:`B${n}*C${n}`};sheet.getCell(`E${n}`).value={formula:`D${n}-B${n}*10`};moneyCell(sheet.getCell(`D${n}`));moneyCell(sheet.getCell(`E${n}`));
   }else{
    sheet.getCell(`F${n}`).value={formula:`C${n}*D${n}`};sheet.getCell(`G${n}`).value={formula:`F${n}-C${n}*E${n}`};moneyCell(sheet.getCell(`F${n}`));moneyCell(sheet.getCell(`G${n}`));
   }
  }
 }
 res.set('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.set('Content-Disposition',`attachment; filename="BAA_V33_${type}.xlsx"`);res.send(Buffer.from(await wb.xlsx.writeBuffer()));}catch(e){res.status(500).json({error:e.message});}});
 // Called only after successful Current Price List replacement.
 // Update the underlying supplier receiving input when a boxed core is corrected.
 // Never rewrite inventory movements: these are GOOD boxed cores only.
 app.locals.baaV33BoxCorrection=async({boxId,oldPart,oldQty,newPart,newQty})=>{
  if(busy)fail('Supplier report is being updated. Retry',409);
  busy=true;
  try{
   const s=await state();
   const matches=s.reports.flatMap(r=>r.items.filter(x=>x.kind==='good'&&x.boxId===boxId&&x.part===oldPart).map(x=>({r,x})));
   if(!matches.length)return {tracked:false}; // No Supplier or older box without receiving entry.
   const reportIds=new Set(matches.map(m=>m.r.id));
   if(reportIds.size!==1)fail('Multiple supplier reports contain this boxed part. Reconcile supplier records before editing',409);
   const r=matches[0].r;
   const oldTotal=matches.reduce((n,m)=>n+m.x.qty,0);
   if(oldTotal!==oldQty)fail('Box and supplier receiving quantities differ. Reconcile before editing',409);
   if(newQty>0){
    let cost=matches[0].x.purchasePrice,sale=matches[0].x.salePrice,priceSource=matches[0].x.purchasePriceSource;
    if(newPart!==oldPart){
     const supplier=(await suppliers()).find(x=>x.id===r.supplierId);
     const sheets=await priceSheets();sale=priceFor(sheets.current,newPart,'').price;
     if(sale===null)fail('Corrected part has no current selling price',409);
     cost=await purchase(supplier,newPart);priceSource=cost===null?'unverified':'supplier-agreement';
     if(cost===null&&supplier?.pricingType!=='flat'&&supplier?.priceList?.path){cost=Math.round(sale*.7);priceSource='70-percent-current-price';}
    }
    const first=matches[0].x;first.part=newPart;first.qty=newQty;first.purchasePrice=cost;first.salePrice=sale;first.purchasePriceSource=priceSource;
    for(const m of matches.slice(1))r.items=r.items.filter(x=>x.id!==m.x.id);
   }else for(const m of matches)r.items=r.items.filter(x=>x.id!==m.x.id);
   s.updatedAt=stamp();await write(key,s);return {tracked:true};
  }finally{busy=false;}
 };
 app.locals.baaV33PriceRecheck=async()=>{if(busy)return;busy=true;try{const s=await state();s.matches=await matches(s);s.updatedAt=stamp();await write(key,s);}finally{busy=false;}};
};
