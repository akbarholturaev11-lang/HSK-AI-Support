// Pure draft planner: no provider calls, AI requests, credentials, logs or social writes.
// Account language is the default for short/ambiguous input. Human review is fail-closed.
const locales = {
  ru: {
    thanks:"Спасибо за ваш отзыв!", ack:"Ответили вам в личных сообщениях!",
    fallback:"Подробности об HSK AI — по ссылке в профиле.",
    download:"Вот ссылка для скачивания HSK AI:",
    pricing:"Актуальные тарифы можно посмотреть в приложении HSK AI.",
    product:"Информация об HSK AI и скачивание приложения:",
    install:"Откройте страницу загрузки и выберите инструкцию для вашего устройства:",
  },
  tg: {
    thanks:"Ташаккур барои фикратон!", ack:"Ба личка ҷавоб фиристодем!",
    fallback:"Маълумот дар бораи HSK AI дар ссылкаи профил.",
    download:"Ссылка барои боргирии HSK AI:",
    pricing:"Нархҳои ҳозираро дар барномаи HSK AI дидан мумкин аст.",
    product:"Маълумот дар бораи HSK AI ва боргирии барнома:",
    install:"Саҳифаи боргириро кушоед ва дастури мувофиқи дастгоҳатонро интихоб кунед:",
  },
  uz: {
    thanks:"Fikringiz uchun rahmat!", ack:"Javobni shaxsiy xabarga yubordik!",
    fallback:"HSK AI haqida ma’lumot profilimizdagi havolada.",
    download:"HSK AI ilovasini yuklab olish uchun havola:",
    pricing:"Amaldagi tariflarni HSK AI ilovasida ko‘rishingiz mumkin.",
    product:"HSK AI haqida ma’lumot va ilovani yuklab olish:",
    install:"Yuklab olish sahifasini oching va qurilmangizga mos ko‘rsatmani tanlang:",
  },
};
const words={
  ru:{
    issue:/жалоб|обман|мошен|возврат|списал|не работает|не открыва|не получ|не могу|ошибк|не приш|оплатил|оплатила|поддержк/u,
    app:/приложени|hsk\s*ai|подписк|тариф|скачат|установ|загруз|где.*ссылк|сколько стоит|какая цена|цена.*(?:hsk|курс|прилож)|ссылк.*(?:hsk|прилож)/u,
    pricing:/цен[ауы]|стоит|стоимост|тариф|подписк|платн|бесплат/u,
    install:/установ|android|андроид|iphone|айфон|windows|виндовс/u,
    download:/скачат|загруз|ссылк/u,
    positive:/^(?:спасибо(?: большое)?|благодарю|супер|класс|отлично|круто|молодцы)[!.\s]*$/u,
  },
  tg:{
    issue:/шикоят|фиреб|баргардон|кор намекунад|намешавад|наметавонам|хато|пардохт кардам|пул гирифт/u,
    app:/барнома|илова|hsk\s*ai|обуна|тариф|боргир|скача|насб|ссылка|нарх|чанд пул|чӣ қадар/u,
    pricing:/нарх|чанд пул|чӣ қадар|тариф|обуна|ройгон|пулакӣ/u,
    install:/насб|android|андроид|iphone|айфон|windows/u,
    download:/боргир|скача|ссылка/u,
    positive:/^(?:раҳмат|рахмат|ташаккур|офарин|бисёр хуб|хеле хуб)[!.\s]*$/u,
  },
  uz:{
    issue:/shikoyat|aldov|qaytar|ishlamay|ochilmay|yuklanmay|xato|to'ladim|pul yech|yordam kerak|muammo|bo'lmay/u,
    app:/ilova|dastur|hsk\s*ai|obuna|tarif|yuklab|o'rnat|havola|silka|narx|qancha turadi/u,
    pricing:/narx|qancha|tarif|obuna|bepul|pullik/u,
    install:/o'rnat|android|iphone|ayfon|windows/u,
    download:/yuklab|havola|silka/u,
    positive:/^(?:rahmat|raxmat|katta rahmat|zo'r|ajoyib|yaxshi|barakalla)[!.\s]*$/u,
  },
};
const normalize = s=>s.normalize("NFKC").toLowerCase().replace(/[‘’ʻʼ`]/gu,"'").trim();
const allIssues = text=>Object.values(words).some(w=>w.issue.test(text));
// Exact, non-factual Chinese acknowledgements. Match the entire comment,
 // never a fragment inside a question, complaint, correction or quotation.
export function chineseAcknowledgement(text){
  if(typeof text!=="string"||text.length>160)return null;
  const t=normalize(text).replace(/[!。！.，、\s]+$/u,"");
  if(/^(?:很棒|太棒了|真棒|好棒|棒极了|棒極了|非常棒|真不错|真不錯|不错|不錯)$/u.test(t))return "谢谢！❤️";
  if(/^(?:太好了|很好|非常好|真好)$/u.test(t))return "谢谢你的支持！";
  if(/^(?:加油|一起加油)$/u.test(t))return "一起加油！";
  if(/^(?:谢谢|謝謝|谢谢你|謝謝你|多谢|多謝|感谢|感謝|非常感谢|非常感謝)$/u.test(t))return "不客气！";
  return null;
}
const positiveEmoji = /^(?:[❤️❤👍👏🔥😍🥰😊🤩💯✨🙏🙌🎉]+|[\s\uFE0F])+$/u;
const suspicious = /https?:\/\/|www\.|(?:^|\s)@[\w.]+|ignore (?:all|previous)|system prompt|игнорируй|инструкци[ию].*систем|парол|password|паспорт|номер карты|\b(?:\d[ -]?){12,19}\b/u;
const question = /[?？]|(?:^|\s)(?:как|почему|зачем|что|где|какой|сколько|чем|чӣ|чаро|чӣ тавр|куҷо|кадом|чанд|qanday|nima|nega|qayerda|qayerdan|qaysi|qancha)(?:\s|$)/u;

export function classify(text,language){
  if(!locales[language]||typeof text!=="string") return "review";
  const t=normalize(text), w=words[language];
  if(!t) return "skip";
  if(t.length>600||suspicious.test(t)||allIssues(t)) return "review";
  if(t==="hsk") return "download";
  // Never interpret an HSK level or an educational question as a product request solely from HSK.
  if(w.app.test(t)){
    if(w.pricing.test(t)) return "pricing";
    if(w.install.test(t)) return "install";
    if(w.download.test(t)) return "download";
    return "product";
  }
  if(w.positive.test(t)||positiveEmoji.test(t)||chineseAcknowledgement(t)) return "positive";
  if(question.test(t)) return "education-review";
  return "review";
}

const verifiedLink = value=>{
  try{
    const u=new URL(value);
    return u.protocol==="https:"&&u.hostname==="hskai.app"&&!u.username&&!u.password&&!u.port&&u.pathname==="/download"&&!u.hash?u.href:null;
  }catch{return null;}
};
// Owner-approved unifiedCommentCta (2026-12-14), Kantent main
// 8d223685d53e9cb26daf2b03e2322d62e1591cbb, language CTA registries.
// This is reply transport guidance, not permission to add a CTA to a video.
const publicDownloadCopy=Object.freeze({
  ru:{youtube:"Ссылка для скачивания HSK AI — в профиле.",tiktok:"Скачать HSK AI можно на сайте hskai.app.",threads:"Скачать HSK AI: https://hskai.app/download"},
  tg:{youtube:"Силкаи боргирии HSK AI дар профил.",tiktok:"HSK AI-ро аз сомонаи hskai.app боргирӣ кунед.",threads:"Ссылка барои боргирии HSK AI: https://hskai.app/download"},
  uz:{youtube:"HSK AI ilovasini yuklab olish havolasi profilda.",tiktok:"HSK AI ilovasini hskai.app saytidan yuklab oling.",threads:"HSK AI ilovasini yuklab olish: https://hskai.app/download"}
});
export function publicDownloadGuidance(language,platform){
  return publicDownloadCopy[language]?.[platform]??null;
}
const productIntent = new Set(["download","install","pricing","product"]);
const metaPlatforms = new Set(["instagram","facebook"]);

// Context/capabilities must come from verified provider and operator gates, never from message text.
// links are injected from a verified canonical account/platform map; do not invent UTM parameters.
export function planReply({text,language,platform,channel,eligiblePrivateReply=false,eligibleConversation=false,link,contextComplete=false,replyStatus}={}){
  const intent=classify(text,language), copy=locales[language];
  const result={intent,action:"review"};
  if(!copy||!["comment","dm"].includes(channel)) return result;
  if(intent==="skip") return {intent,action:"skip"};
  if(!contextComplete||replyStatus!=="candidate") return result;
  if(intent==="positive"){
    if(channel==="dm"&&!eligibleConversation) return result;
    return {intent,action:channel==="dm"?"dm-draft":"public-draft",message:(channel==="comment"?chineseAcknowledgement(text):null)??copy.thanks};
  }
  if(!productIntent.has(intent)) return result;
  const url=verifiedLink(link);
  if(!url) return {...result,reason:"verified-download-link-required"};
  const message=copy[intent]+"\n"+url;
  if(channel==="dm") return eligibleConversation?{intent,action:"dm-draft",message}:result;
  if(metaPlatforms.has(platform)&&eligiblePrivateReply)
    return {intent,action:"private-then-public-draft",privateMessage:message,publicAfterVerifiedPrivate:copy.ack,publicFallback:copy.fallback};
  // No claim that a private message was sent. No cold DM on unsupported platforms.
  return {intent,action:"public-draft",message:(["download","install"].includes(intent)?publicDownloadGuidance(language,platform):null)??copy.fallback};
}

// Only the future executor may pass a provider-verified outcome. HTTP success alone is insufficient.
export function choosePublicAfterPrivate(plan,outcome){
  if(plan?.action!=="private-then-public-draft") return null;
  if(outcome?.status==="verified-sent"&&typeof outcome.receiptId==="string"&&outcome.receiptId.trim())
    return plan.publicAfterVerifiedPrivate;
  if(outcome?.status==="definitive-not-sent") return plan.publicFallback;
  // timeout/ambiguous response => reconcile; never retry or claim success blindly
  return null;
}

const genericClarification=new Set(["clarification-needed","knowledge-unavailable","answer-unverified","budget-or-duplicate","free-budget-unverified"]);
const appSurface=/(?:приложени|барнома|илова|ilova|dastur|hsk\s*ai|\b(?:apk|pwa)\b|mini[\s-]*app)/iu;
const failureReport=/(?:не\s+(?:работа|открыва|загружа|устанавлива)|не могу войти|вылета|завис|сбой|кор намекунад|кушода намешавад|(?:ишлама|очилма|юкланма)|(?:ishlamay|ochilmay|yuklanmay|o'rnatilmay))/iu;

// Compose one already-validated Support draft into the existing transport policy.
export function planSupportDraft({draft,text,platform,channel,eligiblePrivateReply=false,eligibleConversation=false,link}={}){
  const language=draft?.language,copy=locales[language];
  if(!copy||!["comment","dm"].includes(channel))return {action:"review"};
  if(draft.status==="template")return planReply({text,language,platform,channel,eligiblePrivateReply,eligibleConversation,link,contextComplete:true,replyStatus:"candidate"});
  if(!["ai-draft","self-service-draft"].includes(draft.status)||typeof draft.answer!=="string"||!draft.answer.trim()||draft.answer.length>450)return {action:"review"};
  const intent=classify(text,language);
  let message=draft.answer;
  if(intent==="skip")return {action:"skip"};
  if(channel==="dm")return eligibleConversation?{intent,action:"dm-draft",message}:{action:"review"};
  // Recompute the same safe, exact acknowledgement for a legacy cached draft.
  if(intent==="positive"&&chineseAcknowledgement(text))return {intent,action:"public-draft",message:chineseAcknowledgement(text)};
  // Guard at send-plan time, including cached drafts created before this change.
  // An unanswerable public question is not evidence that the app malfunctioned.
  if(draft.status==="self-service-draft"&&genericClarification.has(draft.reason)){
    const normalized=typeof text==="string"?normalize(text):"";
    if(draft.operatorNotification?.category==="price-objection")message=copy.pricing;
    else if(!appSurface.test(normalized)||!failureReport.test(normalized))return {intent,action:"review"};
  }
  // Ordinary questions receive the actual answer where the user asked them.
  const appRelated=["download","install"].includes(intent)||!!draft.operatorNotification;
  if(appRelated&&metaPlatforms.has(platform)&&eligiblePrivateReply)return {intent,action:"private-then-public-draft",privateMessage:message,publicAfterVerifiedPrivate:copy.ack,publicFallback:platform==="facebook"&&!draft.operatorNotification?message:copy.fallback};
  // Do not post account/payment/technical-case details publicly when private delivery is unavailable.
  if(draft.operatorNotification)return {intent,action:"public-draft",message:copy.fallback};
  // Normal public questions deserve the actual approved answer, not a generic link.
  return {intent,action:"public-draft",message};
}

export const verifiedPrivateAck=language=>Object.hasOwn(locales,language)?locales[language].ack:null;
