import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  GoalMachine,
  digestObjective,
  isConditionWithinLimit,
  DEFAULT_MAX_TURNS,
  DEFAULT_STALL_CAP,
} from "../engine/goal-state.js";

function machine(): { m: GoalMachine; dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "lh-goal-"));
  const path = join(dir, "goal.json");
  return { m: new GoalMachine({ statePath: () => path }), dir, path };
}

function create() {
  const { m, dir } = machine();
  const result = m.create("all tests in packages/runtime pass");
  assert.equal(result.kind, "created");
  return { m, goal: result.kind === "created" ? result.goal : undefined, dir };
}

test("create sets defaults, digest, and baseline-pending budget", () => {
  const { m, goal, dir } = create();
  assert.ok(goal);
  assert.equal(goal?.status, "active");
  assert.equal(goal?.maxTurns, DEFAULT_MAX_TURNS);
  assert.equal(goal?.stallCap, DEFAULT_STALL_CAP);
  assert.equal(goal?.tokenBudget, null);
  assert.equal(goal?.tokensBaselinePending, true);
  assert.equal(goal?.objectiveDigest, digestObjective("all tests in packages/runtime pass"));
  assert.equal(goal?.lease.generation, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("one goal: create refuses while unfinished, replaces when terminal", () => {
  const { m, dir } = create();
  const second = m.create("another objective");
  assert.equal(second.kind, "unfinished");
  // User-requested completion is terminal without a verifier.
  m.clear();
  const third = m.create("fresh objective");
  assert.equal(third.kind, "created");
  rmSync(dir, { recursive: true, force: true });
});

test("condition limit enforced (codeUnits and utf8 bytes)", () => {
  assert.equal(isConditionWithinLimit("short"), true);
  assert.equal(isConditionWithinLimit("x".repeat(501)), false); // codeUnits
  assert.equal(isConditionWithinLimit("😀".repeat(500)), false); // bytes only: 500 chars, 2000 bytes
  const { m } = machine();
  assert.throws(() => m.create("x".repeat(501)), RangeError);
});

test("settlement: CAS — stale revision silently ignored", () => {
  const { m, goal, dir } = create();
  const settled = m.settleTurn({ goalId: goal!.goalId, revision: 0, tokensUsed: 1000 });
  assert.ok(settled);
  const stale = m.settleTurn({ goalId: goal!.goalId, revision: 0, tokensUsed: 2000 });
  assert.equal(stale, undefined);
  rmSync(dir, { recursive: true, force: true });
});

test("#45: every settlement adds the turn's own usage; the budget bounds the running total", () => {
  const { m: mm, dir } = machine();
  mm.create("objective", { tokenBudget: 5_000 });
  const g1 = mm.getActive()!;
  // First autonomous turn counts (no longer swallowed as a baseline).
  let state = mm.settleTurn({ goalId: g1.goalId, revision: g1.revision, tokensUsed: 3_000 })!;
  assert.equal(state.tokensBaselinePending, false);
  assert.equal(state.tokensNow - state.tokensAtStart, 3_000);
  assert.equal(state.status, "active");
  // Per-run usage accumulates (no Math.max over a "cumulative" counter).
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, tokensUsed: 1_999 })!;
  assert.equal(state.tokensNow - state.tokensAtStart, 4_999);
  assert.equal(state.status, "active");
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, tokensUsed: 1 })!;
  assert.equal(state.status, "budget_limited");
  assert.equal(state.reason, "budget_limited(token)");
  assert.equal(state.tokensNow - state.tokensAtStart, 5_000);
  rmSync(dir, { recursive: true, force: true });
});

test("#45: a verified completion still records the turn's usage; side calls add theirs without a revision bump", () => {
  const { m: mm, dir } = machine();
  mm.create("objective");
  let state = mm.settleTurn({ goalId: mm.get()!.goalId, revision: 0, tokensUsed: 236_159 })!;
  const revision = state.revision;
  // Verifier side call lands between "read revision" and "settle": CAS intact.
  state = mm.recordSideUsage(1_000)!;
  assert.equal(state.revision, revision);
  state = mm.settleTurn({
    goalId: state.goalId,
    revision,
    tokensUsed: 243_059,
    completionClaim: {},
    verifier: { verdict: "met" },
  })!;
  assert.equal(state.status, "complete");
  assert.equal(state.tokensNow - state.tokensAtStart, 236_159 + 1_000 + 243_059);
  // Pause/resume keeps the total.
  rmSync(dir, { recursive: true, force: true });
});

