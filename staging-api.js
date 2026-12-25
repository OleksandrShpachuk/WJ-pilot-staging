"use strict";
// This mock API never performs network requests. State is saved in a staging-only
// IndexedDB transaction so multiple tabs on the same origin share the test data.
const STAGING_DB = "wj-staging-api-v1";
const STAGING_PROJECT = /^\d{5}-\d+(?:\.\d+)*$/;
let stagingDb;
function stagingSeed() {
  return {journals:{"99999-01":legacyWelds}, records:{}, archived:[], maps:{}};
}
function stagingApply(s, p) {
  const id=p.project;
  if (!STAGING_PROJECT.test(id)) throw Error("STAGING: неверный номер тестового проекта.");
  if (p.register) {
    if (!Array.isArray(p.register) || p.register.some(w=>!w.id) || new Set(p.register.map(w=>w.id)).size!==p.register.length) throw Error("Некорректный тестовый журнал.");
    if (s.journals[id] && s.journals[id].some(w=>!p.register.some(n=>n.id===w.id))) throw Error("В новой ревизии отсутствуют прежние швы.");
    if (p.previous && JSON.stringify(s.journals[id])!==JSON.stringify(p.previous)) throw Error("Тестовая ревизия изменилась.");
    const old = s.journals[id];
    const byId = new Map((old ?? []).map(w => [w.id, w]));
    if (old && !p.previous && !sameWelds(old, p.register)) throw Error("Тестовая ревизия изменилась.");
    // Keep the new-weld marker across revisions so unfilled new rows export empty.
    s.journals[id]=p.register.map(({id, row}) => ({
      id, row, ...(byId.get(id)?.added || (old && !byId.has(id)) ? {added:true} : {})
    }));
  }
  if (!s.journals[id]) throw Error("Тестовый журнал не найден.");
  if (p.mapAction) {
    const maps=s.maps[id] ??= [];
    const meta=({data,...m})=>m;
    const existing=maps.find(m=>m.id===p.mapId);
    if(p.mapAction==="list") return {maps:maps.map(meta),replaceSupported:true};
    if(p.mapAction==="get") {
      if(!existing) throw Error("Карта не найдена.");
      return {map:existing};
    }
    if(s.archived.includes(id)) throw Error("Журнал в архиве.");
    if(p.mapAction==="remove") {
      if(!existing) throw Error("Карта не найдена.");
      maps.splice(maps.indexOf(existing),1);
      return {maps:maps.map(meta)};
    }
    if(p.mapAction==="replace"||p.mapAction==="add") {
      if(typeof p.data!=="string"||!p.data.startsWith("JVBERi0")||p.data.length>7000000||typeof p.name!=="string"||!p.name.toLowerCase().endsWith(".pdf")) throw Error("Некорректный тестовый PDF.");
      if(p.mapAction==="replace"&&(!existing||existing.revision!==p.expectedRevision)) throw Error("Ревизия изменилась.");
      const m={id:existing?.id??crypto.randomUUID(),revision:crypto.randomUUID(),name:p.name,data:p.data};
      if(existing) maps[maps.indexOf(existing)]=m; else maps.push(m);
      return {map:meta(m)};
    }
    throw Error("Неизвестный метод тестового API.");
  }
  const records=s.records[id]??={};
  if(typeof p.archived==="boolean") {
    s.archived=s.archived.filter(x=>x!==id);
    if(p.archived) s.archived.push(id);
  }
  // Retain explicit clears separately so exports can blank prefilled templates.
  const cleared=(s.cleared??={})[id]??={};
  for(const c of p.changes??[]) {
    if(s.archived.includes(id)) throw Error("Журнал в архиве.");
    if(!s.journals[id].some(w=>w.id===c.weld)) throw Error("Тестовый шов не найден.");
    if(c.clear===true) {
      delete records[c.weld];
      cleared[c.weld]=c.operation;
    } else {
      records[c.weld]={stamp:String(c.stamp),date:String(c.date)};
      delete cleared[c.weld];
    }
  }
  return {records,cleared,journals:Object.entries(s.journals).map(([project,welds])=>({project,welds})),archived:s.archived,revisionSupported:true};
}
function stagingOpen() {
  if(!stagingDb) stagingDb=new Promise((resolve,reject)=>{
    const req=indexedDB.open(STAGING_DB,1);
    req.onupgradeneeded=()=>req.result.createObjectStore("state");
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
  });
  return stagingDb;
}
async function stagingRequest(payload) {
  const db=await stagingOpen();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction("state","readwrite"), store=tx.objectStore("state"), req=store.get("api");
    let result, failure;
    req.onsuccess=()=>{
      try { const state=req.result??stagingSeed(); result=stagingApply(state,payload); store.put(state,"api"); }
      catch(e){failure=e;tx.abort();}
    };
    tx.oncomplete=()=>resolve(result);
    tx.onabort=()=>reject(failure??tx.error??Error("Тестовое хранилище недоступно."));
    tx.onerror=()=>reject(tx.error);
  });
}

