import { createHash } from "node:crypto";
import { searchProfiles, type ApifyProfile, type ProfileSearchFilters } from "./apify.js";

// Start-then-fetch wrapper for people search. The MCP client gives up on a tool
// call after ~60s, but the vendor run can take 70-90s. Instead of racing the
// client's timeout (and reporting failure for a run that was about to succeed),
// we keep the search running in the background, wait up to WAIT_MS for it, and
// if it is not done return "pending". An identical retry from the same company
// picks up the same in-flight (or already finished) search instead of starting
// a new one, so no second vendor run is paid for. Results are handed out once,
// then dropped, so the caller charges the credit exactly once on delivery.
// In-memory only: a restart loses pending searches and the retry starts fresh.

const WAIT_MS = 45_000;
const RESULT_TTL_MS = 10 * 60_000;

type Entry =
  | { state: "running"; promise: Promise<void>; startedAt: number }
  | { state: "done"; profiles: ApifyProfile[]; at: number }
  | { state: "failed"; err: unknown; at: number };

const entries = new Map<string, Entry>();

function keyFor(companyId: string, filters: ProfileSearchFilters, limit: number): string {
  return createHash("sha256").update(JSON.stringify([companyId, filters, limit])).digest("hex");
}

function sweep(): void {
  const cutoff = Date.now() - RESULT_TTL_MS;
  for (const [k, e] of entries) {
    const t = e.state === "running" ? e.startedAt : e.at;
    if (t < cutoff) entries.delete(k);
  }
}

export type DeferredSearch = { status: "done"; profiles: ApifyProfile[] } | { status: "pending" };

// Throws (and clears the entry) if the underlying search failed.
export async function searchProfilesDeferred(
  companyId: string,
  filters: ProfileSearchFilters,
  limit: number,
  waitMs = WAIT_MS,
): Promise<DeferredSearch> {
  sweep();
  const key = keyFor(companyId, filters, limit);
  let entry = entries.get(key);

  if (!entry) {
    const startedAt = Date.now();
    const promise = searchProfiles(filters, limit).then(
      (profiles) => {
        entries.set(key, { state: "done", profiles, at: Date.now() });
      },
      (err) => {
        entries.set(key, { state: "failed", err, at: Date.now() });
      },
    );
    entry = { state: "running", promise, startedAt };
    entries.set(key, entry);
  }

  if (entry.state === "running") {
    let timer: ReturnType<typeof setTimeout>;
    await Promise.race([
      entry.promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]).finally(() => clearTimeout(timer!));
    entry = entries.get(key)!;
  }

  if (!entry || entry.state === "running") return { status: "pending" };
  entries.delete(key);
  if (entry.state === "failed") throw entry.err;
  return { status: "done", profiles: entry.profiles };
}

export const SEARCH_PENDING_MESSAGE =
  "The search is still running and needs a little more time. Tell the user it's taking longer than usual, " +
  "then call this tool again with exactly the same arguments in about 20 seconds to get the results. " +
  "Do not change the arguments.";
