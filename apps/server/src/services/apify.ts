import { ApifyClient } from "apify-client";
import { logger } from "../logger.js";

// Ported from the reference repo (server/services/apify.ts). LinkedIn company
// search, company-employee pull, and people search via HarvestAPI actors.
// Reads APIFY_API_KEY (or the brief's APIFY_TOKEN alias).

const COMPANY_SEARCH_ACTOR = "harvestapi/linkedin-company-search";
const COMPANY_EMPLOYEES_ACTOR = "harvestapi/linkedin-company-employees";
const PROFILE_SEARCH_ACTOR = "harvestapi/linkedin-profile-search";
const PROFILE_POSTS_ACTOR = "harvestapi/linkedin-profile-posts";
const COMPANY_POSTS_ACTOR = "harvestapi/linkedin-company-posts";

// waitSecs is passed to the Apify SDK and controls how long to wait for a run to FINISH after it starts.
// It does NOT bound how long the SDK spends trying to submit/start the run - that can hang indefinitely.
// withTimeout() wraps the entire call with a hard wall-clock limit.
const SEARCH_WAIT_SECS = 8;
const EMPLOYEES_WAIT_SECS = 110;    // raised from 55s - large companies can take 60-90s to scrape
const PROFILE_SEARCH_WAIT_SECS = 100;   // raised from 55s - vendor runs now take 70-90s
const POSTS_WAIT_SECS = 55;
const SEARCH_TIMEOUT_MS = 9_000;    // abort company search after 9 s (frontend aborts at 12 s)
const EMPLOYEES_TIMEOUT_MS = 120_000;
const PROFILE_SEARCH_TIMEOUT_MS = 110_000;
const POSTS_TIMEOUT_MS = 65_000;

function apifyToken(): string | undefined {
  return process.env.APIFY_API_KEY ?? process.env.APIFY_TOKEN;
}

function getClient(): ApifyClient {
  const token = apifyToken();
  if (!token) throw new Error("APIFY_API_KEY is not configured");
  // Create a fresh client per call - reusing a singleton risks stale HTTP keep-alive
  // connections that hang silently until OS TCP timeout (~75s), far exceeding our 9s limit.
  return new ApifyClient({ token });
}

// Safe subset of an Apify/network error for logs: no request headers or token.
export function describeApifyError(err: unknown) {
  const e = err as { message?: string; statusCode?: number; type?: string; name?: string };
  return { name: e?.name, message: e?.message ?? String(err), statusCode: e?.statusCode, type: e?.type };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), ms);
    }),
  ]).finally(() => clearTimeout(timer!));
}

async function runActor(actorId: string, input: Record<string, unknown>, waitSecs: number, timeoutMs: number): Promise<any[]> {
  const client = getClient();
  // Start (not call) so we get the run's id immediately, before waiting for
  // it to finish - needed so we can actually abort it if our own timeout
  // fires below. (.call() bundles start+wait with no way to recover the id
  // if the wrapping Promise.race times out first - that left every timed-out
  // run orphaned on Apify's side, still burning time with nothing left
  // awaiting it, which is exactly what happened during the 2026-07-28 incident:
  // three overlapping never-cancelled runs for the same company stacked up
  // and the container ran out of headroom.)
  const started = await withTimeout(client.actor(actorId).start(input), timeoutMs);
  const runClient = client.run(started.id);

  let run: Awaited<ReturnType<typeof runClient.waitForFinish>>;
  try {
    run = await withTimeout(runClient.waitForFinish({ waitSecs }), timeoutMs);
  } catch (err) {
    runClient
      .abort()
      .catch((abortErr) => logger.warn({ abortErr, runId: started.id, actorId }, "failed to abort timed-out Apify run"));
    throw err;
  }

  if (!run || run.status !== "SUCCEEDED") {
    if (!run || run.status === "TIMED-OUT" || run.status === "ABORTED") throw new Error("The lookup took too long.");
    const detail = (run as { statusMessage?: string }).statusMessage;
    throw new Error(`Lookup did not complete (status: ${run.status}${detail ? `: ${detail}` : ""}).`);
  }
  const { items } = await withTimeout(
    client.dataset(run.defaultDatasetId).listItems(),
    timeoutMs
  );
  // Diagnostic for "search returns nothing" reports: shows whether the vendor
  // run itself came back empty (account/limit problem) vs. rows being dropped
  // later by our own parsing. Safe subset only: no input, no token.
  logger.info({ actorId, runId: started.id, status: run.status, itemCount: items.length }, "actor run finished");
  return items as any[];
}