test("#45: usage survives pause/resume and an old absolute baseline keeps working", () => {
  const { m: mm, dir } = machine();
  mm.create("objective", { tokenBudget: 10_000 });
  let state = mm.settleTurn({ goalId: mm.get()!.goalId, revision: 0, tokensUsed: 4_000 })!;
  mm.pause("paused(user_requested)");
  state = mm.resume()!;
  assert.equal(state.tokensNow - state.tokensAtStart, 4_000);
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, tokensUsed: 6_000 })!;
  assert.equal(state.status, "budget_limited");
  rmSync(dir, { recursive: true, force: true });
});

test("#46: a turn without a verdict no longer resets the inconclusive streak; resume does", () => {
  const { m: mm, dir } = machine();
  mm.create("objective");
  const claim = (state: { goalId: string; revision: number }) =>
    mm.settleTurn({ goalId: state.goalId, revision: state.revision, completionClaim: {}, verifier: { verdict: "inconclusive" } })!;
  let state = claim(mm.get()!);
  assert.equal(state.inconclusiveStreak, 1);
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, madeProgress: true })!;
  assert.equal(state.inconclusiveStreak, 1, "plain turn-end settlement keeps the streak");
  state = claim(state);
  assert.equal(state.status, "paused");
  assert.equal(state.reason, "paused(verifier_inconclusive)");
  state = mm.resume()!;
  assert.equal(state.inconclusiveStreak, 0);
  // A decisive verdict resets it too.
  state = claim(state);
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, completionClaim: {}, verifier: { verdict: "not_met" } })!;
  assert.equal(state.inconclusiveStreak, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("turn cap → budget_limited(max_turns)", () => {
  const { m: mm, dir } = machine();
  mm.create("objective", { maxTurns: 3 });
  let state = mm.getActive()!;
  for (let i = 0; i < 2; i++) {
    state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, madeProgress: true })!;
  }
  assert.equal(state.status, "active");
  assert.equal(state.turn, 2);
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, madeProgress: true })!;
  assert.equal(state.status, "budget_limited");
  assert.equal(state.reason, "budget_limited(max_turns)");
  rmSync(dir, { recursive: true, force: true });
});

test("stall: false increments, true resets, undefined is neutral", () => {
  const { m: mm, dir } = machine();
  mm.create("objective", { stallCap: 3 });
  let state = mm.getActive()!;
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, madeProgress: false })!;
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision })!; // neutral
  assert.equal(state.noProgressStreak, 1);
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, madeProgress: true })!;
  assert.equal(state.noProgressStreak, 0);
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, madeProgress: false })!;
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, madeProgress: false })!;
  assert.equal(state.status, "active"); // 2/3 — not yet
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, madeProgress: false })!;
  assert.equal(state.status, "paused");
  assert.equal(state.reason, "paused(no_progress)");
  rmSync(dir, { recursive: true, force: true });
});

test("propose+verify: worker claim + verifier met completes; not_met feeds notMetStreak", () => {
  const { m: mm, dir } = machine();
  mm.create("objective");
  let state = mm.getActive()!;
  state = mm.settleTurn({
    goalId: state.goalId,
    revision: state.revision,
    completionClaim: { summary: "tests pass" },
    verifier: { verdict: "met" },
  })!;
  assert.equal(state.status, "complete");
  assert.equal(state.reason, "complete(verifier_met)");
  rmSync(dir, { recursive: true, force: true });

  // Rejected claim path.
  const second = machine();
  second.m.create("objective");
  let s2 = second.m.getActive()!;
  s2 = second.m.settleTurn({
    goalId: s2.goalId,
    revision: s2.revision,
    completionClaim: { summary: "done" },
    verifier: { verdict: "not_met", missing: ["test suite green"] },
  })!;
  assert.equal(s2.status, "active"); // not complete
  assert.equal(s2.notMetStreak, 1);
  rmSync(second.dir, { recursive: true, force: true });
});

