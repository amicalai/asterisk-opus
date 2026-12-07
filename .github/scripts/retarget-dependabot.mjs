import { fileURLToPath } from "node:url";

const DEPENDABOT_LOGIN = "dependabot[bot]";
const LOOP_WINDOW_MS = 24 * 60 * 60 * 1000;
const LOOP_THRESHOLD = 3;
const MAX_SEARCH_PAGES = 3;
const MAX_OPEN_PULL_PAGES = 20;
export const LOOP_GUARD_LABEL = "dependabot-loop-guard";

function isManualHumanReopen(eventAction, eventSender) {
  return Boolean(eventAction === "reopened" && eventSender && eventSender !== DEPENDABOT_LOGIN);
}

/**
 * Strips conventional-commit prefixes (e.g. `chore(deps-dev): `, `build(deps): `)
 * and normalizes casing/whitespace so equivalent Dependabot titles match.
 */
export function normalizeDependabotTitle(title) {
  if (!title) return "";
  return title
    .trim()
    .replace(/^[a-z]+(\([^)]+\))?!?:\s*/i, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * Returns true when a Dependabot title identifies a single package/version bump
 * (`from <old> to <new>`) rather than a generic grouped or versionless title
 * (e.g. `Bump the npm_and_yarn group with 2 updates` or `Bump foo and bar`).
 * Grouped/versionless PRs must match by branch ref rather than title + scope so
 * distinct updates sharing a generic title are never silently closed.
 */
export function isVersionSpecificDependabotTitle(title) {
  const norm = normalizeDependabotTitle(title);
  if (!norm) return false;
  if (/\bthe\s+.+\s+group\b/.test(norm)) return false;
  return /\bfrom\s+\S+\s+to\s+\S+/.test(norm);
}

/**
 * Extracts `<ecosystem>` plus any non-branch directory segments from a
 * Dependabot head ref (`dependabot/<ecosystem>/[dir...]/[branch?]/<pkg-ver>`).
 * Returns `null` for non-Dependabot or unrecognized branch formats.
 */
export function extractDependabotScope(headRef, ignoredSegments = []) {
  if (!headRef || !headRef.startsWith("dependabot/")) return null;
  const parts = headRef.split("/").filter(Boolean);
  if (parts.length < 3) return null;

  const ecosystem = parts[1];
  const ignored = new Set(
    ignoredSegments.filter(Boolean).flatMap((seg) => seg.split("/").filter(Boolean))
  );
  const middle = parts.slice(2, -1).filter((seg) => !ignored.has(seg));
  return [ecosystem, ...middle].join("/").toLowerCase();
}

/**
 * Normalizes a Dependabot head ref by removing only target/base branch segments
 * while keeping the leaf (`<pkg-ver>` or `<group>-<hash>`).
 */
export function normalizeDependabotHeadRef(headRef, ignoredSegments = []) {
  if (!headRef) return null;
  if (!headRef.startsWith("dependabot/")) return headRef;
  const parts = headRef.split("/").filter(Boolean);
  if (parts.length < 3) return headRef;

  const ecosystem = parts[1];
  const leaf = parts[parts.length - 1];
  const ignored = new Set(
    ignoredSegments.filter(Boolean).flatMap((seg) => seg.split("/").filter(Boolean))
  );
  const middle = parts.slice(2, -1).filter((seg) => !ignored.has(seg));
  return ["dependabot", ecosystem, ...middle, leaf].join("/");
}

function dependabotHeadRefsMatch(headRefA, headRefB, ignoredSegments = []) {
  if (!headRefA || !headRefB) return false;
  if (headRefA === headRefB) return true;
  return (
    normalizeDependabotHeadRef(headRefA, ignoredSegments) ===
    normalizeDependabotHeadRef(headRefB, ignoredSegments)
  );
}

function dependabotScopesMatch(headRefA, headRefB, ignoredSegments = []) {
  if (!headRefA || !headRefB) return true;
  if (headRefA === headRefB) return true;
  const scopeA = extractDependabotScope(headRefA, ignoredSegments);
  const scopeB = extractDependabotScope(headRefB, ignoredSegments);
  if (!scopeA || !scopeB) return true;
  return scopeA === scopeB;
}

/**
 * Finds the most recent `merged_at` ISO timestamp among candidate release PRs.
 * Avoids relying on `/search/issues` `sort=updated`, where a late comment or
 * label on an older release PR can push it ahead of the newest release.
 */
export async function findLatestReleaseMergedAt(releasePrs = [], getPullDetails) {
  let latestIso = null;
  let latestMs = Number.NEGATIVE_INFINITY;

  for (const candidate of releasePrs) {
    let mergedAt = candidate.merged_at || candidate.pull_request?.merged_at || null;
    if (!mergedAt && typeof getPullDetails === "function") {
      const details = await getPullDetails(candidate.number);
      mergedAt = details?.merged_at || null;
    }
    if (!mergedAt) continue;

    const mergedMs = Date.parse(mergedAt);
    if (Number.isFinite(mergedMs) && mergedMs > latestMs) {
      latestMs = mergedMs;
      latestIso = mergedAt;
    }
  }

  return latestIso;
}

/**
 * Decides what to do with a Dependabot PR targeting `baseRef` (e.g. `main`):
 * - `noop`: not Dependabot or already targeting `targetBranch`
 * - `retarget` (early): manually reopened by a human — bypasses duplicate/loop-guard
 *   auto-close checks so maintainers can override closures without stranding the PR on `baseRef`
 * - `close_duplicate_open`: matching Dependabot PR is already open on `targetBranch`
 * - `close_already_merged`: matching Dependabot PR was merged into `targetBranch`
 *   after the latest `targetBranch -> baseRef` release and is confirmed not yet in `baseRef`
 * - `close_loop_guard`: >= LOOP_THRESHOLD matching Dependabot PRs were created in the
 *   last 24 hours (circuit breaker against unforeseen Dependabot loops)
 * - `retarget`: safe to change base branch to `targetBranch`
 */
export async function decideAction({
  pr,
  targetBranch = "staging",
  openTargetPrs = [],
  mergedTargetPrs = [],
  recentDependabotPrs = [],
  latestReleaseToBaseAt = null,
  getPullDetails,
  isCommitInBase,
  nowMs = Date.now(),
}) {
  if (pr.author !== DEPENDABOT_LOGIN) {
    return { action: "noop", reason: `author is ${pr.author || "unknown"}` };
  }

  if (pr.baseRef === targetBranch) {
    return { action: "noop", reason: `already targets ${targetBranch}` };
  }

  if (isManualHumanReopen(pr.eventAction, pr.eventSender)) {
    return {
      action: "retarget",
      targetBranch,
      reason: `reopened manually by ${pr.eventSender}`,
    };
  }

  const normTitle = normalizeDependabotTitle(pr.title);
  const canMatchByTitle = isVersionSpecificDependabotTitle(pr.title);
  const scopeIgnoredSegments = [targetBranch, pr.baseRef];

  // 1. Check for an already-open Dependabot PR on the target branch.
  for (const candidate of openTargetPrs) {
    if (candidate.number === pr.number) continue;
    if (candidate.user?.login !== DEPENDABOT_LOGIN) continue;

    const titleMatches =
      normTitle !== "" && normalizeDependabotTitle(candidate.title) === normTitle;
    const initialHeadRef = candidate.head?.ref || "";
    const initialHeadMatch = dependabotHeadRefsMatch(
      pr.headRef,
      initialHeadRef,
      scopeIgnoredSegments
    );

    if (!initialHeadMatch && !titleMatches) continue;

    let candidateHeadRef = initialHeadRef;
    if (!candidateHeadRef && typeof getPullDetails === "function") {
      const details = await getPullDetails(candidate.number);
      candidateHeadRef = details?.head?.ref || "";
    }

    if (
      dependabotHeadRefsMatch(pr.headRef, candidateHeadRef, scopeIgnoredSegments) ||
      (canMatchByTitle &&
        titleMatches &&
        dependabotScopesMatch(pr.headRef, candidateHeadRef, scopeIgnoredSegments))
    ) {
      return {
        action: "close_duplicate_open",
        existingPrNumber: candidate.number,
      };
    }
  }

  // 2. Check for an identical Dependabot PR already merged into targetBranch
  //    that has not yet been released to baseRef (`main`).
  const latestReleaseMs = latestReleaseToBaseAt ? Date.parse(latestReleaseToBaseAt) : Number.NaN;
  const mergedCandidates = mergedTargetPrs.filter(
    (candidate) =>
      candidate.number !== pr.number &&
      candidate.user?.login === DEPENDABOT_LOGIN &&
      normTitle !== "" &&
      normalizeDependabotTitle(candidate.title) === normTitle
  );

  for (const candidate of mergedCandidates) {
    const details =
      candidate.merged_at && candidate.merge_commit_sha && (candidate.head?.ref || !pr.headRef)
        ? candidate
        : typeof getPullDetails === "function"
          ? await getPullDetails(candidate.number)
          : candidate;

    const candidateHeadRef = details?.head?.ref || candidate.head?.ref || "";
    const matchesCandidate = canMatchByTitle
      ? dependabotScopesMatch(pr.headRef, candidateHeadRef, scopeIgnoredSegments)
      : dependabotHeadRefsMatch(pr.headRef, candidateHeadRef, scopeIgnoredSegments);
    if (!matchesCandidate) {
      continue;
    }

    const mergedAt = details?.merged_at || candidate.pull_request?.merged_at || null;
    if (!mergedAt) continue;

    // If a `targetBranch -> baseRef` PR was merged at or after this PR's merge,
    // treat it as already released even when releases use squash or rebase merge.
    const mergedMs = Date.parse(mergedAt);
    if (
      Number.isFinite(latestReleaseMs) &&
      Number.isFinite(mergedMs) &&
      mergedMs <= latestReleaseMs
    ) {
      continue;
    }

    // Fail open (do not auto-close) if merge_commit_sha is unavailable or compare cannot verify.
    if (!details?.merge_commit_sha || typeof isCommitInBase !== "function") {
      continue;
    }

    const inBase = await isCommitInBase(details.merge_commit_sha);
    if (inBase === false) {
      return {
        action: "close_already_merged",
        existingPrNumber: candidate.number,
      };
    }
  }

  // 3. Circuit breaker: if >= LOOP_THRESHOLD matching Dependabot PRs were
  //    created in the last 24 hours across any base branch, stop retargeting.
  //    For grouped/versionless titles (`canMatchByTitle === false`), Dependabot's
  //    `<group>-<hash>` suffix is deterministic for the same update set, so
  //    matching by normalized head ref catches real close/recreate loops while
  //    allowing genuinely distinct group updates (different hashes) through.
  const seenNumbers = new Set([pr.number]);
  const recentCandidates = [];
  for (const candidate of recentDependabotPrs) {
    if (seenNumbers.has(candidate.number)) continue;
    seenNumbers.add(candidate.number);
    if (candidate.user?.login !== DEPENDABOT_LOGIN) continue;

    const createdMs = Date.parse(candidate.created_at || "");
    if (!Number.isFinite(createdMs) || nowMs - createdMs > LOOP_WINDOW_MS) continue;

    const titleMatches =
      normTitle !== "" && normalizeDependabotTitle(candidate.title) === normTitle;
    const initialHeadRef = candidate.head?.ref || "";
    const initialHeadMatch = dependabotHeadRefsMatch(
      pr.headRef,
      initialHeadRef,
      scopeIgnoredSegments
    );
    if (!initialHeadMatch && !titleMatches) continue;

    recentCandidates.push({ candidate, titleMatches, initialHeadRef });
  }

  const resolvedRecentCandidates = await Promise.all(
    recentCandidates.map(async ({ candidate, titleMatches, initialHeadRef }) => {
      let candidateHeadRef = initialHeadRef;
      if (!candidateHeadRef && typeof getPullDetails === "function") {
        const details = await getPullDetails(candidate.number);
        candidateHeadRef = details?.head?.ref || "";
      }
      return { titleMatches, candidateHeadRef };
    })
  );

  let recentCount = 0;
  for (const { titleMatches, candidateHeadRef } of resolvedRecentCandidates) {
    const matchesCandidate =
      dependabotHeadRefsMatch(pr.headRef, candidateHeadRef, scopeIgnoredSegments) ||
      (canMatchByTitle &&
        titleMatches &&
        dependabotScopesMatch(pr.headRef, candidateHeadRef, scopeIgnoredSegments));
    if (matchesCandidate) {
      recentCount += 1;
    }
  }

  if (recentCount >= LOOP_THRESHOLD) {
    return {
      action: "close_loop_guard",
      recentCount,
    };
  }

  return {
    action: "retarget",
    targetBranch,
  };
}

async function githubRequest(token, path, options = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });

  if (!res.ok) {
    const text = await res.text();
    const err = new Error(
      `GitHub API ${options.method || "GET"} ${path} failed (${res.status}): ${text}`
    );
    err.status = res.status;
    throw err;
  }

  return res.status === 204 ? null : res.json();
}

