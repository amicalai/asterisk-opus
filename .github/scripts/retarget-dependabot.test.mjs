import assert from "node:assert/strict";
import test from "node:test";
import {
  LOOP_GUARD_LABEL,
  decideAction,
  executeDecision,
  extractDependabotScope,
  findLatestReleaseMergedAt,
  normalizeDependabotTitle,
} from "./retarget-dependabot.mjs";

const NOW = Date.parse("2026-12-03T12:00:00Z");

test("normalizeDependabotTitle strips conventional commit prefixes and normalizes case", () => {
  assert.equal(
    normalizeDependabotTitle("chore(deps-dev): bump cross-spawn from 7.0.6 to 7.1.2"),
    "bump cross-spawn from 7.0.6 to 7.1.2"
  );
  assert.equal(
    normalizeDependabotTitle("build(deps): Bump cross-spawn   from 7.0.6 to 7.1.2"),
    "bump cross-spawn from 7.0.6 to 7.1.2"
  );
  assert.equal(
    normalizeDependabotTitle("Bump fast-copy from 3.0.2 to 3.1.0"),
    "bump fast-copy from 3.0.2 to 3.1.0"
  );
});

test("decideAction returns noop for non-dependabot authors or PRs already targeting staging", async () => {
  assert.deepEqual(
    await decideAction({
      pr: {
        number: 10,
        title: "feat: foo",
        headRef: "fx/foo",
        baseRef: "main",
        author: "francoisxr",
      },
      nowMs: NOW,
    }),
    { action: "noop", reason: "author is francoisxr" }
  );

  assert.deepEqual(
    await decideAction({
      pr: {
        number: 11,
        title: "chore(deps): bump foo from 1.0.0 to 1.0.1",
        headRef: "dependabot/npm_and_yarn/foo-1.0.1",
        baseRef: "staging",
        author: "dependabot[bot]",
      },
      nowMs: NOW,
    }),
    { action: "noop", reason: "already targets staging" }
  );
});