test("worker claim without verifier never completes", () => {
  const { m: mm, dir } = machine();
  mm.create("objective");
  let state = mm.getActive()!;
  state = mm.settleTurn({
    goalId: state.goalId,
    revision: state.revision,
    completionClaim: { summary: "trust me" },
  })!;
  assert.equal(state.status, "active"); // proposal alone is not completion
  rmSync(dir, { recursive: true, force: true });
});

test("verifier impossible → blocked(verifier_impossible)", () => {
  const { m: mm, dir } = machine();
  mm.create("objective");
  let state = mm.getActive()!;
  state = mm.settleTurn({
    goalId: state.goalId,
    revision: state.revision,
    completionClaim: {},
    verifier: { verdict: "impossible" },
  })!;
  assert.equal(state.status, "blocked");
  assert.equal(state.reason, "blocked(verifier_impossible)");
  rmSync(dir, { recursive: true, force: true });
});

test("blocked needs 3 consecutive proposals; safety refusal is immediate", () => {
  const { m: mm, dir } = machine();
  mm.create("objective");
  let state = mm.getActive()!;
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, blockedProposal: true })!;
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, blockedProposal: true })!;
  assert.equal(state.status, "active"); // 2 of 3
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, blockedProposal: true })!;
  assert.equal(state.status, "blocked");
  assert.equal(state.reason, "blocked(threshold_3turns)");

  const other = machine();
  other.m.create("objective");
  let s2 = other.m.getActive()!;
  s2 = other.m.settleTurn({ goalId: s2.goalId, revision: s2.revision, safetyRefusal: true })!;
  assert.equal(s2.status, "blocked");
  assert.equal(s2.reason, "blocked(safety_policy)");
  rmSync(dir, { recursive: true, force: true });
  rmSync(other.dir, { recursive: true, force: true });
});

test("waiting is non-terminal; wake returns to active", () => {
  const { m: mm, dir } = machine();
  mm.create("objective");
  let state = mm.getActive()!;
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, waiting: true })!;
  assert.equal(state.status, "waiting");
  assert.equal(state.reason, "waiting(external_event)");
  const woken = mm.wakeWaiting();
  assert.equal(woken?.status, "active");
  rmSync(dir, { recursive: true, force: true });
});

