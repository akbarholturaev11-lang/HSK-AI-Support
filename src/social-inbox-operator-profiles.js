// Exact account ID -> provider-returned profile URL; read-only Zernio account list snapshot 2026-12-10.
// A profile link is not proof of live inbox access. Reverify when handles or connections change.
// No URL comes from customer message text, webhook body, or AI.
const profiles=Object.freeze({
  "6a411e989d9472faae10a430": [
    "instagram",
    "hskai.app",
    "https://instagram.com/hskai.app"
  ],
  "6ac96e053f8f4ffc10b0655f": [
    "youtube",
    "hskai-app",
    "https://youtube.com/@hskai-app"
  ],
  "6ae16327a2845fbdb07e5ccb": [
    "tiktok",
    "hskai.app",
    "https://tiktok.com/@hskai.app"
  ],
  "6b145428ebb2edc0b5789da6": [
    "facebook",
    "HSK AI",
    "https://facebook.com/1441148949088080"
  ],
  "6b0e4c4607c1f06a91c319ed": [
    "threads",
    "hskai.app",
    "https://threads.net/@hskai.app"
  ],
  "6ae0f16205fd6f5357f8503d": [
    "instagram",
    "hskai.tj",
    "https://instagram.com/hskai.tj"
  ],
  "6ae160123787e4c71b522d64": [
    "youtube",
    "hskai-tj",
    "https://youtube.com/@hskai-tj"
  ],
  "6ae16064ecf91092adba7d68": [
    "tiktok",
    "hskai.tj",
    "https://tiktok.com/@hskai.tj"
  ],
  "6ae161de384955d3b3ff194b": [
    "facebook",
    "Akbarholturaev",
    "https://facebook.com/1159152280609531"
  ],
  "6b1a511951d03445f9fe0cc4": [
    "instagram",
    "hskai.uz",
    "https://instagram.com/hskai.uz"
  ],
  "6b1a4b7460ecbd4e0e077dff": [
    "tiktok",
    "hskai.uz",
    "https://tiktok.com/@hskai.uz"
  ],
  "6b145c28edc5856a8dab2afe": [
    "instagram",
    "kh.akbarjonn",
    "https://instagram.com/kh.akbarjonn"
  ],
  "6b145e03f40382cce6b48cc2": [
    "tiktok",
    "kh.akbarjonn",
    "https://tiktok.com/@kh.akbarjonn"
  ]
});
const names=Object.freeze({"instagram":"Instagram","facebook":"Facebook","tiktok":"TikTok","youtube":"YouTube","threads":"Threads"});
export function operatorProfile(route){const p=profiles[route?.accountId];if(!p||p[0]!==route.platform||route.blocked)return null;return {name:names[p[0]],handle:p[1],url:p[2]};}
