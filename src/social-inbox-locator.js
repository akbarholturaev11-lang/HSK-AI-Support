// Signed webhook resource locator; stored encrypted and bound to the pending row.
const enc=new TextEncoder(),dec=new TextDecoder("utf-8",{fatal:true});
const valid=x=>typeof x==="string"&&x.length>0&&x.length<=512&&!/[\x00-\x1f]/.test(x)&&x!=="."&&x!=="..";
const hex=b=>Array.from(new Uint8Array(b),n=>n.toString(16).padStart(2,"0")).join("");
const bytes=h=>Uint8Array.from(h.match(/../g),x=>parseInt(x,16));
const aad=x=>enc.encode(JSON.stringify(["social-locator-v1",x.event_key,x.account_id,x.event_type,x.occurred_at]));
async function aes(secret){
  if(typeof secret!=="string"||!(/^[a-f0-9]{64}$/).test(secret))throw Error("locator key unavailable");
  return crypto.subtle.importKey("raw",bytes(secret),"AES-GCM",false,["encrypt","decrypt"]);
}
function isLocator(x){
  return x&&["comment","dm","outgoing","skip"].includes(x.kind)&&
    (x.kind==="skip"||[x.subjectId,x.eventId].every(valid));
}
export function locatorFromWebhook(p,route){
  if(p.event==="comment.received"){
    const c=p.comment;
    if(c?.author?.isOwnAccount===true||c?.isLive===true||c?.ad)return {kind:"skip"};
    if(c?.platform!==route.platform||![c.platformPostId,c.id].every(valid))return null;
    return {kind:"comment",subjectId:c.platformPostId,eventId:c.id,...(c.isReply===true?{nestedHint:true}:{})};
  }
  const m=p.message,c=p.conversation;
  if(!["message.received","message.sent"].includes(p.event)||!["instagram","facebook"].includes(route.platform)||m?.platform!==route.platform||!valid(c?.id)||m.conversationId!==c.id||!valid(m.platformMessageId))return null;
  if(p.event==="message.sent"&&m.direction==="outgoing")return {kind:"outgoing",subjectId:c.id,eventId:m.platformMessageId};
  if(p.event==="message.received"&&m.direction==="incoming")return {kind:"dm",subjectId:c.id,eventId:m.platformMessageId};
  return null;
}
export async function sealLocator(locator,row,secret){
  if(!isLocator(locator))throw Error("invalid locator");
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:aad(row)},await aes(secret),enc.encode(JSON.stringify(locator)));
  return "v1."+hex(iv)+"."+hex(cipher);
}
export async function openLocator(cipher,row,secret){
  if(typeof cipher!=="string"||!/^v1\.[a-f0-9]{24}\.[a-f0-9]{32,8192}$/.test(cipher))throw Error("invalid locator ciphertext");
  const [,iv,data]=cipher.split(".");
  const raw=await crypto.subtle.decrypt({name:"AES-GCM",iv:bytes(iv),additionalData:aad(row)},await aes(secret),bytes(data));
  const x=JSON.parse(dec.decode(raw));
  if(!isLocator(x))throw Error("invalid locator");
  return x;
}
