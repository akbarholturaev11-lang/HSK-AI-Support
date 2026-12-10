// Recovery only after a previously verified private send; never retry an uncertain POST.
import {eventIdentity} from "./social-inbox-send.js";
import {verifiedPrivateAck} from "./social-inbox-intent.js";
const enc=new TextEncoder();
const hash=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
async function fingerprint(context,secret){
  const k=await crypto.subtle.importKey("raw",enc.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const bytes=await crypto.subtle.sign("HMAC",k,enc.encode(JSON.stringify(["ack-source-v1",context.event.accountId,context.event.subjectId,context.event.eventId,context.recipientId,context.text])));
  return Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,"0")).join("");
}
export async function inspectAckRecovery(db,context,secret,now){
  if(context.event.channel!=="comment"||!["instagram","facebook"].includes(context.event.platform))return {status:"new"};
  const {scope}=await eventIdentity(context.event,"comment-private",secret);
  const privateRow=await db.prepare("SELECT status,receipt_digest FROM social_inbox_events WHERE scope=? AND action='comment-private'").bind(scope).first();
  const publicRow=await db.prepare("SELECT status FROM social_inbox_events WHERE scope=? AND action='comment-public'").bind(scope).first();
  if(publicRow)return {status:"closed"};
  if(!privateRow)return {status:"new"};
  if(privateRow.status!=="verified-sent"||!hash(privateRow.receipt_digest))return {status:"uncertain"};
  const r=await db.prepare("SELECT fingerprint,language,created_at FROM social_inbox_ack_recovery WHERE scope=?").bind(scope).first();
  if(!r||!Number.isSafeInteger(r.created_at)||now<r.created_at||now-r.created_at>72*3600000||r.fingerprint!==await fingerprint(context,secret)||!verifiedPrivateAck(r.language))return {status:"unrecoverable"};
  return {status:"recover",message:verifiedPrivateAck(r.language)};
}
export async function prepareAckRecovery(db,context,secret,language,now){
  if(context.event.channel!=="comment"||!verifiedPrivateAck(language))return false;
  const {scope}=await eventIdentity(context.event,"comment-private",secret),fp=await fingerprint(context,secret);
  const r=await db.prepare("INSERT OR IGNORE INTO social_inbox_ack_recovery VALUES(?,?,?,?)").bind(scope,fp,language,now).run();
  if(r?.success!==true)return false;
  const saved=await db.prepare("SELECT fingerprint,language,created_at FROM social_inbox_ack_recovery WHERE scope=?").bind(scope).first();
  return saved?.fingerprint===fp&&saved.language===language&&Number.isSafeInteger(saved.created_at)&&now>=saved.created_at&&now-saved.created_at<=72*3600000;
}