/**
 * Lists open Dependabot PRs targeting `base` via the strongly consistent Pulls
 * API, avoiding Search API indexing lag and returning `head.ref` directly.
 * Sorts by `created` descending for stable pagination and filters by
 * `dependabot[bot]` while paging so human PR volume cannot crowd out
 * Dependabot PRs.
 */
export async function listOpenPulls(
  token,
  repo,
  base,
  { maxPages = MAX_OPEN_PULL_PAGES, perPage = 100, request = githubRequest } = {}
) {
  const items = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const params = new URLSearchParams({
      state: "open",
      base,
      sort: "created",
      direction: "desc",
      per_page: String(perPage),
      page: String(page),
    });
    const data = await request(token, `/repos/${repo}/pulls?${params.toString()}`);
    const batch = Array.isArray(data) ? data : [];
    for (const item of batch) {
      if (item?.user?.login === DEPENDABOT_LOGIN) {
        items.push(item);
      }
    }
    if (batch.length < perPage) {
      break;
    }
  }
  return items;
}

/**
 * Queries GitHub's Search Issues API with pagination so human PR volume
 * cannot push Dependabot PRs off the first page.
 */
async function searchPulls(token, query, { maxPages = MAX_SEARCH_PAGES, perPage = 100 } = {}) {
  const items = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const params = new URLSearchParams({
      q: query,
      sort: "updated",
      order: "desc",
      per_page: String(perPage),
      page: String(page),
    });
    const data = await githubRequest(token, `/search/issues?${params.toString()}`);
    const batch = Array.isArray(data?.items) ? data.items : [];
    items.push(...batch);
    if (batch.length < perPage || items.length >= (data?.total_count || 0)) {
      break;
    }
  }
  return items;
}

