import { randomUUID } from "node:crypto";
import { sseWrite } from "../responses.js";
// Never send local panel links or their control turns to the upstream service.
export function cleanPanelHistory(body){
  const remove=s=>typeof s==="string"?s.replace(/https?:\/\/127\.0\.0\.1:10100\/panel\/[0-9a-f-]{36}\/[0-9a-f]{32}/gi,"[本机设置]"):s;
  if(typeof body.input==="string")return {...body,input:remove(body.input)};
  if(!Array.isArray(body.input))return body;
  const input=[];
  for(const item of body.input){
    if(item?.type!=="message"){input.push(item);continue;}
    const text=Array.isArray(item.content)?item.content.map(p=>p.text||"").join(""):item.content;
    if(item.role==="assistant"&&typeof text==="string"&&text.startsWith("[打开本对话的 WorkBuddy 设置](http://127.0.0.1:10100/panel/")){
      if(panelOnly({input:input.slice(-1)}))input.pop();
      continue;
    }
    const content=Array.isArray(item.content)?item.content.map(p=>typeof p.text==="string"?{...p,text:remove(p.text)}:p):remove(item.content);
    input.push({...item,content});
  }
  return {...body,input};
}
export function panelOnly(body){
  let text=body.input;
  if(Array.isArray(text)){
    const item=text.at(-1);
    if(item?.role!=="user"||item.type!=="message")return false;
    text=item.content;
    if(Array.isArray(text)){
      if(text.length!==1||text[0].type!=="input_text")return false;
      text=text[0].text;
    }
  }
  return typeof text==="string"&&/^wb\s*设置$/i.test(text.trim());
}
export function sendPanelLink(res,body,url,sendJson){
  const text="[打开本对话的 WorkBuddy 设置]("+url+")\n\n可切换模型、思考强度和上下文预算。保存后从下一轮生效。";
  const part={type:"output_text",text,annotations:[]};
  const msg={id:"msg_"+randomUUID(),type:"message",role:"assistant",status:"completed",content:[part]};
  const response={id:"resp_"+randomUUID(),model:body.model,object:"response",created_at:Math.floor(Date.now()/1000),
    output:[msg],status:"completed",usage:null,error:null,incomplete_details:null};
  if(body.stream===false)return sendJson(res,200,response);
  res.writeHead(200,{"Content-Type":"text/event-stream; charset=utf-8","Cache-Control":"no-store"});
  sseWrite(res,"response.created",{response:{...response,status:"in_progress",output:[]}});
  sseWrite(res,"response.output_item.added",{output_index:0,item:{...msg,status:"in_progress",content:[]}});
  sseWrite(res,"response.content_part.added",{output_index:0,content_index:0,item_id:msg.id,part:{...part,text:""}});
  sseWrite(res,"response.output_text.delta",{output_index:0,content_index:0,item_id:msg.id,delta:text,logprobs:[]});
  sseWrite(res,"response.output_text.done",{output_index:0,content_index:0,item_id:msg.id,text,logprobs:[]});
  sseWrite(res,"response.content_part.done",{output_index:0,content_index:0,item_id:msg.id,part});
  sseWrite(res,"response.output_item.done",{output_index:0,item:msg});
  sseWrite(res,"response.completed",{response});
  res.end("data: [DONE]\n\n");
}
