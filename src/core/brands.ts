/**
 * Shop names → the shop's web domain, so the app can show the shop's real logo.
 * The logo itself is fetched by the Worker (GET /api/logo/:domain, worker/routes/logo.ts),
 * only for domains listed here. Unknown shops show a lettered badge instead.
 *
 * Add a shop: one line, a pattern on the bank text or row name, and its domain.
 */
const BRANDS: [RegExp, string][] = [
  // Groceries
  [/\b(prisma|s-market|sale\b|alepa|abc\b|s-kaupat)/i, "s-kaupat.fi"],
  [/\bk-(market|supermarket|citymarket|ruoka)|\bk market\b|citymarket/i, "k-ruoka.fi"],
  [/\blidl\b/i, "lidl.fi"],
  [/\btokmanni\b/i, "tokmanni.fi"],
  [/\bstockmann\b/i, "stockmann.com"],
  // Food and cafes
  [/\bwolt\b/i, "wolt.com"],
  [/\bfoodora\b/i, "foodora.fi"],
  [/espresso house/i, "espressohouse.com"],
  [/\bstarbucks\b/i, "starbucks.com"],
  [/robert'?s coffee/i, "robertscoffee.com"],
  [/\bhesburger\b/i, "hesburger.fi"],
  [/\bmcdonald/i, "mcdonalds.com"],
  [/\bfazer\b/i, "fazer.fi"],
  // Transport and travel
  [/\bhsl\b/i, "hsl.fi"],
  [/\bvr\b|vr-yhtym/i, "vr.fi"],
  [/\bfinnair\b/i, "finnair.com"],
  [/\bnorwegian\b/i, "norwegian.com"],
  [/\bryanair\b/i, "ryanair.com"],
  [/\bbolt\b/i, "bolt.eu"],
  [/\buber\b/i, "uber.com"],
  [/booking\.com/i, "booking.com"],
  [/\bairbnb\b/i, "airbnb.com"],
  [/\bviking line\b/i, "vikingline.com"],
  [/\btallink|silja/i, "tallink.com"],
  // Home, phone and bills
  [/\bavara\b/i, "avara.fi"],
  [/\bhelen\b/i, "helen.fi"],
  [/\bdna\b/i, "dna.fi"],
  [/\belisa\b/i, "elisa.fi"],
  [/\btelia\b/i, "telia.fi"],
  [/\bikea\b/i, "ikea.com"],
  [/\bclas ohlson\b/i, "clasohlson.com"],
  [/\bverkkokauppa/i, "verkkokauppa.com"],
  [/\bgigantti\b/i, "gigantti.fi"],
  [/\bzalando\b/i, "zalando.fi"],
  [/\bh&m\b|\bhm\.com/i, "hm.com"],
  [/\buniqlo\b/i, "uniqlo.com"],
  [/\bamazon\b/i, "amazon.com"],
  [/\baliexpress\b/i, "aliexpress.com"],
  [/\btemu\b/i, "temu.com"],
  // Subscriptions and tech
  [/\bspotify\b/i, "spotify.com"],
  [/\bnetflix\b/i, "netflix.com"],
  [/\bapple\.com|\bitunes\b|\bapple (music|one|tv|icloud)|\bicloud\b/i, "apple.com"],
  [/\bgoogle\b|youtube/i, "google.com"],
  [/\bclaude\b|anthropic/i, "claude.ai"],
  [/\bopenai\b|chatgpt/i, "openai.com"],
  [/\bgithub\b/i, "github.com"],
  [/\bcloudflare\b/i, "cloudflare.com"],
  [/\bnotion\b/i, "notion.so"],
  [/\bmicrosoft\b|\bxbox\b/i, "microsoft.com"],
  [/\bdisney\+?/i, "disneyplus.com"],
  [/\bhbo\b|\bmax\.com/i, "max.com"],
  // Fun
  [/\bfinnkino\b/i, "finnkino.fi"],
  [/\bsteam(games|powered)?\b/i, "steampowered.com"],
  // Money
  [/\brevolut\b/i, "revolut.com"],
  [/\bwise\b/i, "wise.com"],
  [/\bnordnet\b/i, "nordnet.fi"],
  [/\bs-?pankki\b/i, "s-pankki.fi"],
  [/\bdanske\b/i, "danskebank.fi"],
  [/\bnordea\b/i, "nordea.fi"],
  [/\bosuuspankki\b|\bop\s(financial|ryhm)/i, "op.fi"],
  [/\btrustly\b/i, "trustly.com"],
];

const DOMAINS = new Set(BRANDS.map(([, d]) => d));

/** The shop's domain for a row or merchant name, or null when tally doesn't know the shop. */
export function brandDomain(name: string | null | undefined): string | null {
  if (!name) return null;
  for (const [re, domain] of BRANDS) if (re.test(name)) return domain;
  return null;
}

/** Only domains in the list above get a logo (the Worker is not an open image proxy). */
export const isBrandDomain = (domain: string) => DOMAINS.has(domain);
