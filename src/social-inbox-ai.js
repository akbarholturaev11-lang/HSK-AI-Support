import {requiresHumanVerification} from "./logic.js";
import {createHumanControl,socialThreadKey} from "./social-inbox-human.js";
import {sanitizeConversationText,CONTEXT_MESSAGES} from "./conversation.js";
// Staged draft-only adapter. Shared Support AI, R2 and language detection; no social sends.
import {generateSocialSupportDraft} from "./ai.js";
import {detectReplyLanguage,isObviouslyWrongLanguage,conversationalFallback,isConversationalTurn} from "./language.js";
import {createKnowledgeSearch,readKnowledgeTopics,knowledgeEvidenceFacts} from "./knowledge.js";
import {classify,planReply,chineseAcknowledgement} from "./social-inbox-intent.js";
import {eventIdentity} from "./social-inbox-send.js";
import {isApprovedLinkResponse} from "./links.js";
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
// Stable, non-numeric product facts. Never invent a current tariff or individual entitlement.
const basicPricing={
 ru:{free:"Да, HSK AI можно использовать бесплатно с ограничениями. Для расширенного доступа есть подписка Pro. Актуальные условия и цены можно посмотреть в приложении.",price:"Есть бесплатный доступ с ограничениями и подписка Pro. Актуальная стоимость зависит от выбранного тарифа и отображается в приложении."},
 tg:{free:"Бале, дарсҳои ройгон ҳам ҳастанд. Барои истифодаи бештар обунаи Pro мавҷуд аст.",price:"Дастрасии ройгон бо маҳдудиятҳо ва обунаи Pro мавҷуд аст. Нархи ҳозира аз тарофаи интихобшуда вобаста аст ва дар барнома нишон дода мешавад."},
 uz:{free:"Ha, HSK AI ilovasidan cheklovlar bilan bepul foydalanish mumkin. Kengaytirilgan imkoniyatlar uchun Pro obunasi bor. Amaldagi narx va shartlar ilovada ko‘rsatiladi.",price:"Cheklangan bepul imkoniyatlar va Pro obunasi mavjud. Amaldagi narx tanlangan tarifga bog‘liq va ilovada ko‘rsatiladi."}
};
const simpleFree=/^(?:(?:салом|salom|привет|здравствуйте|hello|hi)[!.,?\s]+)?(?:это\s+)?(?:hsk\s*ai\s+)?(?:бесплатно|бесплатная|бесплатное|бесплатный|платно|ройгон(?:\s+аст)?|бепул(?:\s+ми)?|bepul(?:mi|\s+mi)?|pullikmi|free)(?:\s+ли)?[?!.\s]*$/iu;
const simplePrice=/^(?:(?:салом|salom|привет|здравствуйте)[!.,?\s]+)?(?:сколько стоит|какая цена|цена|стоимость|тарифы|нарх|чанд пул|нарх чанд пул|нархи чанд|narx|qancha turadi|қанча туради|нархи қанча|narxi qancha)[?!.\s]*$/iu;
// Answer actual learning questions using the verified course guide rather
// than turning every product question into a download CTA.
const learnQuestion=/(?:\bhsk\s*[1-6]\b|с нуля|с нул[яе]|начинающ|выучить китайск|уровн[яеи]|аз сифр|омӯхтан|омухтан|дарсҳои hsk|noldan|boshlang|o[‘’ʻ']rgan(?:moq|sam|ish)|darajasigacha)/iu;
const freeQuestion=/(?:бесплат|ройгон|бепул|bepul|pullikmi)/iu;
const objection=/(?:дорог|дешев|скидк|қимат|гарон|арзон|qimmat|arzon|chegirma|чегирма|почему платн|почему платить)/iu;
const courseAnswers={
 ru:"Да, можно начать с нуля. В HSK AI есть последовательные курсы HSK 1–4: слова, диалоги, грамматика и упражнения. Выбирайте доступный уровень; доступ к отдельным функциям зависит от тарифа.",
 tg:"Дар HSK AI забони хитоиро аз сифр омӯхта метавонед. Дарсҳои HSK 1–4 луғат, грамматика ва машқҳо доранд.",
 uz:"Ha, noldan boshlashingiz mumkin. HSK AI’da HSK 1–4 uchun lug‘at, dialog, grammatika va mashqlar ketma-ket berilgan. Mavjud darajani tanlang; ayrim imkoniyatlar tarifga bog‘liq."
};
const productSubject=/(?:ин аз чи фан аст|ин аз чӣ фан аст|аз чи фан|аз чӣ фан|кадом фан|кадом забон|какой язык|что за приложение|что такое hsk ai|qaysi fan|qaysi til|bu nima ilova|nima o[‘’ʻ']rgatadi)/iu;
const otherLanguage=/(?:карегия|карейск|корейск|кореягӣ|кореягия|кореяги|koreys|koreyacha|японск|yapon|английск|ingliz)/iu;
const subjectAnswers={
 ru:"HSK AI — приложение для изучения китайского языка. Можно начать с нуля.",
 tg:"HSK AI барнома барои омӯзиши забони хитоӣ аст. Аз сифр ҳам сар кардан мумкин.",
 uz:"HSK AI xitoy tilini o‘rganish uchun ilova. Noldan ham boshlash mumkin."
};
const socialLang=x=>x==="tj"?"tg":x;
const supportLang=x=>x==="tg"?"tj":x;
const aiAnswerSafe=x=>typeof x==="string"&&x.trim().length>=3&&x.length<=450&&isApprovedLinkResponse(x)&&!sensitive.test(x.replace(/https?:\/\/[^\s<>"']+/giu,""))&&!/(?:исправлен|сообщил специалистам|хабар бердим|хабар додам|уже отправил|отправили вам|100%|гарантир|guarantee|пулро баргардонд)/iu.test(x);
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
// When the owner confirms Workers Free, the provider's hard free quota is
// authoritative. No synthetic billing evidence and no automatic paid upgrade.
// The same event identity prevents repeated inference, including fallback.
async function reserveFreeEvent(db,id,now){
  if(!db?.batch||!hash(id)||!Number.isSafeInteger(now))return false;
  try{
    const r=await db.batch([db.prepare("INSERT INTO social_inbox_ai_attempts(id,day,created_at) VALUES(?,?,?) ON CONFLICT DO NOTHING").bind(id,new Date(now).toISOString().slice(0,10),now)]);
    return r?.[0]?.success===true&&r[0].meta?.changes===1;
  }catch{return false;}
}
// Classify only the three owner-approved operator categories. No raw text in notification metadata.
export function operatorCategory(text,language){
  if(typeof text!=="string"||!text.trim()||text.length>600||sensitive.test(text))return null;
  const t=text.normalize("NFKC").toLowerCase().replace(/[‘’ʻʼ`]/gu,"'");
  if(isConversationalTurn(t))return null;
  // A routine availability question does not require human intervention.
  if(simpleFree.test(t)||simplePrice.test(t)||(freeQuestion.test(t)&&!objection.test(t)&&!privateCase.test(t)&&!requiresHumanVerification(t)))return null;
  if(privateRecord.test(t)||requiresHumanVerification(t))return "private-payment-account";
  if(classify(t,language)==="pricing"||/(?:дорог|дешев|скидк|цен[ауы]|стоимост|сколько стоит|бесплат|тариф|нарх|чанд пул|қимат|гарон|арзон|ройгон|bepul|qimmat|arzon|narx|tarif|chegirma|қанча туради|қиммат|арзон|бепул|чегирма|qancha turadi|почему платн|почему платить)/iu.test(t))return "price-objection";
  if(privateCase.test(t)||/(?:не открыв|не могу войти|вылет|завис|не загружа|сбой|не устанавлива|намешавад|кушода намешавад|намекунад|очилма|ишлама|хатолик|муаммо|ochilmay|ishlamay|muammo|yuklanmay|xatolik|crash|bug)/iu.test(t))return "technical-issue";
  return null;
}
export async function draftSocialReply(env,options={}){
  const draft=await draftCore(env,options);
  // Never send an empty-information boilerplate in a live DM when inference
  // is unavailable. Mark for review rather than trapping the user in a loop.
  // Genuine payment/account and technical/price alerts retain their path.
  const generic=["free-budget-unverified","budget-or-duplicate","knowledge-unavailable","answer-unverified"].includes(draft.reason);
  if(generic&&(env?.OPENROUTER_API_KEY||env?.SOCIAL_INBOX_CF_FREE_PLAN_CONFIRMED==="true"||options.context?.event?.channel==="dm")){
    // Public, explicitly addressed questions get an honest clarification,
    // never a fabricated product fact. Do not trap a DM in repetitive errors.
    if(options.context?.event?.channel==="comment"&&/[?？]|(?:^|\s)(?:как|почему|что|где|чем|сколько|если|чӣ|чаро|куҷо|чанд|qanday|nima|nega|qayerda|qancha)(?:\s|$)/iu.test(options.context.text))return safeFallback(draft.language,"unknown","clarification-needed");
    return {status:"review",reason:"no-meaningful-answer",draftFailure:draft.reason};
  }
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
  // "Рахмат" is shared informal Tajik/Uzbek. Keep the account locale for
  // ambiguous one-word acknowledgements instead of guessing the wrong script.
  const lang=/^(?:рахмат|rahmat|raxmat|салом|salom)[\s!?.…]*$/iu.test(text.trim())?supportLang(event.language):detectReplyLanguage(supportLang(event.language),text),language=socialLang(lang);
  if(sensitive.test(text))return blocked("unsafe-input");
  const conversational=conversationalFallback(text,lang);
  if(privateRecord.test(text)||requiresHumanVerification(text))return safeFallback(language,"private","private-record-unavailable");
  const intent=classify(text,language);
  // Only obvious, addressed Chinese praise/thanks gets the zero-model path.
  // Leave the account locale, permissions, opt-outs and send gates unchanged.
  if(event.channel==="comment"&&intent==="positive"&&chineseAcknowledgement(text)){
    return {status:"template",language,plan:planReply({text,language,platform:event.platform,channel:event.channel,link,eligibleConversation,eligiblePrivateReply,contextComplete:true,replyStatus:"candidate"})};
  }
  const ownerFree=env?.SOCIAL_INBOX_CF_FREE_PLAN_CONFIRMED==="true";
  const metered=!ownerFree&&validateFreeProof(proof,now);
  const primary=!!env?.AI?.run&&(metered||ownerFree);
  const backup=typeof env?.OPENROUTER_API_KEY==="string"&&!!env.OPENROUTER_API_KEY.trim();
  let aiFailure=null;
  // Keep an exact link keyword deterministic, but normal questions use AI first.
  if(text.trim().toLowerCase()!=="hsk"&&env?.SOCIAL_INBOX_AI_DRAFT_ENABLED==="true"&&(primary||backup)&&env.KB?.get){
    const history=Array.isArray(context.history)?context.history.slice(-CONTEXT_MESSAGES).flatMap(m=>{
      if(!["user","assistant"].includes(m.role)||typeof m.content!=="string"||sensitive.test(m.content)||privateRecord.test(m.content)||requiresHumanVerification(m.content))return [];
      const content=sanitizeConversationText(m.content);return content?[{role:m.role,content}]:[];
    }):[];
    const search=await createKnowledgeSearch(env,text,history);
    let requested=[],round=0,usePrimary=primary;
    aiFailure=safeFallback(language,"unknown","knowledge-unavailable");
    for(let page=await search.next();page;page=await search.next(requested)){
      const {records,remaining}=page;
      const facts=knowledgeEvidenceFacts(records);
      if(!facts.length)continue;
      let attempt;
      try{attempt=(await eventIdentity(event,round===0?"social-ai-draft":"social-ai-draft-"+round,secret)).id;}catch{return blocked("identity-unverified");}
      // Preserve the old measured Cloudflare allowance for each call. The
      // confirmed free plan and the free-only router use their own quotas.
      let primaryReserved=false,reserved=false;
      if(usePrimary){
        primaryReserved=ownerFree?await reserveFreeEvent(env.DB,attempt,now):await reserveSocialAi(env.DB,{id:attempt,now,proof});
        reserved=primaryReserved;
      }
      if(!reserved&&backup)reserved=await reserveFreeEvent(env.DB,attempt,now);
      if(!reserved){aiFailure=safeFallback(language,"temporary","budget-or-duplicate");break;}
      round++;
      const opts={lang,input:text,facts,history,remainingTopics:remaining,fetcher};
      const valid=o=>o?.status==="answer"&&aiAnswerSafe(o.answer)&&!isObviouslyWrongLanguage(lang,o.answer);
      const gap=o=>["no_knowledge","search_more"].includes(o?.status);
      // Do not increase the old metered provider's per-call input bound.
      let outcome=primaryReserved?await generateSocialSupportDraft(env,{...opts,facts:ownerFree?facts:knowledgeEvidenceFacts(records,5000)}):null;
      if(!valid(outcome)&&!gap(outcome)&&backup){
        const cleaned=sanitizeConversationText(text);
        if(cleaned&&!privateRecord.test(text)){
          outcome=await generateSocialSupportDraft(env,{...opts,input:cleaned,provider:"openrouter"});
          usePrimary=false;
        }
      }
      if(valid(outcome))return {status:"ai-draft",language,answer:outcome.answer};
      aiFailure=safeFallback(language,"unknown","answer-unverified");
      if(!gap(outcome)||!remaining.length)break;
      requested=outcome.status==="search_more"?outcome.topics??[]:[];
    }
  }
  // Only use deterministic replies if inference is unavailable or fails.
  if(conversational)return {status:"self-service-draft",language,answer:conversational,reason:"conversation"};
  const free=simpleFree.test(text.trim())||(freeQuestion.test(text)&&!objection.test(text)),price=simplePrice.test(text.trim())||intent==="pricing";
  if((productSubject.test(text)||otherLanguage.test(text))&&!privateCase.test(text)&&!objection.test(text)&&!metered){
    const records=await readKnowledgeTopics(env,free?["general","subscriptions"]:["general"]);
    const general=records.find(r=>r.topic==="general")?.facts??[];
    const sub=records.find(r=>r.topic==="subscriptions")?.facts??[];
    if(general.some(s=>/HSK AI is a Chinese-language learning product/i.test(s))){
      const freeVerified=sub.some(s=>/\bFREE limits\b/i.test(s))&&sub.some(s=>/\b(?:paid Pro|Pro plan|Pro trial)\b/i.test(s));
      if(!free||freeVerified)return {status:"self-service-draft",language,answer:subjectAnswers[language]+(free?" "+basicPricing[language].free:""),reason:"verified-product-subject"};
    }
  }
  // Prefer verified course facts when no inference is available. Do not
  // promise HSK 3.0 N4 or HSK 5/6, or guarantee exam outcomes.
  if(learnQuestion.test(text)&&!/(?:hsk\s*[56]|hsk\s*3\.0|n4\b)/iu.test(text)&&!metered&&!privateCase.test(text)&&!objection.test(text)){
    const records=await readKnowledgeTopics(env,free?["general","subscriptions"]:["general"]);
    const general=records.find(r=>r.topic==="general")?.facts??[];
    const sub=records.find(r=>r.topic==="subscriptions")?.facts??[];
    if(general.some(s=>/HSK 1[–-]4 courses/i.test(s)&&/vocabulary, dialogue, grammar and practice/i.test(s))){
      const freeVerified=sub.some(s=>/\bFREE limits\b/i.test(s))&&sub.some(s=>/\b(?:paid Pro|Pro plan|Pro trial)\b/i.test(s));
      if(!free||freeVerified)return {status:"self-service-draft",language,answer:courseAnswers[language]+(free?" "+basicPricing[language].free:""),reason:"verified-course-knowledge"};
    }
  }
  // The shared R2 subscription knowledge confirms the product has FREE limits and paid Pro.
  // This factual answer needs no model invocation or hard-coded current prices.
  if(free||price){
    const records=await readKnowledgeTopics(env,["subscriptions"]);
    const facts=records.flatMap(r=>r.facts);
    if(facts.some(s=>/\bFREE limits\b/i.test(s))&&facts.some(s=>/\b(?:paid Pro|Pro plan|Pro trial)\b/i.test(s))){
      return {status:"self-service-draft",language,answer:basicPricing[language][free?"free":"price"],reason:"verified-subscription-knowledge"};
    }
  }
  // Only unambiguous keyword and praise bypass AI. Product objections and questions get shared Support facts.
  if(text.trim().toLowerCase()==="hsk"||intent==="positive"||(["download","install"].includes(intent)&&!metered)){
    const plan=planReply({text,language,platform:event.platform,channel:event.channel,link,eligibleConversation,eligiblePrivateReply,contextComplete:true,replyStatus:"candidate"});
    return {status:"template",language,plan};
  }
  return aiFailure??safeFallback(language,"temporary","free-budget-unverified");
}
