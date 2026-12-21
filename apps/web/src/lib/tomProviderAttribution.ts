/**
 * tomProviderAttribution.ts — Phase 15.3. Client-safe, pure helpers for provider credits in Ask Tom answers.
 *
 * ONE registry of the data providers whose credit Tom may show (names/URLs come from `themeParksProviders.ts`).
 * Provider credits are rendered as a deduplicated list of clickable provider NAMES under the answer; raw provider
 * URLs never appear in the answer text and never become link-preview cards. Everything else (articles, Disney pages,
 * any non-provider URL) keeps the normal linkified text + preview behavior. Whitespace is never touched: Tom's
 * headings, bullets, indentation and paragraph spacing pass through unchanged (only the matched URL/name text moves).
 */

import {
  QUEUE_TIMES_ATTRIBUTION_NAME,
  QUEUE_TIMES_ATTRIBUTION_URL,
  THEMEPARKS_ATTRIBUTION_NAME,
  THEMEPARKS_ATTRIBUTION_URL,
} from "./themeParksProviders";

export interface TomProviderAttribution {
  /** Registry id (stable, used for dedupe). */
  provider: "themeparks" | "queue-times";
  name: string;
  url: string;
}

interface ProviderEntry extends TomProviderAttribution {
  /** Exact hosts (and their subdomains) that identify the provider's own site. */
  hosts: string[];
  /** Spoken names Tom may write next to the URL (matched case-insensitively, whole word). */
  aliases: string[];
}

const REGISTRY: ProviderEntry[] = [
  { provider: "themeparks", name: THEMEPARKS_ATTRIBUTION_NAME, url: THEMEPARKS_ATTRIBUTION_URL, hosts: ["themeparks.wiki"], aliases: ["ThemeParks.wiki", "ThemeParks wiki", "ThemeParks"] },
  { provider: "queue-times", name: QUEUE_TIMES_ATTRIBUTION_NAME, url: QUEUE_TIMES_ATTRIBUTION_URL, hosts: ["queue-times.com"], aliases: ["Queue-Times.com", "Queue-Times", "Queue Times"] },
];

const strip = (e: ProviderEntry): TomProviderAttribution => ({ provider: e.provider, name: e.name, url: e.url });

/** The canonical credit for a provider id (never trusts a server-supplied name/URL). */
export function getProviderAttribution(provider: string): TomProviderAttribution | undefined {
  const e = REGISTRY.find((r) => r.provider === provider);
  return e ? strip(e) : undefined;
}

function hostOf(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** The provider whose own site this URL is (exact host or a subdomain), else undefined. API hosts (api.themeparks.wiki) count. */
export function providerForUrl(url: string): TomProviderAttribution | undefined {
  const host = hostOf(url);
  if (!host) return undefined;
  const e = REGISTRY.find((r) => r.hosts.some((h) => host === h || host.endsWith(`.${h}`)));
  return e ? strip(e) : undefined;
}

/** True for a provider's own site: such URLs are credit links, never preview-card candidates. */
export const isProviderUrl = (url: string): boolean => providerForUrl(url) !== undefined;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ALIAS_ALT = REGISTRY.flatMap((r) => r.aliases).sort((a, b) => b.length - a.length).map(escapeRe).join("|");
// "[Label](url)", "Name (url)" / "Name [url]" / "Name: url" for provider URLs only (the URL tail excludes the closing bracket).
const MD_LINK = /\[([^\]\n]{1,80})\]\((https?:\/\/[^)\s]+)\)/g;
const NAME_URL = new RegExp(`\\b(${ALIAS_ALT})(\\s*[(\\[]\\s*)(https?:\\/\\/[^)\\]\\s]+)(\\s*[)\\]])`, "gi");

/**
 * Collapses provider citations in Tom's text to the provider NAME only: "[ThemeParks.wiki](https://themeparks.wiki)" and
 * "ThemeParks.wiki (https://themeparks.wiki)" → "ThemeParks.wiki". A bare provider URL elsewhere is left in place (the
 * renderer shows it as the provider name link). Non-provider URLs and all whitespace are untouched.
 */
export function collapseProviderCitations(text: string): string {
  return text
    .replace(MD_LINK, (m, label: string, url: string) => (providerForUrl(url) ? label : m))
    .replace(NAME_URL, (m, name: string, _o: string, url: string) => (providerForUrl(url) ? name : m));
}

