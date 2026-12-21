import { beforeEach, describe, expect, it, vi } from "vitest";

const searchProfiles = vi.fn();
vi.mock("./apify.js", () => ({ searchProfiles: (...a: unknown[]) => searchProfiles(...a) }));

const { searchProfilesDeferred } = await import("./pendingSearch.js");

const profile = { name: "A", title: "t", company: "c", linkedinUrl: "https://www.linkedin.com/in/a" };

describe("searchProfilesDeferred", () => {
  beforeEach(() => searchProfiles.mockReset());

  it("returns results when the search finishes within the wait", async () => {
    searchProfiles.mockResolvedValue([profile]);
    const r = await searchProfilesDeferred("co1", { searchQuery: "fast" }, 5, 200);
    expect(r).toEqual({ status: "done", profiles: [profile] });
  });

  it("returns pending, then the same run's result on an identical retry (one vendor run)", async () => {
    searchProfiles.mockImplementation(() => new Promise((res) => setTimeout(() => res([profile]), 120)));
    const first = await searchProfilesDeferred("co1", { searchQuery: "slow" }, 5, 20);
    expect(first).toEqual({ status: "pending" });
    const second = await searchProfilesDeferred("co1", { searchQuery: "slow" }, 5, 500);
    expect(second).toEqual({ status: "done", profiles: [profile] });
    expect(searchProfiles).toHaveBeenCalledTimes(1);
    // delivered once: a further identical call starts a new search
    searchProfiles.mockResolvedValue([]);
    await searchProfilesDeferred("co1", { searchQuery: "slow" }, 5, 200);
    expect(searchProfiles).toHaveBeenCalledTimes(2);
  });

  it("does not share results across companies", async () => {
    searchProfiles.mockResolvedValue([profile]);
    await searchProfilesDeferred("coA", { searchQuery: "x" }, 5, 200);
    await searchProfilesDeferred("coB", { searchQuery: "x" }, 5, 200);
    expect(searchProfiles).toHaveBeenCalledTimes(2);
  });

  it("throws on failure and clears the entry so a retry starts fresh", async () => {
    searchProfiles.mockRejectedValueOnce(new Error("boom"));
    await expect(searchProfilesDeferred("co1", { searchQuery: "bad" }, 5, 200)).rejects.toThrow("boom");
    searchProfiles.mockResolvedValue([profile]);
    const r = await searchProfilesDeferred("co1", { searchQuery: "bad" }, 5, 200);
    expect(r.status).toBe("done");
  });
});
