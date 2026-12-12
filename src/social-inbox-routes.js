// Exact owned account scope; Facebook TJ revalidated by live V2 read 13/13 and granted Meta scopes on 2026-12-11. Does not confer inbox write permission.
// Source commit 0c10da061e524ffc338124869b50931d34a53473; blob 947672a91bc5b4db709223fc63f2b4d35da19189.
export const ROUTES=Object.freeze([
  {
    "accountId": "6a411e989d9472faae10a430",
    "platform": "instagram",
    "language": "ru",
    "group": "ru-primary",
    "blocked": false
  },
  {
    "accountId": "6ac96e053f8f4ffc10b0655f",
    "platform": "youtube",
    "language": "ru",
    "group": "ru-primary",
    "blocked": false
  },
  {
    "accountId": "6ae16327a2845fbdb07e5ccb",
    "platform": "tiktok",
    "language": "ru",
    "group": "tiktok-telegram",
    "blocked": false
  },
  {
    "accountId": "6b145428ebb2edc0b5789da6",
    "platform": "facebook",
    "language": "ru",
    "group": "ru-facebook-threads",
    "blocked": false
  },
  {
    "accountId": "6b0e4c4607c1f06a91c319ed",
    "platform": "threads",
    "language": "ru",
    "group": "ru-facebook-threads",
    "blocked": false
  },
  {
    "accountId": "6ae0f16205fd6f5357f8503d",
    "platform": "instagram",
    "language": "tg",
    "group": "tg-primary",
    "blocked": false
  },
  {
    "accountId": "6ae160123787e4c71b522d64",
    "platform": "youtube",
    "language": "tg",
    "group": "tg-primary",
    "blocked": false
  },
  {
    "accountId": "6ae16064ecf91092adba7d68",
    "platform": "tiktok",
    "language": "tg",
    "group": "tiktok-facebook",
    "blocked": false
  },
  {
    "accountId": "6ae161de384955d3b3ff194b",
    "platform": "facebook",
    "language": "tg",
    "group": "tiktok-facebook",
    "blocked": false
  },
  {
    "accountId": "6b1a511951d03445f9fe0cc4",
    "platform": "instagram",
    "language": "uz",
    "group": "uz-instagram-tiktok",
    "blocked": false
  },
  {
    "accountId": "6b1a4b7460ecbd4e0e077dff",
    "platform": "tiktok",
    "language": "uz",
    "group": "uz-instagram-tiktok",
    "blocked": false
  },
  {
    "accountId": "6b145c28edc5856a8dab2afe",
    "platform": "instagram",
    "language": "ru",
    "group": "ru-expert",
    "blocked": false
  },
  {
    "accountId": "6b145e03f40382cce6b48cc2",
    "platform": "tiktok",
    "language": "ru",
    "group": "ru-expert",
    "blocked": false
  }
].map(Object.freeze));
export const routeFor=(group,id,platform)=>ROUTES.find(r=>r.group===group&&r.accountId===id&&r.platform===platform&&!r.blocked);

// Shared credential names for exact read and usage refresh.
export const ZERNIO_KEY_NAMES=Object.freeze({"ru-primary":["ZERNIO_RU_API_KEY","ZERNIO_API_KEY"],"tg-primary":["ZERNIO_TG_API_KEY"],"tiktok-telegram":["ZERNIO_TIKTOK_TELEGRAM_API_KEY"],"tiktok-facebook":["ZERNIO_TIKTOK_FACEBOOK_API_KEY"],"ru-facebook-threads":["ZERNIO_RU_FACEBOOK_THREADS_API_KEY"],"ru-expert":["ZERNIO_EXPERT_API_KEY"],"uz-instagram-tiktok":["ZERNIO_UZ_INSTAGRAM_TIKTOK_API_KEY"]});

// Exact connected account handles read from authenticated Zernio account list
// 2026-12-12. Facebook RU returned a display name, not a verified @handle.
// A direct reply to an owner comment is independent of this mention map.
export const OWN_COMMENT_HANDLES=Object.freeze({
  "6a411e989d9472faae10a430": "hskai.app",
  "6ac96e053f8f4ffc10b0655f": "hskai-app",
  "6ae16327a2845fbdb07e5ccb": "hskai.app",
  "6b0e4c4607c1f06a91c319ed": "hskai.app",
  "6ae0f16205fd6f5357f8503d": "hskai.tj",
  "6ae160123787e4c71b522d64": "hskai-tj",
  "6ae16064ecf91092adba7d68": "hskai.tj",
  "6ae161de384955d3b3ff194b": "Akbarholturaev",
  "6b1a511951d03445f9fe0cc4": "hskai.uz",
  "6b1a4b7460ecbd4e0e077dff": "hskai.uz",
  "6b145c28edc5856a8dab2afe": "kh.akbarjonn",
  "6b145e03f40382cce6b48cc2": "kh.akbarjonn"
});
