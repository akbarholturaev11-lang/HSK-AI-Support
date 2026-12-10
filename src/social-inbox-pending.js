// Bounded private metadata lease. Future worker must re-read provider history; no sends here.
const valid=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
const MAX_ATTEMPTS=5,LEASE_MS=60000;
export function createPendingStore(db){
  if(!db?.prepare)throw Error("pending store unavailable");
  return {
    async claim(now){
      if(!Number.isSafeInteger(now))throw Error("invalid clock");
      const token=crypto.randomUUID();
      // Atomic claim across invocations, including expired leases; RETURNING exact private routing metadata.
      const r=await db.prepare(`UPDATE social_inbox_pending SET status='leased',lease_token=?,lease_until=?,attempts=attempts+1
        WHERE event_key=(SELECT event_key FROM social_inbox_pending WHERE attempts<? AND
        ((status='pending' AND available_at<=?) OR (status='leased' AND lease_until<=?))
        ORDER BY received_at,event_key LIMIT 1) RETURNING event_key,account_id,event_type,occurred_at,attempts,lease_token`).bind(token,now+LEASE_MS,MAX_ATTEMPTS,now,now).all();
      if(r?.success!==true||!Array.isArray(r.results)||r.results.length>1)throw Error("pending claim unverified");
      return r.results[0]??null;
    },
    async finish({eventKey,token,now,outcome}){
      if(!valid(eventKey)||typeof token!=="string"||!Number.isSafeInteger(now)||!["done","retry-read","review"].includes(outcome))throw Error("invalid completion");
      // Retry only unfinished READ work. A future sender must use separate outbound reservation.
      const r=await db.prepare(`UPDATE social_inbox_pending SET status=CASE WHEN ?='done' THEN 'done' WHEN ?='review' OR attempts>=? THEN 'review' ELSE 'pending' END,
        available_at=?,lease_token=NULL,lease_until=NULL WHERE event_key=? AND status='leased' AND lease_token=? AND lease_until>?`)
        .bind(outcome,outcome,MAX_ATTEMPTS,now+60000,eventKey,token,now).run();
      if(r?.success!==true||![0,1].includes(r.meta?.changes))throw Error("pending completion unverified");
      return r.meta.changes===1;
    },
    async sweep(now){
      if(!Number.isSafeInteger(now))throw Error("invalid clock");
      // Bounded cleanup; preserve recent dedupe keys. Exhausted leases need review, not infinite retries.
      const a=await db.prepare("UPDATE social_inbox_pending SET status='review',lease_token=NULL,lease_until=NULL WHERE event_key IN (SELECT event_key FROM social_inbox_pending WHERE status='leased' AND attempts>=5 AND lease_until<=? LIMIT 100)").bind(now).run();
      const b=await db.prepare("DELETE FROM social_inbox_pending WHERE event_key IN (SELECT event_key FROM social_inbox_pending WHERE status IN ('done','review') AND received_at<? LIMIT 100)").bind(now-7*86400000).run();
      if(a?.success!==true||b?.success!==true)throw Error("pending sweep unverified");
      return {review:a.meta.changes,pruned:b.meta.changes};
    },
  };
}