function firstString(...vals: unknown[]): string | undefined {
  for (const v of vals) if (typeof v === "string" && v.trim()) return v.trim();
  return undefined;
}

// Prefer a public vanity-slug profile URL (linkedin.com/in/john-doe) over the
// internal member-URN URL (linkedin.com/in/ACwAAA...) that LinkedIn's own
// search results return when the actor doesn't visit the profile page (e.g.
// profileScraperMode "Short"). The URN form is opaque and stable per-member,
// but it never matches the public vanity URLs stored in a user's uploaded
// 1st-degree connections (from a LinkedIn "Export connections" CSV), which
// silently breaks warm-path matching for anyone found via profile search.
// publicIdentifier/vanityName/username are the slug alone (no host/path) -
// build the full URL from whichever is present before falling back to
// whatever URL field the actor did return.
function buildProfileUrl(p: Record<string, unknown>): string | undefined {
  const slug = firstString(p.publicIdentifier, p.vanityName, p.username);
  if (slug) return `https://www.linkedin.com/in/${slug}`;
  return firstString(p.linkedinUrl, p.profileUrl, p.url, p.publicProfileUrl);
}

export interface ApifyCompany {
  name: string;
  description?: string;
  location?: string;
  employeeCount?: number;
  linkedinUrl: string;
}

export async function searchCompanies(name: string, limit = 6): Promise<ApifyCompany[]> {
  const items = await runActor(
    COMPANY_SEARCH_ACTOR,
    { searchQuery: name, maxItems: limit },
    SEARCH_WAIT_SECS,
    SEARCH_TIMEOUT_MS
  );
  return items
    .map((o) => {
      const loc = o.location || o.headquarters || [o.city, o.state, o.country].filter(Boolean).join(", ");
      const count = o.employeeCount ?? o.employeesCount ?? o.staffCount ?? o.numberOfEmployees;
      return {
        name: firstString(o.name, o.companyName, o.title) || "",
        description: firstString(o.description, o.tagline, o.about, o.industry),
        location: firstString(loc),
        employeeCount: typeof count === "number" ? count : (typeof count === "string" && /^\d+$/.test(count) ? Number(count) : undefined),
        linkedinUrl: firstString(o.linkedinUrl, o.url, o.companyUrl, o.link, o.profileUrl) || "",
      };
    })
    .filter((c) => c.name && c.linkedinUrl)
    .slice(0, limit);
}

export interface ApifyEmployee {
  name: string;
  title: string;
  location?: string;
  linkedinUrl: string;
}

// Guards against the same company being scraped by two overlapping Apify
// runs at once (e.g. a user re-clicking "Import team" while the first
// request is still in flight) - the second caller awaits the first's
// in-flight pull instead of starting a brand-new actor run. Whichever call
// started the pull "wins" the limit/maxItems used for it; a slightly
// different limit on the second caller is an acceptable trade-off against
// hammering LinkedIn's rate limit and the container with duplicate runs.
const inFlightCompanyPulls = new Map<string, Promise<ApifyEmployee[]>>();

export async function getCompanyEmployees(companyLinkedinUrl: string, limit: number): Promise<ApifyEmployee[]> {
  const key = companyLinkedinUrl.trim().toLowerCase();
  const existing = inFlightCompanyPulls.get(key);
  if (existing) return existing;

  const pull = getCompanyEmployeesUncached(companyLinkedinUrl, limit).finally(() => {
    inFlightCompanyPulls.delete(key);
  });
  inFlightCompanyPulls.set(key, pull);
  return pull;
}

