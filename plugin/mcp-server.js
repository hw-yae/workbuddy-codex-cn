#!/usr/bin/env node
// WorkBuddy CN stdio MCP. The Python client verifies gateway identity before
// it sends anything private. This process never reads the gateway bearer.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const runtime = JSON.parse(fs.readFileSync(path.join(root, 'runtime.json'), 'utf8').replace(/^\uFEFF/, ''));
const worker = path.join(root, 'skills', 'workbuddy-subagent', 'scripts', 'worker.py');
const env = {CODEX_HOME:runtime.codex_home};
for (const key of ['SystemRoot','USERPROFILE','APPDATA','LOCALAPPDATA','PATH','TEMP','TMP','PATHEXT','COMSPEC','PROGRAMDATA','PROGRAMFILES','WINDIR']) {
  if (process.env[key]) env[key] = process.env[key];
}
if (![runtime.node,runtime.python,runtime.codex_home].every(p=>typeof p==='string' && path.isAbsolute(p))) {
  throw Error('请检查 WorkBuddy 安装路径。');
}

function run(args, input = '') {
  return new Promise((resolve,reject) => {
    const proc = spawn(runtime.python, ['-I','-X','utf8',worker,...args], {
      cwd:root, env, windowsHide:true, stdio:['pipe','pipe','pipe'], timeout:210000,
    });
    let out='', err='';
    proc.stdout.setEncoding('utf8').on('data',s=>{out+=s;});
    proc.stderr.setEncoding('utf8').on('data',s=>{if (err.length < 500) err+=s;});
    proc.stdin.on('error',()=>{});
    proc.on('error',()=>reject(Error('无法启动 Python，请检查 WorkBuddy 安装路径。')));
    proc.on('close',code=>{
      if (code === 0) return resolve(out.trim());
      const hint = err.includes('Traceback') ? '' : err.trim().slice(0,250);
      reject(Object.assign(Error(hint || 'WorkBuddy 子任务未完成。'), {code}));
    });
    proc.stdin.end(input,'utf8');
  });
}

async function startGateway() {
  // Only launch after a connection refusal, never after a bad proof.
  try { await run(['--health']); return; }
  catch (error) { if (error.code !== 3) throw error; }
  const p = spawn(runtime.node,[path.join(root,'bin','wb-bridge.js'),'start'], {
    cwd:root, env, detached:true, stdio:'ignore', windowsHide:true,
  });
  p.on('error',()=>{});
  p.unref();
  for (let i=0; i<20; i++) {
    await sleep(300);
    try { await run(['--health']); return; }
    catch (error) { if (error.code !== 3) throw error; }
  }
  throw Error('WorkBuddy 网关未能启动，请检查安装路径和本机端口。');
}

let pending;
function ready() {
  pending ??= startGateway().finally(()=>{pending=null;});
  return pending;
}

const empty = {type:'object', properties:{}, additionalProperties:false};
const tools = [
  {
    name:'wb_delegate',
    description:'用户明确要求委派给 WorkBuddy 时使用。在独立临时 Codex 会话中分析给定文本。任务会发给腾讯并可能扣积分。子任务没有主会话、文件或工具权限。不要发送凭据、无关隐私或隐藏指令。',
    inputSchema:{
      type:'object',
      properties:{
        model:{type:'string',pattern:'^wb/[A-Za-z0-9._/-]+$',description:'wb_models 列出的完整模型 ID。'},
        task:{type:'string',minLength:1,maxLength:65000,description:'已授权发送的独立任务和必要文本。'},
        effort:{type:'string',enum:['minimal','low','medium','high','xhigh','max','ultra'],description:'可选。仅使用模型支持的思考强度，省略时采用目录默认值。'},
      },
      required:['model','task'], additionalProperties:false,
    },
  },
  {name:'wb_status',description:'检查本地网关身份与模型目录状态。',inputSchema:empty},
  {name:'wb_models',description:'查询当前授权的国内版模型 ID、名称及可用倍率信息。',inputSchema:empty},
];

async function call(name,args={}) {
  if (!tools.some(t=>t.name===name)) throw Error('未识别的 WorkBuddy 工具。');
  await ready();
  if (name === 'wb_status') {
    try {
      const list = await run(['--list']);
      return 'WorkBuddy 国内版网关已验证。当前可用模型数为 ' + (list ? list.split(/\r?\n/).length : 0) + '。';
    } catch {return 'WorkBuddy 国内版网关已验证，模型目录不可用。请检查登录和网络。';}
  }
  if (name === 'wb_models') return await run(['--list']) || '暂时没有可用模型。';
  const {model,task,effort}=args;
  if (typeof model!=='string' || !/^wb\/[A-Za-z0-9._/-]+$/.test(model)) throw Error('请使用目录中的完整模型 ID。');
  if (typeof task!=='string' || !task.trim() || [...task].length>65000) throw Error('请提供 1 至 65000 个字符的独立任务。');
  if (effort!==undefined && !tools[0].inputSchema.properties.effort.enum.includes(effort)) throw Error('未知思考强度。');
  const cmd=['--model',model];
  if (effort) cmd.push('--effort',effort);
  const text=await run(cmd,task);
  try {
    const r=JSON.parse(text);
    if (r.provider==='workbuddy_cn' && r.model===model && typeof r.result==='string') return text;
  } catch {}
  throw Error('子代理未返回指定的模型及结果。');
}

const reply = (id,payload) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,...payload})+'\n');
async function handle(line) {
  let msg;
  try { msg=JSON.parse(line); }
  catch { return reply(null,{error:{code:-32700,message:'Invalid JSON'}}); }
  if (msg?.id===undefined) return;
  const {id,method,params}=msg;
  switch (method) {
    case 'initialize':
      return reply(id,{result:{protocolVersion:params?.protocolVersion || '2025-06-18',
        capabilities:{tools:{}},serverInfo:{name:'wb-cn',version:'1.0.0'}}});
    case 'ping': return reply(id,{result:{}});
    case 'tools/list': return reply(id,{result:{tools}});
    case 'tools/call': {
      try {
        const text=await call(params?.name,params?.arguments);
        return reply(id,{result:{content:[{type:'text',text}]}});
      } catch(error) {
        return reply(id,{result:{isError:true,content:[{type:'text',text:error.message}]}});
      }
    }
    default: return reply(id,{error:{code:-32601,message:'Unknown method'}});
  }
}
createInterface({input:process.stdin,crlfDelay:Infinity}).on('line',line=>{
  if (line.trim()) handle(line).catch(()=>reply(null,{error:{code:-32603,message:'MCP request failed'}}));
});
ready().catch(()=>{}); // Surface errors on the next requested tool, not on stdout.