test("pause/resume renew the lease and reset the blocked audit", () => {
  const { m: mm, dir } = machine();
  mm.create("objective");
  let state = mm.getActive()!;
  state = mm.settleTurn({ goalId: state.goalId, revision: state.revision, blockedProposal: true })!;
  const paused = mm.pause("paused(superseded)")!;
  assert.equal(paused.lease.generation, 1);
  const resumed = mm.resume()!;
  assert.equal(resumed.lease.generation, 2);
  assert.equal(resumed.blockedProposalStreak, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("crash recovery: restore reloads durable state", () => {
  const { m: mm, path, dir } = machine();
  mm.create("objective");
  mm.pause("paused(superseded)");
  const revived = new GoalMachine({ statePath: () => path });
  const restored = revived.restore();
  assert.equal(restored?.status, "paused");
  assert.equal(restored?.reason, "paused(superseded)");
  rmSync(dir, { recursive: true, force: true });
});

test("no_progress_after_completion_claim: five rejected claims park unconditionally", () => {
  const { m: mm, dir } = machine();
  mm.create("objective", { stallCap: 50, maxTurns: 50 });
  let state = mm.getActive()!;
  // Four rejected claims stay active regardless of the stall streak.
  for (let i = 0; i < 4; i++) {
    state = mm.settleTurn({
      goalId: state.goalId,
      revision: state.revision,
      completionClaim: { summary: "done" },
      verifier: { verdict: "not_met", missing: ["x"] },
      madeProgress: false,
    })!;
    assert.equal(state.status, "active", `claim ${i + 1}`);
  }
  assert.equal(state.notMetStreak, 4);
  state = mm.settleTurn({
    goalId: state.goalId,
    revision: state.revision,
    completionClaim: { summary: "done again" },
    verifier: { verdict: "not_met", missing: ["x"] },
    madeProgress: false,
  })!;
  assert.equal(state.status, "paused");
  assert.equal(state.reason, "paused(no_progress_after_completion_claim)");
  assert.equal(state.notMetStreak, 5);
  rmSync(dir, { recursive: true, force: true });
});

test("verifier_inconclusive: two consecutive weak verdicts pause", () => {
  const { m: mm, dir } = machine();
  mm.create("objective", { maxTurns: 50 });
  let state = mm.getActive()!;
  state = mm.settleTurn({
    goalId: state.goalId,
    revision: state.revision,
    completionClaim: { summary: "done" },
    verifier: { verdict: "inconclusive" },
  })!;
  assert.equal(state.status, "active");
  assert.equal(state.inconclusiveStreak, 1);
  state = mm.settleTurn({
    goalId: state.goalId,
    revision: state.revision,
    completionClaim: { summary: "done again" },
    verifier: { verdict: "inconclusive" },
  })!;
  assert.equal(state.status, "paused");
  assert.equal(state.reason, "paused(verifier_inconclusive)");
  rmSync(dir, { recursive: true, force: true });
});

test("verifier_unavailable: an evaluator that failed twice pauses immediately", () => {
  const { m: mm, dir } = machine();
  mm.create("objective", { maxTurns: 50 });
  let state = mm.getActive()!;
  state = mm.settleTurn({
    goalId: state.goalId,
    revision: state.revision,
    completionClaim: { summary: "done" },
    verifier: { verdict: "inconclusive" },
    verifierUnavailable: true,
  })!;
  assert.equal(state.status, "paused");
  assert.equal(state.reason, "paused(verifier_unavailable)");
  rmSync(dir, { recursive: true, force: true });
});

// ── UNI-283: durable pending continuation (Maka outbox) ─────────────────

test("pending continuation persists to goal.json without moving the CAS pair", () => {
  const { m: mm, path, dir } = machine();
  mm.create("objective");
  const before = mm.get()!;
  const recorded = mm.recordPendingContinuation(before.goalId, "next prompt")!;
  assert.equal(recorded.pendingContinuation?.text, "next prompt");
  assert.equal(recorded.pendingContinuation?.attempts, 0);
  assert.equal(recorded.pendingContinuation?.revision, before.revision);
  // Outbox metadata, not a transition: revision/updatedAt unchanged.
  assert.equal(recorded.revision, before.revision);
  assert.equal(recorded.updatedAt, before.updatedAt);
  // Durable: a fresh machine sees it.
  const revived = new GoalMachine({ statePath: () => path });
  assert.equal(revived.restore()?.pendingContinuation?.text, "next prompt");
  // Cleared once delivered.
  mm.clearPendingContinuation();
  assert.equal(mm.get()?.pendingContinuation, undefined);
  assert.equal(new GoalMachine({ statePath: () => path }).restore()?.pendingContinuation, undefined);
  rmSync(dir, { recursive: true, force: true });
});

test("pending continuation: any transition drops it; wrong goal / terminal goal refuse it", () => {
  const { m: mm, dir } = machine();
  mm.create("objective");
  let goal = mm.get()!;
  assert.equal(mm.recordPendingContinuation("other-goal", "x"), undefined);
  mm.recordPendingContinuation(goal.goalId, "stale soon");
  goal = mm.settleTurn({ goalId: goal.goalId, revision: goal.revision, madeProgress: true })!;
  assert.equal(goal.pendingContinuation, undefined, "a settlement invalidates the old prompt");
  mm.recordPendingContinuation(goal.goalId, "again");
  mm.clear();
  assert.equal(mm.get()?.pendingContinuation, undefined);
  assert.equal(mm.recordPendingContinuation(goal.goalId, "after terminal"), undefined);
  rmSync(dir, { recursive: true, force: true });
});

test("pause accepts a waiting goal (recovery_exhausted pauses either drivable state)", () => {
  const { m: mm, dir } = machine();
  mm.create("objective");
  let goal = mm.get()!;
  goal = mm.settleTurn({ goalId: goal.goalId, revision: goal.revision, waiting: true })!;
  assert.equal(goal.status, "waiting");
  const paused = mm.pause("paused(recovery_exhausted)");
  assert.equal(paused?.status, "paused");
  assert.equal(paused?.reason, "paused(recovery_exhausted)");
  rmSync(dir, { recursive: true, force: true });
});