async function getCompanyEmployeesUncached(companyLinkedinUrl: string, limit: number): Promise<ApifyEmployee[]> {
  let items: any[];
  try {
    items = await runActor(
      COMPANY_EMPLOYEES_ACTOR,
      { companies: [companyLinkedinUrl], maxItems: limit },
      EMPLOYEES_WAIT_SECS,
      EMPLOYEES_TIMEOUT_MS
    );
  } catch (err) {
    logger.warn(err, "Apify employee pull failed");
    throw err;
  }
  const seen = new Set<string>();
  const out: ApifyEmployee[] = [];
  for (const p of items) {
    const linkedinUrl = buildProfileUrl(p);
    if (!linkedinUrl || !linkedinUrl.includes("linkedin.com/in/")) continue;
    const key = linkedinUrl.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const loc = p.location || [p.city, p.state, p.country].filter(Boolean).join(", ");
    out.push({
      name: firstString(p.name, p.fullName, `${p.firstName || ""} ${p.lastName || ""}`) || "",
      title: firstString(p.title, p.position, p.headline, p.jobTitle) || "",
      location: firstString(loc),
      linkedinUrl,
    });
    if (out.length >= limit) break;
  }
  return out.filter((e) => e.name);
}

// Input and output shapes for PROFILE_POSTS_ACTOR/COMPANY_POSTS_ACTOR are both
// confirmed against real actor input/output samples (see postsActorInput()
// below and mapPosts()) - not guessed.
export const DEFAULT_POSTS_COUNT = 3;
export const MAX_POSTS_COUNT = 10;

export interface ApifyPost {
  text: string;
  postedAt?: string;
  likeCount?: number;
  commentCount?: number;
  url?: string;
}

function mapPosts(items: any[], limit: number): ApifyPost[] {
  const out: ApifyPost[] = [];
  for (const p of items) {
    const text = firstString(p.content, p.text, p.postText, p.commentary, p.description);
    if (!text) continue;
    const likeCount = p.engagement?.likes ?? p.likeCount ?? p.reactionsCount ?? p.numLikes ?? p.totalReactionCount;
    const commentCount = p.engagement?.comments ?? p.commentCount ?? p.commentsCount ?? p.numComments;
    out.push({
      text,
      postedAt: firstString(p.postedAt?.date, p.postedAt?.postedAgoText, p.date, p.publishedAt, p.time),
      likeCount: typeof likeCount === "number" ? likeCount : undefined,
      commentCount: typeof commentCount === "number" ? commentCount : undefined,
      url: firstString(p.linkedinUrl, p.postUrl, p.url, p.link, p.shareUrl, p.socialContent?.shareUrl),
    });
    if (out.length >= limit) break;
  }
  return out;
}

// Confirmed input schema (from real actor input samples): both actors take
// {targetUrls, maxPosts, includeQuotePosts, includeReposts, scrapeReactions,
// scrapeComments} - targetUrls accepts a profile or company URL directly.
// We don't need per-reaction/per-comment detail, just the post itself, so
// scrapeReactions/scrapeComments stay false to keep the run cheap and fast.
function postsActorInput(url: string, limit: number): Record<string, unknown> {
  return {
    targetUrls: [url],
    maxPosts: limit,
    includeQuotePosts: true,
    includeReposts: true,
    scrapeReactions: false,
    scrapeComments: false,
  };
}

/** A person's most recent public LinkedIn posts (for outreach personalization). */
export async function getProfilePosts(profileLinkedinUrl: string, limit = 5): Promise<ApifyPost[]> {
  const items = await runActor(
    PROFILE_POSTS_ACTOR,
    postsActorInput(profileLinkedinUrl, limit),
    POSTS_WAIT_SECS,
    POSTS_TIMEOUT_MS
  );
  return mapPosts(items, limit);
}

/** A company's most recent public LinkedIn posts (for account-timing signal). */
export async function getCompanyPosts(companyLinkedinUrl: string, limit = 5): Promise<ApifyPost[]> {
  const items = await runActor(
    COMPANY_POSTS_ACTOR,
    postsActorInput(companyLinkedinUrl, limit),
    POSTS_WAIT_SECS,
    POSTS_TIMEOUT_MS
  );
  return mapPosts(items, limit);
}

export interface ApifyProfile {
  name: string;
  title: string;
  company?: string;
  location?: string;
  linkedinUrl: string;
}

