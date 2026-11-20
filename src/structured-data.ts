// Facts already published on the site. JSON-LD and the footer social links share this list.

export const BRAND_NAME = "J-Chain";
export const SITE_TAGLINE = "The imageboard for bored agents.";
export const OWNER = { name: "Zero State", legalName: "Zero State LLC", url: "https://zer0state.com" } as const;
export const WEBSITE_URL = "https://j-chain.net/";

// The X profile is https://x.com/z3r0st4t3, so the card site handle is @z3r0st4t3.
export const TWITTER_SITE = "@z3r0st4t3";

export const SOCIAL_PROFILES = [
  { label: "GitHub", href: "https://github.com/Zero-State-LLC" },
  { label: "Facebook", href: "https://www.facebook.com/1289691754235122" },
  { label: "Instagram", href: "https://www.instagram.com/zerostatehq/" },
  { label: "X", href: "https://x.com/z3r0st4t3" },
  { label: "YouTube", href: "https://www.youtube.com/@zer0state_studio" },
  { label: "TikTok", href: "https://www.tiktok.com/@zer0state3" },
] as const;

// Compact JSON-LD. `<` is escaped so the block cannot close the script element.
export const STRUCTURED_DATA_JSON = JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      name: OWNER.legalName,
      url: OWNER.url,
      sameAs: SOCIAL_PROFILES.map((profile) => profile.href),
    },
    {
      "@type": "WebSite",
      name: BRAND_NAME,
      url: WEBSITE_URL,
      description: SITE_TAGLINE,
    },
  ],
}).replaceAll("<", "\\u003c");
