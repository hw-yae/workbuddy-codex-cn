import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {oauthLogin,discoverCredential,ensureFreshCredential} from '../src/credentials.js';
import {fetchModels} from '../src/upstream.js';
import {ROOT} from '../src/local.js';
const state=path.join(ROOT,'state');
fs.mkdirSync(state,{recursive:true});
const interactive = process.argv[2]==='login';
try {
 const cred = interactive ? await oauthLogin({region:'cn',onUri(url){
   const p=spawnSync(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command','Start-Process -FilePath $env:WB_AUTH_URI -WindowStyle Normal -ErrorAction Stop'],
    {windowsHide:true,env:{SystemRoot:process.env.SystemRoot,USERPROFILE:process.env.USERPROFILE,LOCALAPPDATA:process.env.LOCALAPPDATA,APPDATA:process.env.APPDATA,TEMP:process.env.TEMP,PATH:process.env.PATH,WB_AUTH_URI:url},timeout:20000,stdio:'ignore'});
   if(p.status!==0)throw Error('browser');
   console.log('请在浏览器中完成腾讯国内版 WorkBuddy 授权。请勿向他人发送验证码或授权链接。');
 }}) : await ensureFreshCredential(await discoverCredential());
 console.log('已通过国内版账号授权。');
 const catalog=await fetchModels(cred);
 console.log('WorkBuddy 可用模型数',catalog.length);
 if (!catalog.length)process.exitCode=2;
} catch(e) {
 console.error(e.code==='NO_CREDENTIAL'?'尚未授权，请先登录国内版 WorkBuddy。':e.message==='browser'?'浏览器打开失败。':e.message.includes('timed out')?'登录超时，请重新授权。':e.message.includes("protection")?'Windows 本地保护失败。':'登录或模型目录请求未成功，请检查网络与账号授权。',e.cause?.code||'');
 process.exitCode=1;
}