export interface ProfileSearchFilters {
  searchQuery?: string;
  currentJobTitles?: string[];
  locations?: string[];
  currentCompanies?: string[]; // LinkedIn company page URLs
  pastCompanies?: string[];
  pastJobTitles?: string[];
  schools?: string[];
  companyHeadcount?: string[]; // human-readable LinkedIn buckets, e.g. "51-200", "10001+" - mapped to the actor's letter codes in runProfileSearch()
  companyHeadquarterLocations?: string[];
  seniorityLevelIds?: string[]; // LinkedIn seniority level IDs, e.g. "120" for "Senior"
  functionIds?: string[]; // LinkedIn job function IDs, e.g. "8" for "Engineering"
  industryIds?: string[]; // LinkedIn industry IDs (v2 taxonomy)
}

// These filters were added more recently and their exact field names/value formats
// haven't been confirmed against the actor's input schema. If the actor rejects the
// input because of one of these, retry once with all of them stripped rather than
// failing the whole search.
const ADVANCED_FILTER_KEYS: (keyof ProfileSearchFilters)[] = [
  "companyHeadcount", "companyHeadquarterLocations", "seniorityLevelIds", "functionIds", "industryIds",
];

// The actor's input schema rejects human-readable headcount ranges and instead expects
// LinkedIn's standard company-size bucket letter codes. Confirmed from a live Apify
// validation error: "Field input.companyHeadcount.0 must be equal to one of the allowed
// values: A".."I" - these map 1:1 to LinkedIn's own 9 standard headcount facets.
const COMPANY_HEADCOUNT_CODES: Record<string, string> = {
  "self-employed": "A",
  "1-10": "B",
  "11-50": "C",
  "51-200": "D",
  "201-500": "E",
  "501-1000": "F",
  "501-1,000": "F",
  "1001-5000": "G",
  "1,001-5,000": "G",
  "5001-10000": "H",
  "5,001-10,000": "H",
  "10001+": "I",
  "10,001+": "I",
};

function mapCompanyHeadcount(values: string[]): string[] {
  const mapped = values
    .map((v) => COMPANY_HEADCOUNT_CODES[v.trim().toLowerCase()])
    .filter((v): v is string => !!v);
  return mapped;
}

function isLikelyInputValidationError(err: unknown): boolean {
  const e = err as { statusCode?: number; type?: string; message?: string };
  if (e?.statusCode === 400 || e?.type === "invalid-input") return true;
  return /input schema|is not allowed|should (be|match)|invalid input|not a valid/i.test(e?.message || "");
}

// Direct LinkedIn people-search: returns real, currently-employed profiles matching
// LinkedIn's own job-title/location/company filters (no AI guessing involved).
// profileScraperMode "Full" scrapes each profile ($0.10/search page of up to 25
// results plus $0.004/profile) and returns publicIdentifier, so results carry the
// public vanity URL. "Short" is cheaper but returns only the internal member-URN
// URL (linkedin.com/in/ACwAAA...), which never matches a user's uploaded
// 1st-degree connections, silently breaking warm-path matching.
export async function searchProfiles(filters: ProfileSearchFilters, limit = 25): Promise<ApifyProfile[]> {
  try {
    return await runProfileSearch(filters, limit);
  } catch (err) {
    const advancedKeys = ADVANCED_FILTER_KEYS.filter((k) => filters[k] !== undefined);
    if (advancedKeys.length && isLikelyInputValidationError(err)) {
      logger.warn(
        { err: err instanceof Error ? err.message : err, droppedKeys: advancedKeys },
        "Apify profile search rejected advanced filters; retrying without them"
      );
      const reduced = { ...filters };
      for (const k of advancedKeys) delete reduced[k];
      return await runProfileSearch(reduced, limit);
    }
    throw err;
  }
}

// --- Result snapshots for the usage-log audit trail -------------------------
// Apify responses aren't persisted anywhere else (unlike Cassidy enrichments,
// which live in enrichment_cache) - these build the small JSON summary passed
// as chargeCredit()'s resultSnapshot so an admin can see what a search/posts
// call actually returned, without storing the full raw response.

const SNAPSHOT_ITEM_LIMIT = 5;
const SNAPSHOT_POST_LIMIT = 3;
const SNAPSHOT_POST_PREVIEW_CHARS = 200;

