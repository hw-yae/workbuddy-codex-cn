import { createHmac } from "node:crypto";
import {makePanel,getThread} from "../src/panel/panel.mjs";
import {panelOnly,sendPanelLink,cleanPanelHistory} from "../src/panel/link.mjs";
// WorkBuddy for Codex CN. Local CN-only provider, no global config writes.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import zlib from "node:zlib";
import {ROOT} from "../src/local.js";
import {MODEL_PREFIX} from "../src/constants.js";
import {discoverCredential, ensureFreshCredential, classifyUpstream} from "../src/credentials.js";
import {fetchModels} from "../src/upstream.js";
import {streamResponses,bufferedResponses} from "../src/responses.js";
import {buildCatalog} from "../src/codex-config.js";
function isWorkBuddyModel(model) { return String(model || "").startsWith(`${MODEL_PREFIX}/`); }

// ---------------------------------------------------------------------------
function sendJson(res, status, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": b.length });
  res.end(b);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let bytes=0;
    req.on("data", (c) => {bytes+=c.length;if(bytes>64*1024*1024) reject(new Error("request too large"));else chunks.push(c);});
    req.on("end", () => {
      if(bytes>64*1024*1024)return;
      let raw = Buffer.concat(chunks);
      // The Codex client compresses large request bodies. Without this the body
      // is opaque bytes and every parse fails with a bare "invalid JSON".
      const enc = String(req.headers["content-encoding"] || "").toLowerCase().trim();
      try {
        if (enc === "gzip" || enc === "x-gzip") raw = zlib.gunzipSync(raw,{maxOutputLength:128*1024*1024});
        else if (enc === "deflate") raw = zlib.inflateSync(raw,{maxOutputLength:128*1024*1024});
        else if (enc === "br") raw = zlib.brotliDecompressSync(raw,{maxOutputLength:128*1024*1024});
        else if (enc === "zstd" || enc === "zstandard") raw = zlib.zstdDecompressSync(raw,{maxOutputLength:128*1024*1024});
        else if (enc) return reject(Object.assign(new Error(`unsupported content-encoding: ${enc}`), { status: 415 }));
      } catch (e) {
        return reject(Object.assign(new Error(`failed to decode ${enc} body: ${e.message}`), { status: 400 }));
      }
      resolve(raw);
    });
    req.on("error", reject);
  });
}
function authorized(req, config) {
  if (!config.apiKey) return true; // loopback data plane is trusted
  const h = req.headers.authorization || "";
  return h === `Bearer ${config.apiKey}` || h === config.apiKey;
}

async function handleResponses(req, res, raw, config, ctx, urlPath) {
  let body;
  try { body = JSON.parse(raw.toString("utf8")); } catch { return sendJson(res, 400, { error: "invalid JSON" }); }
  const sentModel = String(body.model || "");
  let choice;
  try {
    choice=panel.select(req,cleanPanelHistory(body));
    const common = {body:choice.body,modelId:choice.modelId,responseModel:sentModel,cred:ctx.cred,
      config:{...config,panelBudget:choice.limit,panelTrace:choice.trace}};
    if (body.stream === false) {
      const obj = await bufferedResponses(common);
      choice.finish(obj.status==="completed"?"completed":"failed");
      return sendJson(res, 200, obj);
    }
    const outcome=await streamResponses({ res, ...common });
    choice.finish(outcome==="completed"?"completed":"failed");
  } catch (e) {
    choice?.finish("failed");
    if(!res.headersSent&&(e.panelStatus||e.code==="WB_CONTEXT_LIMIT"))return sendJson(res,e.panelStatus||400,{error:{message:e.message,type:"invalid_request_error"}});
    const status = e.status || 500;
    const msg = e.body || e.message || String(e);
    const kind = classifyUpstream(status, msg);
    if (!res.headersSent) {
      return sendJson(res, status, {
        error: { message: "WorkBuddy: "+kind, type: kind, code: kind },
      });
    }
    // Headers already sent (SSE started) -> emit a terminal failed event.
    const { sseWrite } = await import("../src/responses.js");
    sseWrite(res, "response.failed", {
      response: {
        id: `resp_${Date.now()}`, object: "response", created_at: Math.floor(Date.now() / 1000),
        status: "failed", model: sentModel, output: [],
        error: { type: "server_error", code: kind, message: "WorkBuddy: "+kind },
        usage: null, incomplete_details: null,
      },
    });
    if (!res.writableEnded) res.end();
  }
}

