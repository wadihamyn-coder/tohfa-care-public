import fs from 'node:fs';
import path from 'node:path';

const LINE_NAMES={complaints:'الشكاوى',new:'العملاء الجدد'};
const ms=()=>Date.now();
const parseTs=(v)=>{const n=Number(v);return Number.isFinite(n)&&n>0?(n<1e12?n*1000:n):ms()};
function deriveIssue(str=''){
 const t=String(str).toLowerCase();
 if(/استرجاع|استرداد|فلوسي|المبلغ/.test(t))return ['طلب استرجاع',true];
 if(/شكوى|بلاغ|مشكلة|مختلف|عيب|تالف|غلط/.test(t))return ['مشكلة في الطلب',true];
 if(/تأخر|وين طلبي|ما وصل|لم يصل/.test(t))return ['تأخر وصول الطلب',true];
 if(/تتبع|الشحن|التوصيل|موعد/.test(t))return ['متابعة الشحن',false];
 if(/سعر|متوفر|مقاس|لون|كم/.test(t))return ['استفسار عن منتج',false];
 return ['رسالة من عميل',false];
}
export class Store {
 constructor(dataDir){
  this.file=path.join(dataDir,'store.json'); fs.mkdirSync(dataDir,{recursive:true,mode:0o700});
  const defaultState={employees:[],chats:[],seenIds:[],attendanceLog:[]};
  try{const loaded=JSON.parse(fs.readFileSync(this.file,'utf8'));this.state={...defaultState,...loaded};}catch(e){if(e.code==='ENOENT')this.state=defaultState;else throw new Error('Cannot load saved customer data; refusing to overwrite it: '+e.message);}
  this.write();
 }
 write(){const temp=this.file+'.tmp';fs.writeFileSync(temp,JSON.stringify(this.state,null,2),{mode:0o600});fs.renameSync(temp,this.file)}
 async seen(id){if(!id)return false;if(this.state.seenIds.includes(id))return true;this.state.seenIds.push(id);this.state.seenIds=this.state.seenIds.slice(-3500);return false}
 inbound(line,phone,body,time,messageId){
  if(!LINE_NAMES[line])return;
  if(messageId&&this.state.seenIds.includes(line+':'+messageId))return;
  if(messageId){this.state.seenIds.push(line+':'+messageId);this.state.seenIds=this.state.seenIds.slice(-3500)}
  const timestamp=parseTs(time),dept=LINE_NAMES[line],text=String(body||'رسالة').slice(0,500);let c=this.state.chats.find(x=>x.key===line+':'+phone);
  const [issue,urgent]=deriveIssue(text);
  if(!c){const id=Math.max(0,...this.state.chats.map(x=>x.id))+1;c={id,key:line+':'+phone,phone:String(phone).slice(0,40),dept,staffId:null,issue,msg:text,wait:0,urgent,answered:false,receivedAt:timestamp,answeredAt:null,source:'integration'};this.state.chats.push(c)}
  else{const latest=c.lastInboundAt||c.receivedAt;if(timestamp>=latest){c.issue=issue;c.msg=text;c.lastInboundAt=timestamp;}if(c.answered&&timestamp>=(c.answeredAt||0)){c.urgent=urgent;c.answered=false;c.receivedAt=timestamp;c.answeredAt=null;c.wait=0;}else if(!c.answered){c.urgent=urgent||c.urgent;c.receivedAt=Math.min(c.receivedAt,timestamp);}}
  this.write();return c;
 }
 outbound(line,phone,time,messageId){
  if(!LINE_NAMES[line])return;
  if(messageId&&this.state.seenIds.includes(line+':'+messageId))return;
  if(messageId){this.state.seenIds.push(line+':'+messageId);this.state.seenIds=this.state.seenIds.slice(-3500)}
  const c=this.state.chats.find(x=>x.key===line+':'+phone);if(c){const timestamp=parseTs(time);if(!c.answered&&timestamp>=(c.lastInboundAt||c.receivedAt)){c.answered=true;c.answeredAt=timestamp;c.wait=Math.max(0,Math.round((timestamp-c.receivedAt)/60000));}}this.write();return c;
 }
 assign(id,staffId){const c=this.state.chats.find(x=>x.id===Number(id)),e=this.state.employees.find(x=>x.id===Number(staffId));if(!c)return false;if(staffId===null){c.staffId=null;this.write();return true;}if(!e||e.dept!==c.dept)return false;c.staffId=e.id;this.write();return true}
 employee(value){
  const {id,name,dept,start,end,workDays,deviceLabel}=value||{};if(typeof name!=='string'||!name.trim()||name.length>60||!Object.values(LINE_NAMES).includes(dept)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(start)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(end))return false;
  const days=Array.isArray(workDays)?workDays:[0,1,2,3,4,5,6];if(!days.length||days.length>7||days.some(d=>!Number.isInteger(d)||d<0||d>6)||new Set(days).size!==days.length)return false;
  const label=String(deviceLabel||'').slice(0,100);
  let e=this.state.employees.find(x=>x.id===Number(id));if(e){Object.assign(e,{name:name.trim(),dept,start,end,workDays:days,deviceLabel:label})}else{e={id:Math.max(0,...this.state.employees.map(x=>x.id))+1,name:name.trim(),dept,start,end,workDays:days,deviceLabel:label};this.state.employees.push(e)}this.write();return e;
 }
 attendance(id,action){const e=this.state.employees.find(x=>x.id===Number(id));if(!e||!['in','out'].includes(action))return false;const active=Number(e.lastCheckInAt||0)>Number(e.lastCheckOutAt||0);if(action==='in'&&active||action==='out'&&!active)return false;const now=Date.now();if(action==='in')e.lastCheckInAt=now;else e.lastCheckOutAt=now;this.state.attendanceLog??=[];this.state.attendanceLog.push({employeeId:e.id,action,time:now,source:'admin_manual'});this.state.attendanceLog=this.state.attendanceLog.slice(-3000);this.write();return true}
 snapshot(){return {employees:this.state.employees,chats:this.state.chats.map(c=>({...c,wait:c.answered?c.wait:Math.max(0,Math.floor((ms()-c.receivedAt)/60000))}))}}
}
