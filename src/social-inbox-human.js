// Shared per-thread human override and in-memory conversation context.
import {sanitizeConversationText,CONTEXT_TTL_SECONDS,CONTEXT_MESSAGES} from "./conversation.js";
import {requiresHumanVerification} from "./logic.js";
const enc=new TextEncoder(),hash=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
const id=x=>typeof x==="string"&&x.length>0&&x.length<=512&&!/[\x00-\x1f]/.test(x);
const privateText=/(?:возврат|списал|оплатил|пардохт кардам|пул гирифт|to[‘’'ʻ]ladim|pul yech|чек|receipt|refund|password|парол|паспорт|ignore.{0,30}(?:instructions|previous)|system prompt|игнорируй|промпт)/iu;
export async function socialThreadKey(event,secret){
  if(!event||!["comment","dm"].includes(event.channel)||![event.accountId,event.platform,event.subjectId].every(id)||(event.channel==="comment"&&!id(event.eventId))||typeof secret!=="string"||enc.encode(secret).length<32)throw Error("thread identity unavailable");
  const k=await crypto.subtle.importKey("raw",enc.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const b=await crypto.subtle.sign("HMAC",k,enc.encode(JSON.stringify(["social-thread-v1",event.accountId,event.platform,event.channel,event.subjectId,event.channel==="comment"?event.eventId:null])));
  return Array.from(new Uint8Array(b),n=>n.toString(16).padStart(2,"0")).join("");
}
export function safeSocialHistory(rows,{participantId,excludeId,now=Date.now()}={}){
  if(!Array.isArray(rows)||!id(participantId))return [];
  const eligible=rows.filter(m=>m.id!==excludeId&&Number.isFinite(Date.parse(m.createdAt))&&Date.parse(m.createdAt)<=now&&now-Date.parse(m.createdAt)<=CONTEXT_TTL_SECONDS*1000&&
    !m.isDeleted&&!m.contentNotRetained&&!m.noRenderableContent&&!m.attachments?.length&&!m.deliveryError&&
    (m.direction==="incoming"?m.senderId===participantId:m.direction==="outgoing"&&["human","api"].includes(m.sentVia)&&["sent","delivered","read","played"].includes(m.deliveryStatus)));
  return eligible.sort((a,b)=>Date.parse(a.createdAt)-Date.parse(b.createdAt)).slice(-CONTEXT_MESSAGES).flatMap(m=>{
    if(typeof m.message!=="string"||privateText.test(m.message)||requiresHumanVerification(m.message))return [];
    const content=sanitizeConversationText(m.message);
    return content?[{role:m.direction==="incoming"?"user":"assistant",content}]:[];
  });
}
export function latestHumanAt(rows,now=Date.now()){
  if(!Array.isArray(rows))return null;
  const times=rows.filter(m=>m.direction==="outgoing"&&m.sentVia==="human"&&!m.isDeleted&&!m.deliveryError&&["sent","delivered","read","played"].includes(m.deliveryStatus)).map(m=>Date.parse(m.createdAt)).filter(t=>Number.isFinite(t)&&t<=now&&now-t<=72*3600000);
  return times.length?Math.max(...times):null;
}
export function createHumanControl(db){
  if(!db?.prepare)throw Error("human control unavailable");
  return {
    async state(key){
      if(!hash(key))throw Error("invalid thread");
      const r=await db.prepare("SELECT paused,changed_at,reason FROM social_inbox_thread_control WHERE thread_key=?").bind(key).first();
      if(r==null)return {paused:false};
      if(![0,1].includes(r.paused)||!Number.isSafeInteger(r.changed_at))throw Error("invalid control state");
      return {paused:r.paused===1,changedAt:r.changed_at,reason:r.reason};
    },
    async observeHuman(key,at){
      if(!hash(key)||!Number.isSafeInteger(at)||at<0)throw Error("invalid observation");
      // A delayed or duplicate webhook cannot override a newer operator release.
      const r=await db.prepare("INSERT INTO social_inbox_thread_control VALUES(?,1,?,'human') ON CONFLICT(thread_key) DO UPDATE SET paused=1,changed_at=excluded.changed_at,reason='human' WHERE excluded.changed_at>social_inbox_thread_control.changed_at").bind(key,at).run();
      if(r?.success!==true)throw Error("human control unavailable");
      return this.state(key);
    },
    async operatorSet(key,{paused,now,authorized=false}={}){
      if(authorized!==true||!hash(key)||typeof paused!=="boolean"||!Number.isSafeInteger(now)||now<0)return false;
      // Resume only a known paused thread; no blind release of unknown controls.
      const r=paused?await db.prepare("INSERT INTO social_inbox_thread_control VALUES(?,1,?,'operator-pause') ON CONFLICT(thread_key) DO UPDATE SET paused=1,changed_at=excluded.changed_at,reason='operator-pause' WHERE excluded.changed_at>=social_inbox_thread_control.changed_at").bind(key,now).run():
        await db.prepare("UPDATE social_inbox_thread_control SET paused=0,changed_at=?,reason='operator-resume' WHERE thread_key=? AND paused=1 AND changed_at<=?").bind(now,key,now).run();
      if(r?.success!==true)throw Error("human control unavailable");
      return r.meta?.changes===1;
    }
  };
}
