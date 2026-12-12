import {socialThreadKey} from "./social-inbox-human.js";
import {operatorProfile} from "./social-inbox-operator-profiles.js";
// Reuse the existing private Telegram operator group via an internal transport.
import {operatorCategory} from "./social-inbox-ai.js";
import {SOCIAL_USAGE_MAX_AGE} from "./social-inbox-usage.js";
import {eventIdentity} from "./social-inbox-send.js";
import {routeFor} from "./social-inbox-routes.js";
import {detectReplyLanguage} from "./language.js";
const labels={"price-objection":"Цена / возражение","technical-issue":"Техническая проблема","private-payment-account":"Личная оплата / аккаунт"};
const explanations={
  "price-objection":"Клиент спрашивает о цене, тарифе или выражает возражение по стоимости.",
  "technical-issue":"Клиент сообщает о проблеме с приложением или просит техническую помощь.",
  "private-payment-account":"Клиенту нужна проверка личного платежа или состояния аккаунта. Не запрашивайте секретные данные."
};
const cap=20; // conservative proposed UTC daily ceiling; reservations include ambiguous outcomes
const blocked=reason=>({status:"blocked",reason});
const validChat=x=>typeof x==="string"&&/^-[1-9][0-9]{5,19}$/.test(x);
export async function notifySocialOperator(env,{route,context,telegram,leaseActive,clock=Date.now}={}){
  if(env?.SOCIAL_INBOX_OPERATOR_ENABLED!=="true"||env.SOCIAL_INBOX_HUMAN_CONTROL_ENABLED!=="true"||env.SOCIAL_INBOX_EXACT_READ_ENABLED!=="true"||typeof telegram!=="function"||typeof leaseActive!=="function"||!validChat(String(env.ADMIN_CHAT_ID??"")))return blocked("disabled");
  const canonical=routeFor(route?.group,route?.accountId,route?.platform),event=context?.event;
  if(!canonical||!event||event.accountId!==canonical.accountId||event.platform!==canonical.platform||event.language!==canonical.language||!String(env.SOCIAL_INBOX_OPERATOR_ACCOUNT_IDS??"").split(",").map(s=>s.trim()).includes(event.accountId))return blocked("scope");
  const profile=operatorProfile(canonical);
  if(!profile||!["comment","dm"].includes(event.channel))return blocked("profile-unverified");
  const lang=detectReplyLanguage(event.language==="tg"?"tj":event.language,context.text??"");
  const category=operatorCategory(context.text,lang==="tj"?"tg":lang);
  if(!category)return {status:"not-selected"};
  const db=env.DB,chatId=String(env.ADMIN_CHAT_ID);
  try{
    if(!await leaseActive())return blocked("lease");
    const {id}=await eventIdentity(event,"operator-alert",env.SOCIAL_INBOX_EVENT_HMAC_SECRET);
    const thread=await socialThreadKey(event,env.SOCIAL_INBOX_EVENT_HMAC_SECRET);
    if(await db.prepare("SELECT id FROM social_inbox_operator_alerts WHERE id=?").bind(id).first())return blocked("duplicate");
    const control=await db.prepare("SELECT paused FROM social_inbox_control WHERE singleton=1").bind().first();
    if(control?.paused!==0)return blocked("paused");
    const account=await db.prepare("SELECT paused FROM social_inbox_account_control WHERE account_id=?").bind(event.accountId).first();
    if(account?.paused!==0)return blocked("account-paused");
    // Check configured destination against Telegram itself. No arbitrary chat from webhook input.
    const chat=await telegram("getChat",{chat_id:chatId});
    if(String(chat?.id)!==chatId||!["group","supergroup"].includes(chat?.type)||chat.username||chat.active_usernames?.length)return blocked("destination-unverified");
    if(!await leaseActive())return blocked("lease");
    const now=clock(),day=new Date(now).toISOString().slice(0,10);
    const reservation=await db.prepare(`INSERT INTO social_inbox_operator_alerts(id,category,day,created_at,status)
      SELECT ?,?,?,?,'reserved' WHERE EXISTS(SELECT 1 FROM social_inbox_control WHERE singleton=1 AND paused=0)
      AND EXISTS(SELECT 1 FROM social_inbox_account_control WHERE account_id=? AND paused=0)
      AND NOT EXISTS(SELECT 1 FROM social_inbox_thread_control WHERE thread_key=? AND paused=1)
      AND (SELECT count(*) FROM social_inbox_operator_alerts WHERE day=?)<?
      ON CONFLICT DO NOTHING`).bind(id,category,day,now,event.accountId,thread,day,cap).run();
    if(reservation?.success!==true||reservation.meta?.changes!==1)return blocked("cap-or-duplicate");
    let status="uncertain";
    try{
      const allowed=await db.prepare(`SELECT 1 AS allowed FROM social_inbox_operator_alerts WHERE id=? AND status=\'reserved\' AND EXISTS(SELECT 1 FROM social_inbox_control WHERE singleton=1 AND paused=0) AND EXISTS(SELECT 1 FROM social_inbox_account_control WHERE account_id=? AND paused=0) AND NOT EXISTS(SELECT 1 FROM social_inbox_thread_control WHERE thread_key=? AND paused=1)`).bind(id,event.accountId,thread).first();
      if(allowed?.allowed===1&&await leaseActive()){
        const message=await telegram("sendMessage",{chat_id:chatId,text:"HSK AI Social Support\n"+labels[category]+"\n"+profile.name+" · "+profile.handle+" · "+canonical.language.toUpperCase()+"\nКанал: "+(event.channel==="dm"?"Личное сообщение":"Комментарий")+"\nПричина: "+explanations[category]+"\nВремя UTC: "+new Date(now).toISOString()+"\nСлучай: "+id.slice(0,12)+"\nОткройте аккаунт и ответьте в самой соцсети. В Telegram отвечать не нужно.",reply_markup:{inline_keyboard:[[{text:"Открыть "+profile.name+" · "+profile.handle,url:profile.url}]]},link_preview_options:{is_disabled:true}});
        if(String(message?.chat?.id)===chatId&&Number.isSafeInteger(message?.message_id)&&message.message_id>0)status="sent";
      }
    }catch{} // Never blindly retry a Telegram send with unknown outcome.
    const settled=await db.prepare("UPDATE social_inbox_operator_alerts SET status=? WHERE id=? AND status='reserved'").bind(status,id).run();
    if(settled?.success!==true||settled.meta?.changes!==1)return {status:"uncertain"};
    return {status};
  }catch{return blocked("unavailable");}
}