const state=path.join(ROOT,"state");
const key=fs.readFileSync(path.join(state,"gateway.key"),"utf8").trim();
if(!/^[a-f0-9]{64}$/u.test(key))throw Error("Missing local key");
const config={region:"cn",apiKey:key,timeoutMs:120000,emitReasoning:true};
const ctx={cred:null,models:[]};
const cfgPath=path.join(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),'config.toml');
const session=path.join(state,"cn-session.dpapi");
let stamp=0, refreshed=0, inFlight=null;
async function ready(){
  if(inFlight)return inFlight;
  const last=fs.statSync(session,{throwIfNoEntry:false})?.mtimeMs;
  if(!last)throw Error("请先在浏览器中完成 WorkBuddy 国内版登录");
  if(last===stamp && ctx.models.length && Date.now()-refreshed<600000 && ctx.cred?.expiresAtMs>Date.now()+120000)return;
  inFlight=(async()=>{
    const cred=await ensureFreshCredential(await discoverCredential(),config);
    const models=await fetchModels(cred,config);
    if(!models.length)throw Error("No WorkBuddy models");
    ctx.cred=cred;ctx.models=models;stamp=fs.statSync(session).mtimeMs;refreshed=Date.now();
  })().finally(()=>inFlight=null);
  return inFlight;
}
const panel=makePanel({home:path.dirname(cfgPath),state,ctx,ready,sendJson});
let pendingRequests=0;
const server=http.createServer(async(req,res)=>{
  const route=req.url.split('?')[0];
  if(route.startsWith("/panel/"))return panel.serve(req,res,route).catch(()=>{if(!res.headersSent)sendJson(res,500,{error:"无法打开面板。"});else res.end();});
  if(req.headers.host!=='127.0.0.1:10100'||req.headers.origin||req.headers["chatgpt-account-id"])return sendJson(res,403,{error:"Local provider only"});
  if(req.method==="GET"&&route==="/healthz"){
    const challenge=new URL(req.url,"http://127.0.0.1:10100").searchParams.get("challenge");
    const proof=/^[0-9a-f]{64}$/.test(challenge||"") ?
      createHmac("sha256",key).update("wb-bridge:"+challenge).digest("hex") : undefined;
    return sendJson(res,200,{ok:true,panel:1,service:"workbuddy-codex-bridge",region:"cn",
      signedIn:fs.existsSync(session),models:ctx.models.length,proof});
  }
  if(!authorized(req,config))return sendJson(res,401,{error:"unauthorized"});
  if(req.method==="POST"&&route==="/local/stop"){
    if(pendingRequests)return sendJson(res,409,{error:"busy"});
    sendJson(res,200,{ok:true});server.close();setTimeout(()=>process.exit(0),400).unref();return;
  }
  try{
    if(req.method==="GET"&&["/v1/catalog","/v1/models"].includes(route)){
      await ready();
      const cat=buildCatalog(ctx.models);
      if(route.endsWith("/catalog"))return sendJson(res,200,cat);
      return sendJson(res,200,{object:"list",data:cat.models.map(m=>({id:m.slug,display_name:m.display_name,object:"model",owned_by:"workbuddy"}))});
    }
    if(req.method!=="POST"||route!=="/v1/responses")return sendJson(res,404,{error:"Unsupported route"});
    pendingRequests++;
    try{
    const raw=await readBody(req);
    const data=JSON.parse(raw.toString("utf8"));
    const model=data.model;
    if(!isWorkBuddyModel(model))return sendJson(res,400,{error:{message:"Select a wb/ model for WorkBuddy. OpenAI goes directly through its original provider."}});
    if(panelOnly(data)){
      let id;
      try{id=getThread(req.headers,data);}catch{}
      if(!id)return sendJson(res,400,{error:{message:"无法确定当前会话，请从 WorkBuddy 对话中打开。"}});
      return sendPanelLink(res,data,panel.link(id),sendJson);
    }
    await ready();
    await handleResponses(req,res,raw,config,ctx,route);
    }finally{pendingRequests--;}
  }catch{
    if(!res.headersSent)return sendJson(res,503,{error:{message:fs.existsSync(session)?"WorkBuddy 目录不可用，请检查账号、网络或重新授权。":"请先完成国内版 WorkBuddy 登录。"}});
    res.end();
  }
});
server.on("error",()=>{console.error("WorkBuddy local port unavailable");process.exit(1)});
server.listen(10100,'127.0.0.1');
const guard=setInterval(()=>{
 try{
   const txt=fs.readFileSync(cfgPath,'utf8');
   const entry=/^\[plugins\."wb-cn@workbuddy-cn"\]\s*([^\[]*)/mu.exec(txt);
   if(entry && /^enabled\s*=\s*true\s*$/mu.test(entry[1]))return;
   process.exit(0);
 }catch{}
},4000);
guard.unref();
