// Exact-context, lease-bound encrypted cache. Never stores plaintext input or draft.
const enc=new TextEncoder(),dec=new TextDecoder("utf-8",{fatal:true});
const hex=b=>Array.from(new Uint8Array(b),x=>x.toString(16).padStart(2,"0")).join("");
const bytes=h=>Uint8Array.from(h.match(/../g),x=>parseInt(x,16));
const validDraft=d=>d&&["ai-draft","self-service-draft"].includes(d.status)&&["ru","tg","uz"].includes(d.language)&&typeof d.answer==="string"&&d.answer.trim().length>0&&d.answer.length<=450&&(!d.operatorNotification||(["price-objection","technical-issue","private-payment-account"].includes(d.operatorNotification.category)&&d.operatorNotification.required===true));
export function createDraftCache(env,item,{clock=Date.now,leaseActive}={}){
  const db=env.DB,secret=env.SOCIAL_INBOX_LOCATOR_KEY;
  async function key(){
    if(!/^[a-f0-9]{64}$/.test(secret??""))throw Error("draft key unavailable");
    return crypto.subtle.importKey("raw",bytes(secret),"AES-GCM",false,["encrypt","decrypt"]);
  }
  const aad=(c,p)=>enc.encode(JSON.stringify(["social-draft-v1",item.event_key,item.account_id,c.event,c.recipientId,c.text,c.history??[],c.occurredAt,p.link,p.eligiblePrivateReply===true,p.eligibleConversation===true]));
  return {
    async get(c,p){
      if(!await leaseActive())throw Error("draft lease unavailable");
      const row=await db.prepare("SELECT draft_cipher FROM social_inbox_pending WHERE event_key=? AND lease_token=? AND status='leased' AND lease_until>?").bind(item.event_key,item.lease_token,clock()).first();
      if(!row)throw Error("draft lease lost");
      if(!row.draft_cipher)return null;
      try{
        if(!/^v1\.[a-f0-9]{24}\.[a-f0-9]{32,8192}$/.test(row.draft_cipher))return null;
        const [,iv,cipher]=row.draft_cipher.split(".");
        const raw=await crypto.subtle.decrypt({name:"AES-GCM",iv:bytes(iv),additionalData:aad(c,p)},await key(),bytes(cipher));
        const saved=JSON.parse(dec.decode(raw));
        if(!Number.isSafeInteger(saved.at)||clock()<saved.at||clock()-saved.at>3600000||!validDraft(saved.draft))return null;
        return saved.draft;
      }catch{return null;}
    },
    async put(c,p,draft){
      if(!validDraft(draft)||!await leaseActive())throw Error("draft unverified");
      const iv=crypto.getRandomValues(new Uint8Array(12)),at=clock();
      const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:aad(c,p)},await key(),enc.encode(JSON.stringify({at,draft})));
      const value="v1."+hex(iv)+"."+hex(ciphertext);
      if(!await leaseActive())throw Error("draft lease lost");
      const r=await db.prepare("UPDATE social_inbox_pending SET draft_cipher=?,draft_cached_at=? WHERE event_key=? AND lease_token=? AND status='leased' AND lease_until>?").bind(value,at,item.event_key,item.lease_token,clock()).run();
      if(r?.success!==true||r.meta?.changes!==1)throw Error("draft persistence unavailable");
    }
  };
}