async function postComment(token, repo, prNumber, body) {
  await githubRequest(token, `/repos/${repo}/issues/${prNumber}/comments`, {
    method: "POST",
    body: JSON.stringify({ body }),
  });
}

async function ensureLabel(token, repo, name, color = "d93f0b", description = "") {
  try {
    await githubRequest(token, `/repos/${repo}/labels`, {
      method: "POST",
      body: JSON.stringify({ name, color, description }),
    });
  } catch (err) {
    // 422 means the label already exists.
    if (err?.status !== 422) {
      throw err;
    }
  }
}

async function addLabels(token, repo, prNumber, labels) {
  await githubRequest(token, `/repos/${repo}/issues/${prNumber}/labels`, {
    method: "POST",
    body: JSON.stringify({ labels }),
  });
}

export async function executeDecision({
  decision,
  prNumber,
  prBaseRef,
  targetBranch = "staging",
  patchPull,
  postComment: postCommentFn,
  addLabels: addLabelsFn,
  warn = console.warn,
}) {
  if (decision.action === "noop") {
    return;
  }

  if (decision.action === "retarget") {
    try {
      await patchPull({ base: decision.targetBranch });
    } catch (err) {
      const statusText = err?.status ? ` (HTTP ${err.status})` : "";
      warn(
        `::warning::Failed to retarget Dependabot PR #${prNumber} from ${prBaseRef} to ${decision.targetBranch}${statusText}: ${err?.message || err}`
      );
      try {
        await postCommentFn(
          `⚠️ Failed to automatically retarget this Dependabot PR from \`${prBaseRef}\` to \`${decision.targetBranch}\`${statusText}. Please retarget or close it manually.`
        );
      } catch (commentErr) {
        warn(
          `Failed to post retarget-error comment on PR #${prNumber}: ${commentErr?.message || commentErr}`
        );
      }
      throw err;
    }

    await postCommentFn(
      `Retargeted this Dependabot PR from \`${prBaseRef}\` to \`${decision.targetBranch}\`.`
    );
    return;
  }

  const closeCommentByAction = {
    close_duplicate_open: `Closed duplicate Dependabot PR — an identical PR is already open against \`${targetBranch}\` (#${decision.existingPrNumber}).`,
    close_already_merged: `Closed duplicate Dependabot PR — this update was already merged into \`${targetBranch}\` (#${decision.existingPrNumber}) and is pending release to \`${prBaseRef}\`.`,
    close_loop_guard: `⚠️ **Dependabot loop guard triggered** — closed this PR because ${decision.recentCount} matching Dependabot PRs were already created in the last 24 hours. If this is a legitimate security update, please review and reopen it (manual reopens skip auto-close checks and automatically retarget to \`${targetBranch}\`).`,
  };

  // Close the PR first so a failed PATCH never leaves an open PR with a misleading "Closed" comment.
  await patchPull({ state: "closed" });
  await postCommentFn(closeCommentByAction[decision.action]);

  if (decision.action === "close_loop_guard") {
    warn(
      `::warning::Dependabot loop guard closed PR #${prNumber} (${decision.recentCount} matching PRs in last 24h) — review if this is a legitimate security update.`
    );
    if (typeof addLabelsFn === "function") {
      try {
        await addLabelsFn([LOOP_GUARD_LABEL]);
      } catch (labelErr) {
        warn(
          `Failed to add label "${LOOP_GUARD_LABEL}" to PR #${prNumber}: ${labelErr?.message || labelErr}`
        );
      }
    }
  }
}

