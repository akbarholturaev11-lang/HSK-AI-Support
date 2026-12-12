// D1 binding only, no HTTP route, no network, no Telegram tables touched.
const hash=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
const actions=new Set(["comment-private","comment-public","conversation-reply","conversation-reminder"]);
const blocked=reason=>({status:"blocked",reason});
const gatesRequired=["enabled","accountVerified","nativeOverlapCleared","freshCandidate","writePermissionVerified","afterCutover","otherSendersCoordinated"];
import {SOCIAL_USAGE_MAX_AGE as maxAge} from "./social-inbox-usage.js";
function safeError(){return Error("social inbox state unavailable");}
async function run(db,sql,args,{countTrigger=false}={}){
  try{
    const r=await db.prepare(sql).bind(...args).run();
    // D1 meta.changes includes AFTER INSERT trigger writes; SQLite changes()
    // excludes them. A private reservation touches exactly one event and one
    // monthly counter. Never relax the check for other statements.
    const n=r?.meta?.changes;
    if(r?.success!==true||!(countTrigger?[0,1,2]:[0,1]).includes(n))throw safeError();
    return n===2?1:n;
  }catch{throw safeError();}
}
export function createInboxStore(db,{requireThreadControl=false,requireAccountControl=false,requireRecipientControl=false}={}){
  if(!db?.prepare)throw safeError();
  return {
    // Caller derives HMAC scope and action identity; never pass raw customer identifiers.
    // Single SQLite statement plus trigger atomically reserves and increments global budget.
    async reserve({id,scope,action,now,usage,gates,receiptType,threadKey,accountId,recipientKey}={}){
      if(!hash(id)||!hash(scope)||!actions.has(action)||!Number.isSafeInteger(now)||now<0||now>8640000000000000)return blocked("invalid-request");
      if(requireAccountControl&&(typeof accountId!=="string"||!/^([a-f0-9]{24})$/.test(accountId)))return blocked("account-control-unverified");
      if(requireThreadControl&&!hash(threadKey))return blocked("thread-control-unverified");
      if(requireRecipientControl&&!hash(recipientKey))return blocked("recipient-control-unverified");
      if(!gatesRequired.every(k=>gates?.[k]===true))return blocked("write-gate");
      if(action==="conversation-reminder"&&gates.reminderEligibilityVerified!==true)return blocked("reminder-gate");
      const month=new Date(now).toISOString().slice(0,7);
      const isPublic=action==="comment-public";
      let sent=0,expected="";
      if(isPublic){
        if(gates.publicBudgetVerified!==true)return blocked("public-budget-unverified");
        if(receiptType==="private-ack")expected="verified-sent";
        else if(receiptType==="private-fallback")expected="definitive-not-sent";
        else if(receiptType!=="ordinary-public")return blocked("invalid-public-type");
      }else{
        const age=now-Date.parse(usage?.checkedAt);
        if(usage?.verified!==true||usage?.complete!==true||usage.month!==month||!Number.isSafeInteger(usage.sent)||usage.sent<0||!Number.isFinite(age)||age<0||age>maxAge)return blocked("usage-unverified");
        sent=usage.sent;
        if(sent>=10000)return blocked("monthly-cap");
      }
      const attempt=crypto.randomUUID();
      const n=await run(db,`INSERT INTO social_inbox_events(id,scope,action,status,attempt,month,reserved_at)
        SELECT ?,?,?,'reserved',?,?,?
        WHERE EXISTS (SELECT 1 FROM social_inbox_control WHERE singleton=1 AND paused=0)
        AND (?=1 OR COALESCE((SELECT reservations FROM social_inbox_monthly WHERE month=?),0)+? < 10000)
        AND (?='' OR EXISTS(SELECT 1 FROM social_inbox_events WHERE scope=? AND action='comment-private' AND status=?))
        ${requireThreadControl?"AND NOT EXISTS(SELECT 1 FROM social_inbox_thread_control WHERE thread_key=? AND paused=1)":""}
        ${requireAccountControl?"AND EXISTS(SELECT 1 FROM social_inbox_account_control WHERE account_id=? AND paused=0)":""}
        ${requireRecipientControl?"AND NOT EXISTS(SELECT 1 FROM social_inbox_optout WHERE recipient_key=?)":""}
        ON CONFLICT DO NOTHING`,[id,scope,action,attempt,month,now,isPublic?1:0,month,sent,expected,scope,expected,...(requireThreadControl?[threadKey]:[]),...(requireAccountControl?[accountId]:[]),...(requireRecipientControl?[recipientKey]:[])],{countTrigger:!isPublic});
      if(!n)return blocked("paused-duplicate-budget-or-private-outcome");
      // Read-only warning may lag if unavailable; reservation remains consumed and no blind retry.
      let warning=null;
      if(!isPublic){
        try{const row=await db.prepare("SELECT reservations FROM social_inbox_monthly WHERE month=?").bind(month).first();if(Number.isSafeInteger(row?.reservations))warning=sent+row.reservations>=8000;}catch{}
      }
      return {status:"reserved",attempt,warning};
    },
    // Final fail-closed read after reservation; a pause during reservation cannot start a POST.
    async canSend({id,attempt,threadKey,accountId,recipientKey}={}){
      if(!hash(id)||typeof attempt!=="string"||(requireThreadControl&&!hash(threadKey))||(requireAccountControl&&!/^[a-f0-9]{24}$/.test(accountId??""))||(requireRecipientControl&&!hash(recipientKey)))return false;
      try{
        const r=await db.prepare(`SELECT 1 AS allowed FROM social_inbox_events e WHERE e.id=? AND e.attempt=? AND e.status='reserved'
          AND EXISTS(SELECT 1 FROM social_inbox_control WHERE singleton=1 AND paused=0)
          ${requireThreadControl?"AND NOT EXISTS(SELECT 1 FROM social_inbox_thread_control WHERE thread_key=? AND paused=1)":""}
          ${requireAccountControl?"AND EXISTS(SELECT 1 FROM social_inbox_account_control WHERE account_id=? AND paused=0)":""}
          ${requireRecipientControl?"AND NOT EXISTS(SELECT 1 FROM social_inbox_optout WHERE recipient_key=?)":""}`)
          .bind(id,attempt,...(requireThreadControl?[threadKey]:[]),...(requireAccountControl?[accountId]:[]),...(requireRecipientControl?[recipientKey]:[])).first();
        return r?.allowed===1;
      }catch{return false;}
    },
    async settle({id,attempt,status,verified=false,receiptDigest}={}){
      if(!hash(id)||typeof attempt!=="string"||!["uncertain","verified-sent","definitive-not-sent"].includes(status))return blocked("invalid-request");
      if(status==="verified-sent"&&(verified!==true||!hash(receiptDigest)))return blocked("unverified-receipt");
      if(status==="definitive-not-sent"&&verified!==true)return blocked("unverified-non-send");
      const n=await run(db,"UPDATE social_inbox_events SET status=?,receipt_digest=? WHERE id=? AND attempt=? AND status IN ('reserved','uncertain')",[status,status==="verified-sent"?receiptDigest:null,id,attempt]);
      return n?{status}:blocked("invalid-transition");
    },
  };
}
