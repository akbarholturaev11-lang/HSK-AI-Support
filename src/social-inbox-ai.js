import {openRouterReady,reserveOpenRouterFree,callOpenRouterFree} from "./social-inbox-openrouter.js";
import {requiresHumanVerification} from "./logic.js";
import {createHumanControl,socialThreadKey} from "./social-inbox-human.js";
import {sanitizeConversationText,CONTEXT_MESSAGES} from "./conversation.js";
// Staged draft-only adapter. Shared Support AI, R2 and language detection; no social sends.
import {generateSocialSupportDraft} from "./ai.js";
import {detectReplyLanguage,isObviouslyWrongLanguage} from "./language.js";
import {rankKnowledgeTopics,readKnowledgeTopics,knowledgeEvidenceFacts,KNOWLEDGE_TOPICS} from "./knowledge.js";
import {classify,planReply} from "./social-inbox-intent.js";
import {eventIdentity} from "./social-inbox-send.js";
const hash=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
const blocked=reason=>({status:"review",reason});
const sensitive=/(?:https?:\/\/|www\.|(?:^|\s)@[\w.]+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\d[ -]?){12,19}|password|парол|паспорт|номер карты|card number|api[_ -]?key|ignore.{0,30}(?:instructions|previous)|system prompt|игнорируй|промпт|пин.?код|одноразов|верификацион|код подтверждения|cvv|otp)/iu;
const privateCase=/(?:возврат|списал|оплатил|оплатила|мошен|обман|пардохт кардам|пул гирифт|to[‘’'ʻ]ladim|pul yech|qaytar|не приш|чек|receipt|refund|шикоят|shikoyat|жалоб|не работает|ишлама|кор намекунад|xato|ошибк|хато)/iu;
// Selected cases notify the existing operator independently of the customer reply. Never invent private record access.
const privateRecord=/(?:возврат|списал|оплатил|оплатила|мошен|обман|пардохт кардам|пул гирифт|to[‘’'ʻ]ladim|pul yech|qaytar|не приш|чек|receipt|refund)/iu;
const selfService={
 ru:{private:"Я не могу проверить личный платёж или состояние вашего аккаунта в этой переписке. Проверьте статус в приложении и не публикуйте платёжные данные или коды.",unknown:"Не могу подтвердить точный ответ на этот вопрос. Уточните, пожалуйста, что именно вы хотите узнать или на каком шаге возникла проблема.",temporary:"Сейчас не могу проверить точную информацию. Уточните вопрос или шаг, на котором возникла проблема."},
 tg:{private:"Ман дар ин суҳбат пардохт ё ҳолати ҳисоби шахсии шуморо санҷида наметавонам. Ҳолатро дар барнома санҷед ва маълумоти пардохт ё рамзҳоро нашр накунед.",unknown:"Ҷавоби дақиқро тасдиқ карда наметавонам. Лутфан, аниқ кунед, ки чӣ донистан мехоҳед ё дар кадом қадам мушкил пайдо шуд.",temporary:"Ҳоло маълумоти дақиқро санҷида наметавонам. Лутфан, савол ё қадами мушкилро аниқ кунед."},
 uz:{private:"Bu suhbatda shaxsiy to‘lovingiz yoki hisobingiz holatini tekshira olmayman. Holatni ilovada tekshiring, to‘lov ma’lumotlari yoki tasdiqlash kodlarini oshkor qilmang.",unknown:"Aniq javobni tasdiqlay olmayman. Nimani bilmoqchisiz yoki qaysi bosqichda muammo yuz berdi? Iltimos, aniqlashtiring.",temporary:"Hozir aniq ma’lumotni tekshira olmayman. Savolingizni yoki muammo yuz bergan bosqichni aniqlashtiring."}
};
const safeFallback=(language,kind,reason)=>({status:"self-service-draft",language,answer:selfService[language][kind],reason});
const socialLang=x=>x==="tj"?"tg":x;
const supportLang=x=>x==="tg"?"tj":x;
const aiAnswerSafe=x=>typeof x==="string"&&x.trim().length>=3&&x.length<=450&&!sensitive.test(x)&&!/(?:исправлен|сообщил специалистам|хабар бердим|хабар додам|уже отправил|отправили вам|100%|гарантир|guarantee|пулро баргардонд)/iu.test(x);
// This proof must come from a trusted account-wide Cloudflare usage reader, not request data.
// Until that reader exists and confirms Free hard limit + model upper bound, AI stays blocked.
export function validateFreeProof(p,now){
  if(!p||p.verified!==true||p.freePlanHardLimitVerified!==true||p.accountWideComplete!==true||
    p.modelCostUpperBoundVerified!==true||p.day!==new Date(now).toISOString().slice(0,10))return false;
  const age=now-p.checkedAt;
  return Number.isSafeInteger(p.checkedAt)&&age>=0&&age<=60000&&
    Number.isSafeInteger(p.usedNeurons)&&p.usedNeurons>=0&&
    Number.isSafeInteger(p.maxNeuronsPerCall)&&p.maxNeuronsPerCall>0&&
    Number.isSafeInteger(p.socialDailyNeurons)&&p.socialDailyNeurons>0&&p.socialDailyNeurons<=2000&&
    Number.isSafeInteger(p.telegramReserveNeurons)&&p.telegramReserveNeurons>=1000&&p.telegramReserveNeurons<10000&&
    Number.isSafeInteger(p.maxCalls)&&p.maxCalls>0&&p.maxCalls<=100;
}
export async function reserveSocialAi(db,{id,now,proof}={}){
  if(!db?.batch||!hash(id)||!Number.isSafeInteger(now)||!validateFreeProof(proof,now))return false;
  const p=proof,day=p.day,cost=p.maxNeuronsPerCall;
  try{
    // D1 batch is transactional. Insert attempt only if global and social budgets permit it.
    // Conservative accounting counts today's local reservations in addition to provider usage.
    const result=await db.batch([
      db.prepare(`INSERT INTO social_inbox_ai_attempts(id,day,created_at)
        SELECT ?,?,? WHERE COALESCE((SELECT calls FROM social_inbox_ai_budget WHERE day=?),0)<?
        AND COALESCE((SELECT reserved_neurons FROM social_inbox_ai_budget WHERE day=?),0)+?<=?
        AND COALESCE((SELECT reserved_neurons FROM social_inbox_ai_budget WHERE day=?),0)+?+?<=?
        AND NOT EXISTS(SELECT 1 FROM social_inbox_ai_attempts WHERE id=?)
        ON CONFLICT DO NOTHING`).bind(id,day,now,day,p.maxCalls,day,cost,p.socialDailyNeurons,day,cost,p.usedNeurons,10000-p.telegramReserveNeurons,id),
      db.prepare(`INSERT INTO social_inbox_ai_budget(day,calls,reserved_neurons)
        SELECT ?,1,? WHERE changes()=1
        ON CONFLICT(day) DO UPDATE SET calls=calls+1,reserved_neurons=reserved_neurons+excluded.reserved_neurons`).bind(day,cost)
    ]);
    return result?.length===2&&result.every(x=>x.success===true)&&result[0].meta?.changes===1&&result[1].meta?.changes===1;
  }catch{return false;}
}
// Classify only the three owner-approved operator categories. No raw text in notification metadata.
export function operatorCategory(text,language){
  if(typeof text!=="string"||!text.trim()||text.length>600||sensitive.test(text))return null;
  const t=text.normalize("NFKC").toLowerCase().replace(/[‘’ʻʼ`]/gu,"'");
  if(privateRecord.test(t)||requiresHumanVerification(t))return "private-payment-account";
  if(classify(t,language)==="pricing"||/(?:дорог|дешев|скидк|цен[ауы]|стоимост|сколько стоит|бесплат|тариф|нарх|чанд пул|қимат|гарон|арзон|ройгон|bepul|qimmat|arzon|narx|tarif|chegirma|қанча туради|қиммат|арзон|бепул|чегирма|qancha turadi|почему платн|почему платить)/iu.test(t))return "price-objection";
  if(privateCase.test(t)||/(?:не открыв|не могу войти|вылет|завис|не загружа|сбой|не устанавлива|намешавад|кушода намешавад|намекунад|очилма|ишлама|хатолик|муаммо|ochilmay|ishlamay|muammo|yuklanmay|xatolik|crash|bug)/iu.test(t))return "technical-issue";
  return null;
}
export async function draftSocialReply(env,options={}){
  const draft=await draftCore(env,options);
  // Independent notification intent, never confirmation of delivery.
  if(["ai-draft","self-service-draft","template"].includes(draft.status)){
    const category=operatorCategory(options.context?.text,draft.language);
    if(category)return {...draft,operatorNotification:{category,required:true}};
  }
  return draft;
}
async function draftCore(env,{context,link,proof,now=Date.now(),secret,eligibleConversation=false,eligiblePrivateReply=false,fetcher=fetch}={}){
  const event=context?.event,text=context?.text;
  if(!event||!["comment","dm"].includes(event.channel)||!["ru","tg","uz"].includes(event.language)||typeof text!=="string"||!text.trim()||text.length>600)return blocked("invalid-or-untrusted");
  if(env?.SOCIAL_INBOX_HUMAN_CONTROL_ENABLED==="true"){
    try{const control=createHumanControl(env.DB),thread=await socialThreadKey(event,secret);
      if((await control.state(thread)).paused)return blocked("human-paused");
    }catch{return blocked("human-control-unavailable");}
  }
  const lang=detectReplyLanguage(supportLang(event.language),text),language=socialLang(lang);
  if(sensitive.test(text))return blocked("unsafe-input");
  if(privateRecord.test(text)||requiresHumanVerification(text))return safeFallback(language,"private","private-record-unavailable");
  const intent=classify(text,language);
  // Only unambiguous keyword and praise bypass AI. Product objections and questions get shared Support facts.
  if(text.trim().toLowerCase()==="hsk"||intent==="positive"){
    const plan=planReply({text,language,platform:event.platform,channel:event.channel,link,eligibleConversation,eligiblePrivateReply,contextComplete:true,replyStatus:"candidate"});
    return {status:"template",language,plan};
  }
  const primaryReady=!!env?.AI?.run&&validateFreeProof(proof,now),backupReady=openRouterReady(env);
  if(env?.SOCIAL_INBOX_AI_DRAFT_ENABLED!=="true"||!env.KB?.get||(!primaryReady&&!backupReady))return safeFallback(language,"temporary","free-budget-unverified");
  // Only known approved product topics; unknown educational questions need verified educational KB first.
  // History is ephemeral and supplied by the exact authenticated DM reader; never mix accounts.
  const history=event.channel==="dm"&&Array.isArray(context.history)?context.history.slice(-CONTEXT_MESSAGES).flatMap(m=>{
    if(!["user","assistant"].includes(m.role)||typeof m.content!=="string"||sensitive.test(m.content)||privateCase.test(m.content))return [];
    const content=sanitizeConversationText(m.content);return content?[{role:m.role,content}]:[];
  }):[];
  const topics=rankKnowledgeTopics(text,history,KNOWLEDGE_TOPICS).slice(0,3);
  const records=await readKnowledgeTopics(env,topics);
  const facts=knowledgeEvidenceFacts(records,5000);
  if(!facts.length)return safeFallback(language,"unknown","knowledge-unavailable");
  let attempt;
  try{attempt=(await eventIdentity(event,"social-ai-draft",secret)).id;}catch{return blocked("identity-unverified");}
  const usePrimary=primaryReady&&await reserveSocialAi(env.DB,{id:attempt,now,proof});
  if(!usePrimary&&!backupReady)return blocked("budget-or-duplicate");
  // For the external provider, do not export DM history, recipient IDs, or obvious personal data.
  const backupInput=sanitizeConversationText(text);
  const externalPrivate=/(?:\d{5,}|(?:\+?\d[\s().-]*){7,}|мой номер|мой адрес|my phone|my address|рақами ман|манзили ман|telefon raqam|телефон рақам|manzilim|манзилим)/iu;
  const freeBackup=backupReady&&typeof backupInput==="string"&&backupInput.trim()&&!externalPrivate.test(text)&&!sensitive.test(text)?async(system,primaryFailed)=>{
    if(!await reserveOpenRouterFree(env.DB,{id:attempt,now,primaryFailed}))return null;
    return callOpenRouterFree(env,{system,input:backupInput,fetcher});
  }:undefined;
  const answer=await generateSocialSupportDraft(env,{lang,input:text,facts,history,usePrimary,freeBackup});
  if(!aiAnswerSafe(answer)||isObviouslyWrongLanguage(lang,answer))return safeFallback(language,"unknown","answer-unverified");
  // A draft is not delivery permission. Do not claim a private reply was sent.
  return {status:"ai-draft",language,answer};
}
