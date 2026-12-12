# Social Inbox — all-account acceptance (2026-12-12)

Current release gate, superseding historical single-account pilot limits in the previous PR notes. The owner requires each connected comment-capable account to be tested individually, not a blanket rollout. No account is considered accepted merely because its credential group or another account passed. Existing production was independently observed active on 13 accounts on 2026-12-12 (execution true, global paused=0); reconcile the existing sender and obtain controlled test authorization before changing production. Do not silently disable other accounts, merge, or deploy this draft.

| Account (registry group) | Language | HSK comment action | Live acceptance |
|---|---|---|---|
| Instagram ru-primary | RU | Private link + verified public ACK | Pending |
| YouTube ru-primary | RU | Public profile-link guidance | Pending |
| TikTok tiktok-telegram | RU | Public profile-link guidance | Pending |
| Facebook ru-facebook-threads | RU | Private link + verified public ACK | Pending |
| Threads ru-facebook-threads | RU | Public profile-link guidance | Pending |
| Instagram tg-primary | TJ | Private link + verified public ACK | Pending |
| YouTube tg-primary | TJ | Public profile-link guidance | Pending |
| TikTok tiktok-facebook | TJ | Public profile-link guidance | Pending |
| Facebook tiktok-facebook | TJ | Private link + verified public ACK | Pending |
| Instagram uz-instagram-tiktok | UZ | Private link + verified public ACK | Pending |
| TikTok uz-instagram-tiktok | UZ | Public profile-link guidance | Pending |
| Instagram ru-expert | RU | Private link + verified public ACK | Pending |
| TikTok ru-expert | RU | Public profile-link guidance | Pending |

Scope: exact ROUTES in src/social-inbox-routes.js (13; 4 Instagram + 2 Facebook + 4 TikTok + 2 YouTube + 1 Threads). Telegram publishing is not a Social Inbox comment route. Official Zernio comment-private contract supports only Instagram/Facebook; TikTok conversation messaging is a separate capability, not comment-to-DM. YouTube/Threads have no DM path. Do not claim a private send for a public-only route. Verify actual profile/channel download link before testing profile guidance.

## Acceptance procedure (repeat per account)

1. Read-only preflight: exact account ID/platform/group, current connected permission, signed webhook delivery or documented recovery path, native automation disabled, exact recipient/post/comment, public reply access, current usage, localized profile link and current Worker version. Record evidence timestamp/reference; no secrets or customer content in docs.
2. Owner chooses one fresh controlled comment on their own post, posted from a different test account. Bind test authorization to that event, route and expiry; prevent unrelated production writes. A production isolation mechanism is still a gate, not implemented/verified by the unit tests. Do not activate other accounts as part of this test.
3. For each of 6 Meta accounts, check HSK -> one link in private inbox (including Message Requests) -> one localized public success acknowledgement after independent scoped receipt; separately check a confirmed refusal -> one public failure fallback. If real refusal cannot safely be reproduced, label live refusal unverified; simulate without deliberately creating an abusive or excessive request. A generic timeout, 429 or unknown/consumed result is not proof of failure; never resend an ambiguous private POST or claim delivery.
4. For each of 7 public-only accounts, check exactly one localized public profile-link reply and zero private attempts. Verify V1 TikTok/YouTube and V2 Threads receipt in the exact comment thread.
5. On each route, replay the identical authenticated test event or verify idempotency against the same scoped comment. Require one reservation per permitted action and no second provider POST. For all routes also test an ordinary inbound question, own/replied comment exclusion, wrong signature/foreign scope, and stop/pause behavior; Meta inbound DM requires a separate conversation test.
6. Record exact commit, Worker version, account group, signed event evidence, independent provider receipt, D1 action/status count, user visual confirmation (if applicable), duplicate result and timestamp. Distinguish provider acceptance from actual recipient seeing the message. Pause/release the exact test authorization and reconcile any reserved/uncertain rows; never delete dedupe or replay historical ambiguous sends.
7. Mark each row PASS only after its own evidence. Missing access, missing receipt, unsupported operation or unknown response is BLOCKED/UNVERIFIED, not PASS. All 13 account rows must pass applicable gates before release. Main merge and live rollout remain separate approvals.

## Code verification

The shared exact HSK copy is localized RU/TJ/UZ across the registry. Confirmed non-send public fallback is recoverable after temporary public preflight failure without a second private attempt. Recovery binds source fingerprint and durable outcome; unverified writes remain closed. Existing non-keyword support, consent, quota, HMAC, receipt and dedupe gates are preserved. Tests simulate the provider and use SQLite; they do not prove actual V2 error envelope, webhook delivery, or account-level write rights. The V1 documented Instagram refusal codes are used conservatively; the actual V2 failure shape remains an explicit live gate. No endpoint switching or blind retry.

Sources: https://docs.zernio.com/comments/send-private-reply-to-comment ; https://docs.zernio.com/platforms/tiktok ; https://docs.zernio.com/platforms/youtube ; https://docs.zernio.com/platforms/threads ; https://docs.zernio.com/platforms/facebook ; https://docs.zernio.com/platforms/instagram . Historical implementation and deployment evidence remains in PR #34 discussion.

## Owner clarification — keep normal interaction open

- A duplicate means the **same platform comment/message ID**, not a person writing the same text twice. A new comment from the same person is a new request and receives the link again; no recipient-level HSK frequency restriction. New incoming DM messages likewise remain eligible for ordinary conversation. Existing provider windows, consent/STOP and anti-duplicate checks remain; do not add manual approval, keyword-only restrictions or artificial per-user delays.
- If a private HSK attempt is uncertain, provide the neutral public profile-link guidance without claiming success or failure. If public preflight temporarily blocks, recover only the public reply when permitted. A 429 must respect Retry-After. If the quota evidence for private messaging is unavailable, public comments (including ordinary AI replies) remain eligible; no private send without quota. Do not retry the same ambiguous private POST, but a new comment ID is independent.
- HSK is only a deterministic link shortcut, not the AI eligibility gate. Ordinary questions, objections and eligible Meta DM conversation keep the existing autonomous AI/knowledge pipeline, free provider and history handling. Do not turn normal answers into link-only templates. All live tests remain separate from CI.
