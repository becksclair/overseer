import { describe, expect, mock, test } from "bun:test";
import { createGithubPreviewLookup } from "./github-preview.ts";

const item = {
  title: "Handle the last message",
  state: "OPEN",
  created_at: "2026-08-01T12:00:00Z",
  user: {
    login: "octocat",
    name: "The Octocat",
    avatar_url: "https://avatars.githubusercontent.com/u/1",
  },
};

const missingGh = () => Promise.reject(Object.assign(new Error(), { code: "ENOENT" }));
const unsignedGh = () => Promise.reject(Object.assign(new Error(), { code: 4 }));
const pull = "https://github.com/Org/Repo/pull/15";

describe("desktop GitHub preview", () => {
  test("reads just item metadata with the signed-in CLI and coalesces links to the same item", async () => {
    let timestamp = 0;
    const gh = mock(async (_args: string[]) =>
      JSON.stringify({
        data: { repository: { item: { ...item, kind: "PullRequest", draft: true } } },
      }),
    );
    const lookup = createGithubPreviewLookup({ gh, now: () => timestamp });
    const previews = await Promise.all([
      lookup(pull),
      lookup(pull.toLowerCase().replace("/pull/", "/issues/") + "?diff=split#discussion"),
    ]);
    expect(previews[0]).toEqual({
      kind: "pull",
      title: item.title,
      state: "draft",
      author: "octocat",
      authorName: "The Octocat",
      avatarUrl: item.user.avatar_url,
      createdAt: item.created_at,
    });
    expect(previews[1]).toEqual(previews[0]);
    expect(gh.mock.calls[0]![0]).toEqual([
      "api",
      "--hostname",
      "github.com",
      "graphql",
      "-f",
      expect.stringContaining("item:issueOrPullRequest"),
      "-f",
      "owner=Org",
      "-f",
      "repo=Repo",
      "-F",
      "number=15",
    ]);
    expect(await lookup(pull)).toEqual(previews[0]);
    expect(gh).toHaveBeenCalledTimes(1);
    timestamp += 300_001;
    await lookup(pull);
    expect(gh).toHaveBeenCalledTimes(2);
  });

  test("rejects unrelated origins, non-item paths and credentials before contacting GitHub", async () => {
    const gh = mock(missingGh);
    const fetchPublic = mock(async () => Response.json(item));
    const lookup = createGithubPreviewLookup({ gh, fetchPublic });
    for (const url of [
      null,
      "bad",
      "file:///tmp/a",
      pull.replace("github.com", "github.com.evil.example"),
      pull.replace("github.com", "a@github.com"),
      pull.replace("github.com", "github.com:444"),
      pull.replace("/pull/", "/releases/"),
      pull.replace("/15", "/15abc"),
      pull.replace("/15", "/0"),
    ]) {
      expect(await lookup(url)).toBeNull();
    }
    expect(gh).not.toHaveBeenCalled();
    expect(fetchPublic).not.toHaveBeenCalled();
  });

  test.each([
    ["pull", "issue", false, false, "open", "open"],
    ["issues", "pull", true, false, "closed", "merged"],
    ["pull", "pull", false, true, "closed", "closed"],
    ["issues", "pull", false, true, "open", "draft"],
  ] as const)(
    "falls back to the anonymous API for /%s URLs and maps %s state",
    async (link, kind, merged, draft, state, expected) => {
      const fetchPublic = mock(async (_url: string, _options: RequestInit) =>
        Response.json({
          ...item,
          state,
          pull_request:
            kind === "pull" ? { merged_at: merged ? item.created_at : null } : undefined,
          draft,
          user: { login: "octocat", avatar_url: "https://example.com/image" },
        }),
      );
      const lookup = createGithubPreviewLookup({ gh: missingGh, fetchPublic });
      expect(await lookup(`https://www.github.com/Org/Repo/${link}/15?x=2#anchor`)).toEqual({
        title: item.title,
        kind,
        state: expected,
        author: "octocat",
        createdAt: item.created_at,
      });
      expect(fetchPublic).toHaveBeenCalledWith(`https://api.github.com/repos/Org/Repo/issues/15`, {
        credentials: "omit",
        redirect: "error",
        signal: expect.any(AbortSignal),
        headers: { Accept: "application/vnd.github+json", "User-Agent": "Overseer" },
      });
    },
  );

  test("uses the anonymous API for an unsigned CLI and retries temporary failures after expiry", async () => {
    let timestamp = 0;
    const fetchPublic = mock(async () => new Response(null, { status: 429 }));
    const lookup = createGithubPreviewLookup({ gh: unsignedGh, fetchPublic, now: () => timestamp });
    expect(await lookup(pull)).toBeNull();
    expect(await lookup(pull)).toBeNull();
    expect(fetchPublic).toHaveBeenCalledTimes(1);
    timestamp += 30_001;
    expect(await lookup(pull)).toBeNull();
    expect(fetchPublic).toHaveBeenCalledTimes(2);
  });
});
