// Local control surface. No account secrets or message bodies in this API.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
const ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const allowed=new Set(["minimal","low","medium","high","xhigh","max","ultra"]);
const validLen=n=>Number.isSafeInteger(n)&&n>=4096&&n<=10000000;
const err=(status,message)=>Object.assign(Error(message),{panelStatus:status});
export function descriptor(m){
  const r=m.reasoning||{};
  const levels=Array.isArray(r.supportedEfforts)?r.supportedEfforts:[];
  let efforts=[...new Set(levels.filter(x=>allowed.has(x)))];
  const fallback=r.defaultEffort||r.effort;
  if(!efforts.length)efforts=allowed.has(fallback)?[fallback]:["auto"];
  const defaultEffort=efforts.includes(fallback)?fallback:efforts[0];
  let contexts=[...new Set((m.windowLengths||[]).filter(n=>validLen(n)&&n<=m.contextWindow))].sort((a,b)=>a-b);
  if(!contexts.length)contexts=[validLen(m.contextWindow)?m.contextWindow:200000];
  const defaultContext=contexts.includes(m.windowDefault)?m.windowDefault:contexts.at(-1);
  return {id:m.id,name:m.name||m.id,price:Number.isFinite(m.creditMultiplier)?m.creditMultiplier:null,
    efforts,defaultEffort,contexts,defaultContext};
}
function validChoice(opts,v){
  const opt=opts.find(x=>x.id===v?.model);
  return !!opt&&opt.efforts.includes(v.effort)&&opt.contexts.includes(v.context);
}
function fromCodex(opts,model,effort){
  const m=opts.find(x=>"wb/"+x.id===model);
  if(!m)return null;
  return {model:m.id,effort:m.efforts.includes(effort)?effort:m.defaultEffort,context:m.contexts.at(-1)};
}
function threadInfo(home,id){
  if(!ID.test(id))return null;
  const candidates=fs.readdirSync(home).filter(s=>/^state_\d+\.sqlite$/.test(s))
    .sort((a,b)=>Number(b.split("_")[1].split(".")[0])-Number(a.split("_")[1].split(".")[0]));
  if(!candidates.length)throw err(503,"未找到本机 Codex 会话索引。");
  const db=new DatabaseSync(path.join(home,candidates[0]),{readOnly:true});
  try{
    db.exec("PRAGMA query_only=ON;PRAGMA busy_timeout=800;");
    const columns=new Set(db.prepare("PRAGMA table_info(threads)").all().map(c=>c.name));
    if(!["id","model","model_provider","archived"].every(c=>columns.has(c)))
      throw err(503,"当前 Codex 会话索引版本不兼容。");
    const fields=["name","model","reasoning_effort","rollout_path"].filter(c=>columns.has(c)).join(",");
    const row=db.prepare("SELECT "+fields+" FROM threads WHERE id=? AND model_provider='workbuddy_cn' AND archived=0 AND model LIKE 'wb/%'").get(id);
    if(!row)return null;
    return row;
  }finally{db.close();}
}
function getWindow(home,id,file){
  try{
    const real=fs.realpathSync.native(file),root=fs.realpathSync.native(path.join(home,"sessions"));
    if(!real.startsWith(root+path.sep)||!real.endsWith("-"+id+".jsonl"))return null;
    const fd=fs.openSync(real,"r");
    try{
      const size=fs.fstatSync(fd).size,len=Math.min(1024*1024,size);
      const buf=Buffer.alloc(len);
      fs.readSync(fd,buf,0,len,size-len);
      const rows=buf.toString("utf8").split("\n");
      for(let i=rows.length-1;i>=0;i--){
        if(rows[i].length>25000 || !rows[i].includes('"model_context_window"'))continue;
        try{
          const msg=JSON.parse(rows[i]),e=msg.payload;
          if(msg.type!=="event_msg")continue;
          const n=e.type==="task_started"?e.model_context_window:e.type==="token_count"?e.info?.model_context_window:null;
          if(validLen(n))return n;
        }catch{}
      }
    }finally{fs.closeSync(fd);}
  }catch{}
  return null;
}
export function getThread(headers,body){
  const h=headers["thread-id"],b=body?.client_metadata?.thread_id;
  if(h&&b&&h!==b)throw err(400,"当前会话标识不一致，已停止转发。");
  if((h||b)&&!ID.test(h||b))throw err(400,"当前会话标识无效，已停止转发。");
  return typeof (h||b)==="string"&&ID.test(h||b)?h||b:null;
}
function smallJSON(req){
  return new Promise((resolve,reject)=>{
    if(!/^application\/json(?:;|$)/i.test(req.headers["content-type"]||""))return reject(err(415,"请刷新页面再试。"));
    let size=0,raw=[];
    req.on("data",c=>{size+=c.length;if(size<=4096)raw.push(c);else reject(err(413,"请求过长。"));});
    req.on("error",()=>reject(err(400,"读取失败。")));
    req.on("end",()=>{try{resolve(JSON.parse(Buffer.concat(raw).toString("utf8")));}catch{reject(err(400,"请求内容有误。"));}});
  });
}
export function makePanel({home,state,ready,ctx,sendJson,origin="http://127.0.0.1:10100"}){
  const page=fs.readFileSync(new URL("./ui.html",import.meta.url),"utf8");
  const dir=path.join(state,"panel");
  fs.mkdirSync(dir,{recursive:true});
  const last=new Map(),turns=new Map();
  const seed=crypto.randomBytes(32);
  const privateKey=fs.readFileSync(path.join(state,"gateway.key"),"utf8").trim();
  const signature=id=>crypto.createHmac("sha256",privateKey).update("wb-conversation-panel/v1/"+id).digest("hex").slice(0,32);
  const token=id=>crypto.createHmac("sha256",seed).update("wb-panel-v1/"+id).digest("hex");
  function pathFor(id){if(!ID.test(id))throw err(400,"无效的对话。");return path.join(dir,id+".json");}
  function read(id){
    try{return JSON.parse(fs.readFileSync(pathFor(id),"utf8"));}
    catch(e){if(e.code==="ENOENT")return {revision:0,choice:null};throw err(503,"无法读取该会话的本地设置。");}
  }
  function write(id,data){
    const dest=pathFor(id),temp=dest+"."+crypto.randomUUID()+".tmp";
    fs.writeFileSync(temp,JSON.stringify(data),{flag:"wx",mode:0o600});
    fs.renameSync(temp,dest);
  }
  async function serve(req,res,route){
    const out=(s,j)=>sendJson(res,s,j);
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("X-Content-Type-Options","nosniff");
    res.setHeader("Cross-Origin-Resource-Policy","same-origin");
    const match=/^\/panel\/([0-9a-f-]{36})\/([a-f0-9]{32})(\/settings)?$/.exec(route);
    if(!match||!ID.test(match[1])||match[2]!==signature(match[1]))return out(404,{error:"请从对应的 WorkBuddy 对话打开设置。"});
    const id=match[1];
    const h=req.headers;
    if(h.host!==new URL(origin).host||h["chatgpt-account-id"]||h.authorization||(h.origin&&h.origin!==origin))return out(403,{error:"只接受本机面板操作。"});
    if(!match[3]){
      if(req.method!=="GET")return out(405,{error:"方法不支持。"});
      const nonce=crypto.randomBytes(18).toString("hex");
      res.setHeader("Content-Security-Policy","default-src 'none'; style-src 'nonce-"+nonce+"'; script-src 'nonce-"+nonce+"'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});
      res.end(page.replaceAll("__NONCE__",nonce).replaceAll("__TOKEN__",token(id)));
      return;
    }
    if(!["GET","POST"].includes(req.method)||h["x-wb-panel"]!==token(id)||(req.method==="POST"&&h.origin!==origin)||(h["sec-fetch-site"]&&!["same-origin","none"].includes(h["sec-fetch-site"])))return out(403,{error:"面板已过期，请刷新整个页面。"});
    try{
      const input=req.method==="POST"?await smallJSON(req):null;
      const row=threadInfo(home,id);
      if(!row)return out(404,{error:"仅可设置未归档的本机 WorkBuddy 对话。"});
      await ready();
      const models=ctx.models.map(descriptor);
      let record=read(id);
      if(req.method==="POST"){
        if(!input||typeof input!=="object"||input.revision!==record.revision)throw err(409,"设置已在其他窗口更新，请刷新后重试。");
        const choice=input.reset===true?null:{model:input.model,effort:input.effort,context:input.context};
        if(choice&&!validChoice(models,choice))throw err(400,"当前模型不支持所选参数，请刷新选项。");
        record={revision:record.revision+1,choice};
        write(id,record);
      }
      const saved=record.choice;
      const effective=saved&&validChoice(models,saved)?saved:fromCodex(models,row.model,row.reasoning_effort);
      return out(200,{threadId:id,title:row.name||"WorkBuddy · "+id.slice(-6),models,revision:record.revision,
        effective:effective||{model:models[0].id,effort:models[0].defaultEffort,context:models[0].defaultContext},
        invalid:!!(saved&&!validChoice(models,saved))||!effective,custom:!!saved,
        window:getWindow(home,id,row.rollout_path),last:last.get(id)||null});
    }catch(e){return out(e.panelStatus||503,{error:e.panelStatus?e.message:"本机模型目录暂不可用，请检查 WorkBuddy 登录和连接。"});}
  }
  function select(req,body){
    const id=getThread(req.headers,body);
    const opts=ctx.models.map(descriptor);
    const turn=body.client_metadata?.turn_id;
    const key=id&&typeof turn==="string"&&turn.length<=128&&turn?id+"/"+turn:null;
    const prior=key&&turns.get(key);
    const choice=prior?prior.choice:(id?read(id).choice:null);
    if(choice&&!validChoice(opts,choice))throw err(409,"已保存的 WorkBuddy 模型或参数已不可用，请在右侧面板重新选择。");
    if(key&&!prior){
      if(turns.size>=256)turns.delete(turns.keys().next().value);
      turns.set(key,{choice});
    }
    const route=choice||fromCodex(opts,body.model,body.reasoning?.effort);
    if(!route)throw err(400,"请在当前 WorkBuddy 模型目录中选择型号。");
    const reasoning={...body.reasoning};
    if(route.effort==="auto")delete reasoning.effort;
    else reasoning.effort=route.effort;
    const at=new Date().toISOString();
    const trace={...route,at,status:"sent",context:choice?.context??null};
    if(id){
      if(last.size>=256)last.delete(last.keys().next().value);
      last.set(id,trace);
    }
    return {modelId:route.model,body:{...body,model:"wb/"+route.model,reasoning},
      limit:choice?.context||null,trace,finish:status=>{trace.status=status;}};
  }
  return {serve,select,link:id=>origin+"/panel/"+id+"/"+signature(id)};
}