/** Display label for a URL that is a provider's own site (its credit name), else null. */
export function providerLabelForUrl(url: string): string | null {
  return providerForUrl(url)?.name ?? null;
}

/**
 * Validates attributions from `/api/tom/ask` (or persisted chat): known providers only, canonical name/URL from the
 * registry (a server/storage value cannot inject an arbitrary link), deduplicated, registry order, bounded.
 * Accepts the legacy single `meta.attribution` object via `legacy`.
 */
export function normalizeAttributions(raw: unknown, legacy?: unknown): TomProviderAttribution[] {
  const wanted = new Set<string>();
  const take = (v: unknown) => {
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (typeof o.provider === "string") wanted.add(o.provider);
  };
  if (Array.isArray(raw)) raw.slice(0, 8).forEach(take);
  take(legacy);
  return REGISTRY.filter((r) => wanted.has(r.provider)).map(strip);
}

/** DEV checks (run manually; returns failing labels). */
export function runDevTomProviderAttributionCases(): string[] {
  const failures: string[] = [];
  const check = (label: string, ok: boolean) => { if (!ok) failures.push(label); };

  check("providerForUrl: themeparks.wiki, www and api subdomain → ThemeParks.wiki", ["https://themeparks.wiki", "https://www.themeparks.wiki/x", "https://api.themeparks.wiki/v1/entity"].every((u) => providerForUrl(u)?.provider === "themeparks"));
  check("providerForUrl: queue-times.com and path → Queue-Times", providerForUrl("https://queue-times.com/parks/5")?.provider === "queue-times");
  check("providerForUrl: look-alike hosts and articles are NOT providers", ["https://notthemeparks.wiki", "https://themeparks.wiki.evil.com", "https://disneyparksblog.com/wdw/x", "https://example.com/queue-times.com", "javascript:alert(1)", "not a url"].every((u) => !isProviderUrl(u)));
  check("collapse: 'Name (url)' and markdown link → name only", collapseProviderCitations("Hours via ThemeParks.wiki (https://themeparks.wiki) today") === "Hours via ThemeParks.wiki today" &&
    collapseProviderCitations("Hours via [ThemeParks.wiki](https://themeparks.wiki).") === "Hours via ThemeParks.wiki.");
  check("collapse: Queue-Times variants", collapseProviderCitations("Waits: Queue-Times.com (https://queue-times.com)") === "Waits: Queue-Times.com" && collapseProviderCitations("[Queue-Times](https://queue-times.com/parks)") === "Queue-Times");
  const body = "## Heading\n\n- bullet one\n    - indented sub bullet\n\n\nLast paragraph.";
  check("collapse: headings, bullets, indentation and blank lines are untouched", collapseProviderCitations(body) === body && collapseProviderCitations(`${body}\nSee ThemeParks.wiki (https://themeparks.wiki)\n`) === `${body}\nSee ThemeParks.wiki\n`);
  check("collapse: non-provider links keep their URL (article/Disney previews unchanged)", (() => { const t = "Read https://disneyparksblog.com/a (via [Disney Parks Blog](https://disneyparksblog.com/a))"; return collapseProviderCitations(t) === t; })());
  check("collapse: a name next to a NON-provider URL is not stripped", (() => { const t = "ThemeParks (https://example.com/page)"; return collapseProviderCitations(t) === t; })());
  const a = normalizeAttributions([{ provider: "queue-times", name: "Evil", url: "https://evil.example" }, { provider: "themeparks" }, { provider: "themeparks" }, { provider: "other", url: "https://x" }, null, "x"]);
  check("normalize: known providers only, canonical name/URL, deduplicated, registry order", a.length === 2 && a[0].name === "ThemeParks.wiki" && a[0].url === "https://themeparks.wiki" && a[1].name === "Queue-Times" && a[1].url === "https://queue-times.com");
  check("normalize: legacy single attribution accepted; malformed ignored", normalizeAttributions(undefined, { provider: "themeparks", name: "ThemeParks.wiki", url: "https://themeparks.wiki" }).length === 1 && normalizeAttributions("x", 5).length === 0 && normalizeAttributions(undefined, undefined).length === 0);
  return failures;
}
