import assert from "node:assert/strict";
import test from "node:test";
import {
  LOOP_GUARD_LABEL,
  decideAction,
  executeDecision,
  extractDependabotScope,
  findLatestReleaseMergedAt,
  isVersionSpecificDependabotTitle,
  listOpenPulls,
  normalizeDependabotHeadRef,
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

test("isVersionSpecificDependabotTitle distinguishes single-package bumps from grouped/versionless titles", () => {
  assert.equal(
    isVersionSpecificDependabotTitle("chore(deps-dev): bump cross-spawn from 7.0.6 to 7.1.2"),
    true
  );
  assert.equal(
    isVersionSpecificDependabotTitle("Update lodash requirement from ^4.17.20 to ^4.17.21 in /web"),
    true
  );
  assert.equal(isVersionSpecificDependabotTitle("Bump foo-group from 1.0.0 to 1.0.1"), true);
  assert.equal(
    isVersionSpecificDependabotTitle("Bump the npm_and_yarn group with 2 updates"),
    false
  );
  assert.equal(
    isVersionSpecificDependabotTitle(
      "chore(deps): bump the production-dependencies group across 1 directory with 3 updates"
    ),
    false
  );
  assert.equal(isVersionSpecificDependabotTitle("Bump foo and bar"), false);
  assert.equal(isVersionSpecificDependabotTitle(""), false);
});

test("normalizeDependabotHeadRef strips target/base branch segments while keeping leaf hash", () => {
  assert.equal(
    normalizeDependabotHeadRef("dependabot/npm_and_yarn/staging/npm_and_yarn-a1b2c3d4e5", [
      "staging",
      "main",
    ]),
    "dependabot/npm_and_yarn/npm_and_yarn-a1b2c3d4e5"
  );
  assert.equal(
    normalizeDependabotHeadRef("dependabot/npm_and_yarn/apps/web/staging/my-group-a1b2c3d4e5", [
      "staging",
      "main",
    ]),
    "dependabot/npm_and_yarn/apps/web/my-group-a1b2c3d4e5"
  );
  assert.equal(
    normalizeDependabotHeadRef("dependabot/npm_and_yarn/npm_and_yarn-9999999999", [
      "staging",
      "main",
    ]),
    "dependabot/npm_and_yarn/npm_and_yarn-9999999999"
  );
});

test("decideAction skips auto-close checks on manual human reopens while still retargeting to staging", async () => {
  const mkPr = (number, createdAt) => ({
    number,
    title: "chore(deps-dev): bump foo from 1.0.0 to 1.0.1",
    created_at: createdAt,
    user: { login: "dependabot[bot]" },
  });

  const humanReopen = await decideAction({
    pr: {
      number: 610,
      title: "chore(deps-dev): bump foo from 1.0.0 to 1.0.1",
      headRef: "dependabot/npm_and_yarn/foo-1.0.1",
      baseRef: "main",
      author: "dependabot[bot]",
      eventAction: "reopened",
      eventSender: "francoisxr",
    },
    openTargetPrs: [
      {
        number: 609,
        title: "chore(deps-dev): bump foo from 1.0.0 to 1.0.1",
        head: { ref: "dependabot/npm_and_yarn/foo-1.0.1" },
        user: { login: "dependabot[bot]" },
      },
    ],
    recentDependabotPrs: [
      mkPr(601, "2026-12-03T10:00:00Z"),
      mkPr(602, "2026-12-03T10:30:00Z"),
      mkPr(603, "2026-12-03T11:00:00Z"),
    ],
    nowMs: NOW,
  });

  assert.deepEqual(humanReopen, {
    action: "retarget",
    targetBranch: "staging",
    reason: "reopened manually by francoisxr",
  });

  const humanReopenAlreadyOnStaging = await decideAction({
    pr: {
      number: 611,
      title: "chore(deps-dev): bump foo from 1.0.0 to 1.0.1",
      headRef: "dependabot/npm_and_yarn/foo-1.0.1",
      baseRef: "staging",
      author: "dependabot[bot]",
      eventAction: "reopened",
      eventSender: "francoisxr",
    },
    nowMs: NOW,
  });

  assert.deepEqual(humanReopenAlreadyOnStaging, {
    action: "noop",
    reason: "already targets staging",
  });

  const botReopen = await decideAction({
    pr: {
      number: 610,
      title: "chore(deps-dev): bump foo from 1.0.0 to 1.0.1",
      headRef: "dependabot/npm_and_yarn/foo-1.0.1",
      baseRef: "main",
      author: "dependabot[bot]",
      eventAction: "reopened",
      eventSender: "dependabot[bot]",
    },
    recentDependabotPrs: [
      mkPr(601, "2026-12-03T10:00:00Z"),
      mkPr(602, "2026-12-03T10:30:00Z"),
      mkPr(603, "2026-12-03T11:00:00Z"),
    ],
    nowMs: NOW,
  });

  assert.deepEqual(botReopen, { action: "close_loop_guard", recentCount: 3 });
});

test("decideAction does not close distinct grouped Dependabot PRs sharing a generic title", async () => {
  const detailsByPr = {
    701: {
      number: 701,
      head: { ref: "dependabot/npm_and_yarn/npm_and_yarn-1111111111" },
      merged_at: "2026-12-03T05:00:00Z",
      merge_commit_sha: "abc123",
    },
    702: {
      number: 702,
      head: { ref: "dependabot/npm_and_yarn/npm_and_yarn-2222222222" },
    },
    703: {
      number: 703,
      head: { ref: "dependabot/npm_and_yarn/npm_and_yarn-3333333333" },
    },
  };

  const decisionDifferentGroup = await decideAction({
    pr: {
      number: 704,
      title: "Bump the npm_and_yarn group with 2 updates",
      headRef: "dependabot/npm_and_yarn/npm_and_yarn-4444444444",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    latestReleaseToBaseAt: "2026-12-03T04:00:00Z",
    openTargetPrs: [
      {
        number: 700,
        title: "Bump the npm_and_yarn group with 2 updates",
        head: { ref: "dependabot/npm_and_yarn/staging/npm_and_yarn-0000000000" },
        user: { login: "dependabot[bot]" },
      },
    ],
    mergedTargetPrs: [
      {
        number: 701,
        title: "Bump the npm_and_yarn group with 2 updates",
        user: { login: "dependabot[bot]" },
      },
    ],
    recentDependabotPrs: [
      {
        number: 701,
        title: "Bump the npm_and_yarn group with 2 updates",
        created_at: "2026-12-03T10:00:00Z",
        user: { login: "dependabot[bot]" },
      },
      {
        number: 702,
        title: "Bump the npm_and_yarn group with 2 updates",
        created_at: "2026-12-03T10:30:00Z",
        user: { login: "dependabot[bot]" },
      },
      {
        number: 703,
        title: "Bump the npm_and_yarn group with 2 updates",
        created_at: "2026-12-03T11:00:00Z",
        user: { login: "dependabot[bot]" },
      },
    ],
    getPullDetails: async (number) => detailsByPr[number],
    isCommitInBase: async () => false,
    nowMs: NOW,
  });

  assert.deepEqual(decisionDifferentGroup, { action: "retarget", targetBranch: "staging" });

  // Same grouped PR hash (ignoring targetBranch segment) is still deduplicated.
  const decisionSameGroupOpen = await decideAction({
    pr: {
      number: 705,
      title: "Bump the npm_and_yarn group with 2 updates",
      headRef: "dependabot/npm_and_yarn/npm_and_yarn-0000000000",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    openTargetPrs: [
      {
        number: 700,
        title: "Bump the npm_and_yarn group with 2 updates",
        head: { ref: "dependabot/npm_and_yarn/staging/npm_and_yarn-0000000000" },
        user: { login: "dependabot[bot]" },
      },
    ],
    nowMs: NOW,
  });

  assert.deepEqual(decisionSameGroupOpen, {
    action: "close_duplicate_open",
    existingPrNumber: 700,
  });

  const decisionSameGroupMerged = await decideAction({
    pr: {
      number: 706,
      title: "Bump the npm_and_yarn group with 2 updates",
      headRef: "dependabot/npm_and_yarn/npm_and_yarn-1111111111",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    latestReleaseToBaseAt: "2026-12-03T04:00:00Z",
    mergedTargetPrs: [
      {
        number: 701,
        title: "Bump the npm_and_yarn group with 2 updates",
        user: { login: "dependabot[bot]" },
      },
    ],
    getPullDetails: async (number) => detailsByPr[number],
    isCommitInBase: async () => false,
    nowMs: NOW,
  });

  assert.deepEqual(decisionSameGroupMerged, {
    action: "close_already_merged",
    existingPrNumber: 701,
  });
});

test("decideAction loop guard filters by head-ref scope across directories and ecosystems", async () => {
  const detailsByPr = {
    801: { number: 801, head: { ref: "dependabot/npm_and_yarn/apps/web/foo-1.0.1" } },
    802: { number: 802, head: { ref: "dependabot/npm_and_yarn/apps/api/foo-1.0.1" } },
    803: { number: 803, head: { ref: "dependabot/npm_and_yarn/foo-1.0.1" } },
    804: { number: 804, head: { ref: "dependabot/npm_and_yarn/apps/admin/staging/foo-1.0.1" } },
    805: { number: 805, head: { ref: "dependabot/npm_and_yarn/apps/admin/foo-1.0.1" } },
    806: { number: 806, head: { ref: "dependabot/npm_and_yarn/apps/admin/foo-1.0.1" } },
  };
  const mkRecent = (number, createdAt) => ({
    number,
    title: "chore(deps): bump foo from 1.0.0 to 1.0.1",
    created_at: createdAt,
    user: { login: "dependabot[bot]" },
  });

  // 3 recent PRs in other directories must NOT trip the loop guard for /apps/admin.
  const decisionDifferentDirs = await decideAction({
    pr: {
      number: 810,
      title: "chore(deps): bump foo from 1.0.0 to 1.0.1",
      headRef: "dependabot/npm_and_yarn/apps/admin/foo-1.0.1",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    recentDependabotPrs: [
      mkRecent(801, "2026-12-03T10:00:00Z"),
      mkRecent(802, "2026-12-03T10:30:00Z"),
      mkRecent(803, "2026-12-03T11:00:00Z"),
    ],
    getPullDetails: async (number) => detailsByPr[number],
    nowMs: NOW,
  });

  assert.deepEqual(decisionDifferentDirs, { action: "retarget", targetBranch: "staging" });

  // 3 recent PRs in the SAME directory (/apps/admin) MUST trip the loop guard.
  const decisionSameDir = await decideAction({
    pr: {
      number: 811,
      title: "chore(deps): bump foo from 1.0.0 to 1.0.1",
      headRef: "dependabot/npm_and_yarn/apps/admin/foo-1.0.1",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    recentDependabotPrs: [
      mkRecent(804, "2026-12-03T10:00:00Z"),
      mkRecent(805, "2026-12-03T10:30:00Z"),
      mkRecent(806, "2026-12-03T11:00:00Z"),
    ],
    getPullDetails: async (number) => detailsByPr[number],
    nowMs: NOW,
  });

  assert.deepEqual(decisionSameDir, { action: "close_loop_guard", recentCount: 3 });
});

test("decideAction loop guard catches real grouped PR loops with matching hash and fetches details concurrently", async () => {
  const detailsByPr = {
    901: { number: 901, head: { ref: "dependabot/npm_and_yarn/staging/npm_and_yarn-a1b2c3d4e5" } },
    902: { number: 902, head: { ref: "dependabot/npm_and_yarn/npm_and_yarn-a1b2c3d4e5" } },
    903: { number: 903, head: { ref: "dependabot/npm_and_yarn/main/npm_and_yarn-a1b2c3d4e5" } },
  };
  const mkRecent = (number, createdAt) => ({
    number,
    title: "Bump the npm_and_yarn group with 2 updates",
    created_at: createdAt,
    user: { login: "dependabot[bot]" },
  });

  let inFlight = 0;
  let maxInFlight = 0;
  const decision = await decideAction({
    pr: {
      number: 904,
      title: "Bump the npm_and_yarn group with 2 updates",
      headRef: "dependabot/npm_and_yarn/npm_and_yarn-a1b2c3d4e5",
      baseRef: "main",
      author: "dependabot[bot]",
    },
    recentDependabotPrs: [
      mkRecent(901, "2026-12-03T10:00:00Z"),
      mkRecent(902, "2026-12-03T10:30:00Z"),
      mkRecent(903, "2026-12-03T11:00:00Z"),
    ],
    getPullDetails: async (number) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return detailsByPr[number];
    },
    nowMs: NOW,
  });

  assert.deepEqual(decision, { action: "close_loop_guard", recentCount: 3 });
  assert.equal(maxInFlight, 3);
});

test("listOpenPulls sorts by created desc, paginates past human PRs, and filters to Dependabot", async () => {
  const seenPaths = [];
  const pages = {
    1: [
      { number: 10, user: { login: "francoisxr" } },
      { number: 9, user: { login: "other-human" } },
    ],
    2: [
      { number: 8, user: { login: "francoisxr" } },
      {
        number: 7,
        user: { login: "dependabot[bot]" },
        head: { ref: "dependabot/npm_and_yarn/a-1" },
      },
    ],
    3: [
      { number: 6, user: { login: "francoisxr" } },
      { number: 5, user: { login: "other-human" } },
    ],
    4: [
      {
        number: 4,
        user: { login: "dependabot[bot]" },
        head: { ref: "dependabot/npm_and_yarn/b-2" },
      },
    ],
  };

  const result = await listOpenPulls("tok", "amicalai/example", "staging", {
    perPage: 2,
    request: async (_token, path) => {
      seenPaths.push(path);
      const page = Number(new URL(`https://api.github.com${path}`).searchParams.get("page"));
      return pages[page] || [];
    },
  });

  assert.equal(seenPaths.length, 4);
  for (const path of seenPaths) {
    const params = new URL(`https://api.github.com${path}`).searchParams;
    assert.equal(params.get("state"), "open");
    assert.equal(params.get("base"), "staging");
    assert.equal(params.get("sort"), "created");
    assert.equal(params.get("direction"), "desc");
  }
  assert.deepEqual(
    result.map((pr) => pr.number),
    [7, 4]
  );
});