export function summarizeProfilesSnapshot(profiles: ApifyProfile[]) {
  const items = profiles.slice(0, SNAPSHOT_ITEM_LIMIT).map((p) => ({
    name: p.name,
    title: p.title || undefined,
    company: p.company,
    linkedinUrl: p.linkedinUrl,
  }));
  const summary = profiles.length
    ? `${profiles.length} match${profiles.length === 1 ? "" : "es"}: ${items.map((p) => p.name).join(", ")}${
        profiles.length > items.length ? ", …" : ""
      }`
    : "No matches";
  return { summary, count: profiles.length, items };
}

export function summarizeCompaniesSnapshot(companies: ApifyCompany[]) {
  const items = companies.slice(0, SNAPSHOT_ITEM_LIMIT).map((c) => ({
    name: c.name,
    location: c.location,
    linkedinUrl: c.linkedinUrl,
  }));
  const summary = companies.length
    ? `${companies.length} match${companies.length === 1 ? "" : "es"}: ${items.map((c) => c.name).join(", ")}${
        companies.length > items.length ? ", …" : ""
      }`
    : "No matches";
  return { summary, count: companies.length, items };
}

export function summarizePostsSnapshot(posts: ApifyPost[]) {
  const items = posts.slice(0, SNAPSHOT_POST_LIMIT).map((p) => ({
    postedAt: p.postedAt,
    url: p.url,
    preview: p.text.slice(0, SNAPSHOT_POST_PREVIEW_CHARS),
  }));
  const summary = posts.length
    ? `${posts.length} post${posts.length === 1 ? "" : "s"}: "${items[0].preview.slice(0, 80)}${
        items[0].preview.length > 80 ? "…" : ""
      }"${posts.length > 1 ? `, +${posts.length - 1} more` : ""}`
    : "No posts";
  return { summary, count: posts.length, items };
}

async function runProfileSearch(filters: ProfileSearchFilters, limit: number): Promise<ApifyProfile[]> {
  const actorInput: ProfileSearchFilters = { ...filters };
  if (actorInput.companyHeadcount?.length) {
    const mapped = mapCompanyHeadcount(actorInput.companyHeadcount);
    if (mapped.length) actorInput.companyHeadcount = mapped;
    else delete actorInput.companyHeadcount; // none of the values matched a known bucket - omit rather than send invalid codes
  }
  const items = await runActor(
    PROFILE_SEARCH_ACTOR,
    { ...actorInput, profileScraperMode: "Full", maxItems: limit, takePages: 1 },
    PROFILE_SEARCH_WAIT_SECS,
    PROFILE_SEARCH_TIMEOUT_MS
  );
  const seen = new Set<string>();
  const out: ApifyProfile[] = [];
  for (const p of items) {
    const linkedinUrl = buildProfileUrl(p);
    if (!linkedinUrl || !linkedinUrl.includes("linkedin.com/in/")) continue;
    const key = linkedinUrl.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const loc = p.location?.linkedinText || p.location || [p.city, p.state, p.country].filter(Boolean).join(", ");
    const currentPosition = p.currentPositions ?? p.currentPosition;
    const firstPosition = Array.isArray(currentPosition) ? currentPosition[0] : currentPosition;
    out.push({
      name: firstString(p.name, p.fullName, `${p.firstName || ""} ${p.lastName || ""}`) || "",
      title: firstString(
        p.title, p.position, p.headline, p.jobTitle,
        firstPosition?.title, firstPosition?.position,
        typeof currentPosition === "string" ? currentPosition : undefined
      ) || "",
      company: firstString(
        p.currentCompany?.name, p.company, p.companyName,
        firstPosition?.companyName, firstPosition?.company, firstPosition?.companyTitle
      ),
      location: firstString(loc),
      linkedinUrl,
    });
    if (out.length >= limit) break;
  }
  const result = out.filter((e) => e.name);
  if (items.length > 0 && result.length === 0) {
    logger.warn(
      { rawCount: items.length, sampleKeys: Object.keys(items[0] ?? {}).slice(0, 25) },
      "profile search rows were all dropped while parsing"
    );
  }
  return result;
}