async function main() {
  const token = process.env.GH_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const prNumber = Number(process.env.PR_NUMBER);
  const prTitle = process.env.PR_TITLE || "";
  const prHeadRef = process.env.PR_HEAD_REF || "";
  const prBaseRef = process.env.PR_BASE_REF || "main";
  const prAuthor = process.env.PR_AUTHOR || "";
  const prEventAction = process.env.PR_EVENT_ACTION || "";
  const prEventSender = process.env.PR_EVENT_SENDER || "";
  const targetBranch = process.env.TARGET_BRANCH || "staging";

  if (!token || !repo || !Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error("Missing required env vars: GH_TOKEN, GITHUB_REPOSITORY, PR_NUMBER");
  }

  // Verify target branch exists before making any changes.
  try {
    await githubRequest(token, `/repos/${repo}/branches/${encodeURIComponent(targetBranch)}`);
  } catch (err) {
    if (err.status === 404) {
      console.log(`Target branch "${targetBranch}" does not exist; skipping.`);
      return;
    }
    throw err;
  }

  const pr = {
    number: prNumber,
    title: prTitle,
    headRef: prHeadRef,
    baseRef: prBaseRef,
    author: prAuthor,
    eventAction: prEventAction,
    eventSender: prEventSender,
  };

  const skipLookup =
    prAuthor !== DEPENDABOT_LOGIN ||
    prBaseRef === targetBranch ||
    isManualHumanReopen(prEventAction, prEventSender);

  let decision;
  if (skipLookup) {
    decision = await decideAction({ pr, targetBranch });
  } else {
    const nowMs = Date.now();
    const since24hIso = new Date(nowMs - LOOP_WINDOW_MS).toISOString().replace(/\.\d{3}Z$/, "Z");

    const [openTargetPrs, mergedTargetPrs, recentDependabotPrs, latestReleasePrs] =
      await Promise.all([
        listOpenPulls(token, repo, targetBranch),
        searchPulls(
          token,
          `repo:${repo} is:pr author:app/dependabot base:${targetBranch} is:merged`
        ),
        searchPulls(token, `repo:${repo} is:pr author:app/dependabot created:>=${since24hIso}`),
        searchPulls(token, `repo:${repo} is:pr is:merged base:${prBaseRef} head:${targetBranch}`, {
          maxPages: 1,
          perPage: 20,
        }),
      ]);

    const pullDetailsCache = new Map();
    const getPullDetails = async (number) => {
      if (!pullDetailsCache.has(number)) {
        pullDetailsCache.set(number, githubRequest(token, `/repos/${repo}/pulls/${number}`));
      }
      return pullDetailsCache.get(number);
    };

    const latestReleaseToBaseAt = await findLatestReleaseMergedAt(latestReleasePrs, getPullDetails);

    // Returns true if commit is in baseRef, false if confirmed NOT in baseRef,
    // or null (fail open) if compare cannot verify (e.g. 404).
    const isCommitInBase = async (sha) => {
      try {
        const comparison = await githubRequest(
          token,
          `/repos/${repo}/compare/${encodeURIComponent(sha)}...${encodeURIComponent(prBaseRef)}`
        );
        return (
          comparison.behind_by === 0 &&
          (comparison.status === "ahead" || comparison.status === "identical")
        );
      } catch (err) {
        if (err.status === 404) {
          return null;
        }
        throw err;
      }
    };

    decision = await decideAction({
      pr,
      targetBranch,
      openTargetPrs,
      mergedTargetPrs,
      recentDependabotPrs,
      latestReleaseToBaseAt,
      getPullDetails,
      isCommitInBase,
      nowMs,
    });
  }

  console.log(`PR #${prNumber} decision:`, JSON.stringify(decision));

  await executeDecision({
    decision,
    prNumber,
    prBaseRef,
    targetBranch,
    patchPull: (payload) =>
      githubRequest(token, `/repos/${repo}/pulls/${prNumber}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      }),
    postComment: (body) => postComment(token, repo, prNumber, body),
    addLabels: async (labels) => {
      for (const label of labels) {
        if (label === LOOP_GUARD_LABEL) {
          await ensureLabel(
            token,
            repo,
            LOOP_GUARD_LABEL,
            "d93f0b",
            "Dependabot PR closed by 24h loop-guard circuit breaker"
          );
        }
      }
      await addLabels(token, repo, prNumber, labels);
    },
  });
}

const isEntrypoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