// One private admin alert per UTC month. Reserve durably before sending.
// Ambiguous delivery remains consumed; never blindly resend a Telegram alert.
export async function notifySocialUsageWarning(env,{telegram,clock=Date.now}={}){
  if(env?.SOCIAL_INBOX_OPERATOR_ENABLED!=="true"||typeof telegram!=="function"||!validChat(String(env.ADMIN_CHAT_ID??"")))return blocked("disabled");
  const chatId=String(env.ADMIN_CHAT_ID),now=clock(),month=new Date(now).toISOString().slice(0,7),db=env.DB;
  try{
    const due=await db.prepare("SELECT 1 AS due FROM social_inbox_usage_evidence u LEFT JOIN social_inbox_monthly m ON m.month=u.month WHERE u.singleton=1 AND u.month=? AND u.complete=1 AND u.checked_at BETWEEN ? AND ? AND length(u.evidence_ref)>0 AND u.sent+COALESCE(m.reservations,0)>=8000 AND m.warning_state IS NULL").bind(month,now-SOCIAL_USAGE_MAX_AGE,now).first();
    if(due?.due!==1)return blocked("duplicate-or-unavailable");
    const chat=await telegram("getChat",{chat_id:chatId});
    if(String(chat?.id)!==chatId||!["group","supergroup"].includes(chat?.type)||chat.username||chat.active_usernames?.length)return blocked("destination-unverified");
    const r=await db.prepare(`INSERT INTO social_inbox_monthly(month,reservations,warning_state)
      SELECT ?,0,'reserved' WHERE EXISTS(SELECT 1 FROM social_inbox_usage_evidence u WHERE u.singleton=1 AND u.month=? AND u.complete=1 AND u.checked_at BETWEEN ? AND ? AND length(u.evidence_ref)>0 AND u.sent+COALESCE((SELECT reservations FROM social_inbox_monthly WHERE month=?),0)>=8000)
      ON CONFLICT(month) DO UPDATE SET warning_state='reserved' WHERE social_inbox_monthly.warning_state IS NULL`).bind(month,month,now-SOCIAL_USAGE_MAX_AGE,now,month).run();
    if(r?.success!==true||r.meta?.changes!==1)return blocked("duplicate-or-unavailable");
    let state="uncertain";
    try{
      const sent=await telegram("sendMessage",{chat_id:chatId,text:"HSK AI Social Inbox: достигнут порог 8 000 сообщений за "+month+" (консервативный учёт). Проверьте общий лимит Zernio 10 000; автоматические ограничения остаются активными."});
      if(String(sent?.chat?.id)===chatId&&Number.isSafeInteger(sent.message_id)&&sent.message_id>0)state="sent";
    }catch{}
    const settled=await db.prepare("UPDATE social_inbox_monthly SET warning_state=? WHERE month=? AND warning_state='reserved'").bind(state,month).run();
    return {status:settled?.success===true&&settled.meta?.changes===1?state:"uncertain"};
  }catch{return blocked("unavailable");}
}
