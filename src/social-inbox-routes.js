// Pinned exact owned account scope from Kantent publication registry. Does not confer inbox write permission.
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
    "blocked": true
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