test("decideAction retargets fresh Dependabot PR from main to staging", async () => {
  const decision = await decideAction({
    pr: {
      number: 550,
      title: "chore(deps-dev): bump cross-spawn from 7.0.6 to 7.1.2",
      headRef: "dependabot/npm_and_yarn/cross-spawn-7.1.2",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    openTargetPrs: [],
    mergedTargetPrs: [],
    recentDependabotPrs: [],
    isCommitInBase: async () => false,
    nowMs: NOW,
  });

  assert.deepEqual(decision, { action: "retarget", targetBranch: "staging" });
});

test("decideAction closes duplicate when matching PR is already open on staging", async () => {
  const decision = await decideAction({
    pr: {
      number: 551,
      title: "Bump cross-spawn from 7.0.6 to 7.1.2",
      headRef: "dependabot/npm_and_yarn/cross-spawn-7.1.2-new",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    openTargetPrs: [
      {
        number: 550,
        title: "chore(deps-dev): bump cross-spawn from 7.0.6 to 7.1.2",
        head: { ref: "dependabot/npm_and_yarn/cross-spawn-7.1.2" },
        user: { login: "dependabot[bot]" },
      },
    ],
    nowMs: NOW,
  });

  assert.deepEqual(decision, { action: "close_duplicate_open", existingPrNumber: 550 });
});

test("decideAction closes duplicate when matching PR was merged into staging after latest release and is not in main", async () => {
  const decision = await decideAction({
    pr: {
      number: 552,
      title: "chore(deps-dev): bump cross-spawn from 7.0.6 to 7.1.2",
      headRef: "dependabot/npm_and_yarn/cross-spawn-7.1.2",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    latestReleaseToBaseAt: "2026-12-03T04:00:00Z",
    mergedTargetPrs: [
      {
        number: 550,
        title: "chore(deps-dev): bump cross-spawn from 7.0.6 to 7.1.2",
        user: { login: "dependabot[bot]" },
      },
    ],
    getPullDetails: async (number) => {
      assert.equal(number, 550);
      return {
        number: 550,
        merged_at: "2026-12-03T05:00:00Z",
        merge_commit_sha: "abc123",
      };
    },
    isCommitInBase: async (sha) => {
      assert.equal(sha, "abc123");
      return false;
    },
    nowMs: NOW,
  });

  assert.deepEqual(decision, { action: "close_already_merged", existingPrNumber: 550 });
});

test("decideAction retargets when staging was released to main after the merged PR (squash/rebase safe)", async () => {
  const decision = await decideAction({
    pr: {
      number: 560,
      title: "chore(deps-dev): bump cross-spawn from 7.0.6 to 7.1.2",
      headRef: "dependabot/npm_and_yarn/cross-spawn-7.1.2",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    latestReleaseToBaseAt: "2026-12-03T06:00:00Z",
    mergedTargetPrs: [
      {
        number: 550,
        title: "chore(deps-dev): bump cross-spawn from 7.0.6 to 7.1.2",
        merged_at: "2026-12-03T05:00:00Z",
        merge_commit_sha: "squashed-sha",
        user: { login: "dependabot[bot]" },
      },
    ],
    isCommitInBase: async () => false,
    nowMs: NOW,
  });

  assert.deepEqual(decision, { action: "retarget", targetBranch: "staging" });
});

test("decideAction fails open (retargets) when compare returns null/404", async () => {
  const decision = await decideAction({
    pr: {
      number: 561,
      title: "chore(deps-dev): bump cross-spawn from 7.0.6 to 7.1.2",
      headRef: "dependabot/npm_and_yarn/cross-spawn-7.1.2",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    latestReleaseToBaseAt: "2026-12-03T04:00:00Z",
    mergedTargetPrs: [
      {
        number: 550,
        title: "chore(deps-dev): bump cross-spawn from 7.0.6 to 7.1.2",
        merged_at: "2026-12-03T05:00:00Z",
        merge_commit_sha: "missing-sha",
        user: { login: "dependabot[bot]" },
      },
    ],
    isCommitInBase: async () => null,
    nowMs: NOW,
  });

  assert.deepEqual(decision, { action: "retarget", targetBranch: "staging" });
});

test("decideAction trips loop guard when 3+ matching Dependabot PRs were created in last 24h", async () => {
  const mkPr = (number, createdAt) => ({
    number,
    title: "chore(deps-dev): bump foo from 1.0.0 to 1.0.1",
    created_at: createdAt,
    user: { login: "dependabot[bot]" },
  });

  const decision = await decideAction({
    pr: {
      number: 604,
      title: "chore(deps-dev): bump foo from 1.0.0 to 1.0.1",
      headRef: "dependabot/npm_and_yarn/foo-1.0.1",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    recentDependabotPrs: [
      mkPr(601, "2026-12-03T10:00:00Z"),
      mkPr(602, "2026-12-03T10:30:00Z"),
      mkPr(603, "2026-12-03T11:00:00Z"),
    ],
    isCommitInBase: async () => false,
    nowMs: NOW,
  });

  assert.deepEqual(decision, { action: "close_loop_guard", recentCount: 3 });
});

test("executeDecision retargets PR then posts confirmation comment", async () => {
  const calls = [];
  await executeDecision({
    decision: { action: "retarget", targetBranch: "staging" },
    prNumber: 700,
    prBaseRef: "main",
    targetBranch: "staging",
    patchPull: async (payload) => calls.push(["patch", payload]),
    postComment: async (body) => calls.push(["comment", body]),
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ["patch", { base: "staging" }]);
  assert.match(calls[1][1], /Retargeted this Dependabot PR from `main` to `staging`/);
});

test("executeDecision posts failure signal and rethrows when retarget PATCH fails", async () => {
  const calls = [];
  const warnings = [];
  const patchErr = Object.assign(new Error("Validation Failed"), { status: 422 });

  await assert.rejects(
    () =>
      executeDecision({
        decision: { action: "retarget", targetBranch: "staging" },
        prNumber: 701,
        prBaseRef: "main",
        targetBranch: "staging",
        patchPull: async () => {
          throw patchErr;
        },
        postComment: async (body) => calls.push(["comment", body]),
        warn: (msg) => warnings.push(msg),
      }),
    (err) => err === patchErr
  );

  assert.equal(calls.length, 1);
  assert.match(calls[0][1], /Failed to automatically retarget.*HTTP 422/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^::warning::Failed to retarget Dependabot PR #701/);
});

test("executeDecision closes PR before commenting and skips comment when close PATCH fails", async () => {
  const calls = [];
  await executeDecision({
    decision: { action: "close_duplicate_open", existingPrNumber: 550 },
    prNumber: 702,
    prBaseRef: "main",
    targetBranch: "staging",
    patchPull: async (payload) => calls.push(["patch", payload]),
    postComment: async (body) => calls.push(["comment", body]),
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ["patch", { state: "closed" }]);
  assert.match(calls[1][1], /Closed duplicate Dependabot PR.*#550/);

  const failedCalls = [];
  await assert.rejects(
    () =>
      executeDecision({
        decision: { action: "close_duplicate_open", existingPrNumber: 550 },
        prNumber: 703,
        prBaseRef: "main",
        targetBranch: "staging",
        patchPull: async () => {
          throw new Error("HTTP 422");
        },
        postComment: async (body) => failedCalls.push(["comment", body]),
      }),
    /HTTP 422/
  );

  assert.equal(failedCalls.length, 0);
});

test("executeDecision makes loop-guard closure visible with loud comment, label, and warning", async () => {
  const calls = [];
  const warnings = [];
  await executeDecision({
    decision: { action: "close_loop_guard", recentCount: 4 },
    prNumber: 704,
    prBaseRef: "main",
    targetBranch: "staging",
    patchPull: async (payload) => calls.push(["patch", payload]),
    postComment: async (body) => calls.push(["comment", body]),
    addLabels: async (labels) => calls.push(["labels", labels]),
    warn: (msg) => warnings.push(msg),
  });

  assert.deepEqual(calls[0], ["patch", { state: "closed" }]);
  assert.match(calls[1][1], /Dependabot loop guard triggered/);
  assert.match(calls[1][1], /legitimate security update/);
  assert.deepEqual(calls[2], ["labels", [LOOP_GUARD_LABEL]]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^::warning::Dependabot loop guard closed PR #704/);
});

test("executeDecision tolerates label failure after loop-guard close", async () => {
  const warnings = [];
  await executeDecision({
    decision: { action: "close_loop_guard", recentCount: 3 },
    prNumber: 705,
    prBaseRef: "main",
    targetBranch: "staging",
    patchPull: async () => {},
    postComment: async () => {},
    addLabels: async () => {
      throw new Error("Label permission denied");
    },
    warn: (msg) => warnings.push(msg),
  });

  assert.equal(warnings.length, 2);
  assert.match(warnings[1], /Failed to add label/);
});

test("extractDependabotScope separates ecosystems and directories while stripping target branch", () => {
  assert.equal(
    extractDependabotScope("dependabot/npm_and_yarn/cross-spawn-7.1.2", ["staging", "main"]),
    "npm_and_yarn"
  );
  assert.equal(
    extractDependabotScope("dependabot/npm_and_yarn/staging/cross-spawn-7.1.2", [
      "staging",
      "main",
    ]),
    "npm_and_yarn"
  );
  assert.equal(
    extractDependabotScope("dependabot/npm_and_yarn/apps/web/cross-spawn-7.1.2", [
      "staging",
      "main",
    ]),
    "npm_and_yarn/apps/web"
  );
  assert.equal(
    extractDependabotScope("dependabot/npm_and_yarn/apps/web/staging/cross-spawn-7.1.2", [
      "staging",
      "main",
    ]),
    "npm_and_yarn/apps/web"
  );
  assert.equal(
    extractDependabotScope("dependabot/github_actions/actions/checkout-4", ["staging", "main"]),
    "github_actions/actions"
  );
  assert.equal(extractDependabotScope("fx/feature-branch", ["staging", "main"]), null);
});

test("decideAction fetches open PR details and avoids false duplicate across directories or ecosystems", async () => {
  const fetched = [];
  const decisionDiffDir = await decideAction({
    pr: {
      number: 570,
      title: "chore(deps): bump cross-spawn from 7.0.6 to 7.1.2",
      headRef: "dependabot/npm_and_yarn/apps/api/cross-spawn-7.1.2",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    openTargetPrs: [
      {
        number: 569,
        title: "chore(deps): bump cross-spawn from 7.0.6 to 7.1.2",
        user: { login: "dependabot[bot]" },
      },
    ],
    getPullDetails: async (number) => {
      fetched.push(number);
      return {
        number,
        head: { ref: "dependabot/npm_and_yarn/apps/web/staging/cross-spawn-7.1.2" },
      };
    },
    nowMs: NOW,
  });

  assert.deepEqual(fetched, [569]);
  assert.deepEqual(decisionDiffDir, { action: "retarget", targetBranch: "staging" });

  const decisionSameDir = await decideAction({
    pr: {
      number: 571,
      title: "chore(deps): bump cross-spawn from 7.0.6 to 7.1.2",
      headRef: "dependabot/npm_and_yarn/apps/web/cross-spawn-7.1.2",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    openTargetPrs: [
      {
        number: 569,
        title: "chore(deps): bump cross-spawn from 7.0.6 to 7.1.2",
        user: { login: "dependabot[bot]" },
      },
    ],
    getPullDetails: async (number) => ({
      number,
      head: { ref: "dependabot/npm_and_yarn/apps/web/staging/cross-spawn-7.1.2" },
    }),
    nowMs: NOW,
  });

  assert.deepEqual(decisionSameDir, { action: "close_duplicate_open", existingPrNumber: 569 });
});

test("decideAction avoids false close_already_merged when merged PR is from a different directory", async () => {
  const decision = await decideAction({
    pr: {
      number: 580,
      title: "chore(deps): bump cross-spawn from 7.0.6 to 7.1.2",
      headRef: "dependabot/npm_and_yarn/apps/api/cross-spawn-7.1.2",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    latestReleaseToBaseAt: "2026-12-03T04:00:00Z",
    mergedTargetPrs: [
      {
        number: 579,
        title: "chore(deps): bump cross-spawn from 7.0.6 to 7.1.2",
        user: { login: "dependabot[bot]" },
      },
    ],
    getPullDetails: async (number) => ({
      number,
      head: { ref: "dependabot/npm_and_yarn/apps/web/cross-spawn-7.1.2" },
      merged_at: "2026-12-03T05:00:00Z",
      merge_commit_sha: "abc123",
    }),
    isCommitInBase: async () => false,
    nowMs: NOW,
  });

  assert.deepEqual(decision, { action: "retarget", targetBranch: "staging" });
});

test("findLatestReleaseMergedAt picks max merged_at even when an older release was updated more recently", async () => {
  const fetched = [];
  const latest = await findLatestReleaseMergedAt(
    [
      {
        number: 100,
        updated_at: "2026-12-07T10:00:00Z",
        pull_request: { merged_at: "2026-11-01T10:00:00Z" },
      },
      {
        number: 165,
        updated_at: "2026-12-06T06:11:17Z",
        pull_request: { merged_at: "2026-12-06T06:11:17Z" },
      },
      {
        number: 166,
        updated_at: "2026-12-05T00:00:00Z",
      },
    ],
    async (number) => {
      fetched.push(number);
      return { number, merged_at: "2026-12-06T12:00:00Z" };
    }
  );

  assert.deepEqual(fetched, [166]);
  assert.equal(latest, "2026-12-06T12:00:00Z");
});
