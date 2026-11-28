/**
 * Goal state machine — the mcode spine with Maka's settlement arithmetic.
 *
 * Statuses: active | waiting | paused | complete | blocked | budget_limited |
 * usage_limited. Waiting is non-terminal (external event); everything after
 * paused-in-the-taxonomy below that is not listed as terminal is recoverable
 * via resume (lease renewed) except complete.
 *
 * Settlement rules per turn (design §3, study §3/§6):
 *   - token budget: each settlement adds the turn's own usage (`tokensUsed`,
 *     per run, never a cumulative counter) and side calls (verifier,
 *     progress estimate) add theirs via recordSideUsage. The turn the goal was
 *     created in never settles, so it is not counted — "the budget bounds
 *     what the goal drives, not the turn it was born beside" (Maka). Usage is
 *     recorded on every settlement, terminal ones included (#45)
 *   - turn cap: turn + 1 >= maxTurns → budget_limited(max_turns)
 *   - stall: madeProgress=true resets the streak; false increments toward
 *     stallCap → paused(no_progress); undefined is NEUTRAL (verifier failure
 *     can neither fake progress nor trip the stall detector)
 *   - worker completion proposals never complete directly: only verifier met
 *     or user request does (propose + verify). A rejected claim counts as
 *     no-progress for that turn (unless the turn changed files) and feeds
 *     notMetStreak.
 *   - blocked requires 3 consecutive blocked proposals (mcode threshold);
 *     safety/policy refusals are immediate
 *   - every settlement carries {goalId, revision} — CAS; stale settlements
 *     are silently ignored
 */

import { createHash, randomUUID } from "node:crypto";
import { tryRead, writeJson, ensureDir } from "@pi-unipi/core";

export const GOAL_STATUSES = [
  "active",
  "waiting",
  "paused",
  "complete",
  "blocked",
  "budget_limited",
  "usage_limited",
] as const;

export type GoalStatus = (typeof GOAL_STATUSES)[number];

export const TERMINAL_GOAL_STATUSES: ReadonlySet<GoalStatus> = new Set([
  "complete",
  "blocked",
  "budget_limited",
  "usage_limited",
]);

/**
 * Reason taxonomy (mcode's 25 collapsed to v1 scope: no main_turn/active_time
 * budgets, verifier failure variants collapsed to verifier_unavailable).
 */
export const GOAL_STATUS_REASONS = [
  "complete(verifier_met)",
  "complete(user_requested)",
  "paused(user_requested)",
  "paused(superseded)",
  "paused(verifier_unavailable)",
  "paused(verifier_inconclusive)",
  "paused(no_progress)",
  "paused(no_progress_after_completion_claim)",
  "paused(recovery_exhausted)",
  "blocked(threshold_3turns)",
  "blocked(safety_policy)",
  "blocked(verifier_impossible)",
  "waiting(external_event)",
  "budget_limited(token)",
  "budget_limited(max_turns)",
  "usage_limited(provider_quota)",
  "usage_limited(rate_limit)",
] as const;

export type GoalStatusReason = (typeof GOAL_STATUS_REASONS)[number];

export const DEFAULT_MAX_TURNS = 50;
export const DEFAULT_STALL_CAP = 8;
export const MAX_TURNS_CEILING = 200;
export const STALL_CAP_CEILING = 50;
export const TOKEN_BUDGET_MINIMUM = 1_000;
export const BLOCKED_PROPOSAL_THRESHOLD = 3;
/** mcode: a verifier that keeps saying not_met this many times after claims parks the goal. */
export const NOT_MET_STREAK_CAP = 5;
/** Consecutive inconclusive verdicts before the goal pauses for a human call. */
export const INCONCLUSIVE_STREAK_CAP = 2;

export const GOAL_CONDITION_LIMIT = { codeUnits: 500, utf8Bytes: 1_500 } as const;
/** Bound on a durable pending-continuation prompt (Maka GOAL_PENDING_PROMPT_TEXT_LIMIT analogue). */
export const PENDING_CONTINUATION_TEXT_LIMIT = 16_000;

/**
 * Durable continuation outbox entry (Maka `GoalPendingContinuation`): the
 * next goal-driving prompt, written to goal.json BEFORE it is handed to the
 * nudge stash / sendNow, cleared once the turn it starts begins. A restart
 * that finds one re-delivers it (bounded by `attempts`).
 */
export interface GoalPendingContinuation {
  readonly text: string;
  /** Goal revision the prompt was rendered against (checkpoint). */
  readonly revision: number;
  /** Restart re-deliveries already attempted for this prompt. */
  readonly attempts: number;
  readonly recordedAt: string;
}

export interface GoalLease {
  readonly goalId: string;
  readonly generation: number;
}

export type VerifierVerdict = "met" | "not_met" | "impossible" | "inconclusive";

export interface GoalState {
  readonly goalId: string;
  readonly objective: string;
  readonly objectiveDigest: string;
  readonly status: GoalStatus;
  readonly reason?: GoalStatusReason;
  readonly tokenBudget: number | null;
  /** True until the first settlement or side call records usage. */
  readonly tokensBaselinePending: boolean;
  /** True when the current tokens figure was estimated (no provider usage). */
  readonly tokensEstimated?: boolean;
  readonly tokensAtStart: number;
  readonly tokensNow: number;
  readonly turn: number;
  readonly maxTurns: number;
  readonly noProgressStreak: number;
  readonly stallCap: number;
  /** Consecutive verifier not_met verdicts on completion claims. */
  readonly notMetStreak: number;
  /** Consecutive inconclusive verdicts (weak evidence — neither met nor not_met). */
  readonly inconclusiveStreak: number;
  /** Consecutive blocked proposals (blocked needs 3 in a row). */
  readonly blockedProposalStreak: number;
  readonly lease: GoalLease;
  readonly revision: number;
  readonly updatedAt: string;
  /** Kickoff contract delivered for this goal (once, cache-stable). */
  readonly kickoffDelivered?: boolean;
  /** Revision at which the budget wrap-up turn was delivered (once). */
  readonly wrapUpDeliveredRevision?: number;
  /** Undelivered next prompt (crash recovery outbox); see GoalPendingContinuation. */
  readonly pendingContinuation?: GoalPendingContinuation;
}

export interface GoalSettlement {
  readonly goalId: string;
  readonly revision: number;
  /** Worker proposed completion this turn (verify before settling met). */
  readonly completionClaim?: { readonly summary?: string };
  /** Verifier outcome for this turn's claim, when verification ran. */
  readonly verifier?: {
    readonly verdict: VerifierVerdict;
    readonly missing?: readonly string[];
  };
  /** Host-side judge of progress; undefined = neutral (evaluator failure). */
  readonly madeProgress?: boolean;
  readonly waiting?: boolean;
  /** Tokens this turn used (per run, not cumulative); added to the goal's total. */
  readonly tokensUsed?: number;
  /** Worker proposed blocked this turn (non-safety). */
  readonly blockedProposal?: boolean;
  /** Safety/policy refusal — immediately terminal. */
  readonly safetyRefusal?: boolean;
  /** The evaluator itself failed twice (error/timeout/unparseable) — pause, don't guess. */
  readonly verifierUnavailable?: boolean;
  /** tokensUsed was estimated from message sizes, not read from provider usage. */
  readonly tokensEstimated?: boolean;
}

export interface GoalCreateOptions {
  readonly tokenBudget?: number | null;
  readonly maxTurns?: number;
  readonly stallCap?: number;
}

export interface GoalMachineDeps {
  statePath(): string;
  now?(): number;
  onChange?(state: GoalState, previous: GoalStatus | undefined): void;
}

export function digestObjective(objective: string): string {
  return createHash("sha256").update(objective).digest("hex");
}

export function isConditionWithinLimit(value: string): boolean {
  return (
    value.length <= GOAL_CONDITION_LIMIT.codeUnits &&
    Buffer.byteLength(value, "utf8") <= GOAL_CONDITION_LIMIT.utf8Bytes
  );
}

interface StoredState {
  version: number;
  goal: GoalState | null;
}

export class GoalMachine {
  private goal: GoalState | null = null;
  private lastTimestamp = 0;
  private readonly deps: GoalMachineDeps;

  constructor(deps: GoalMachineDeps) {
    this.deps = deps;
  }

  /**
   * Monotonic ISO timestamp: two transitions within one wall-clock
   * millisecond must still differ, or the model-facing CAS pair
   * (expected_updated_at) cannot distinguish them.
   */
  private nowIso(): string {
    const now = this.deps.now?.() ?? Date.now();
    const monotonic = Math.max(now, this.lastTimestamp + 1);
    this.lastTimestamp = monotonic;
    return new Date(monotonic).toISOString();
  }

  // ── reads ────────────────────────────────────────────────────────────

  get(): GoalState | null {
    return this.goal;
  }

  getActive(): GoalState | null {
    const goal = this.goal;
    return goal && !TERMINAL_GOAL_STATUSES.has(goal.status) ? goal : null;
  }

  restore(): GoalState | null {
    const raw = tryRead(this.deps.statePath());
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as StoredState;
      if (parsed?.version === 1 && parsed.goal) {
        this.goal = parsed.goal;
      }
    } catch {
      // Corrupt state = absent (repair, don't resurrect).
    }
    return this.goal;
  }

  // ── lifecycle ────────────────────────────────────────────────────────

  create(objective: string, options: GoalCreateOptions = {}):
    | { kind: "created"; goal: GoalState }
    | { kind: "unfinished"; goal: GoalState } {
    const trimmed = objective.trim();
    if (!trimmed || !isConditionWithinLimit(trimmed)) {
      throw new RangeError("Goal objective exceeds its shared text limit");
    }
    const existing = this.goal;
    if (existing && !TERMINAL_GOAL_STATUSES.has(existing.status)) {
      return { kind: "unfinished", goal: existing };
    }
    const now = this.nowIso();
    const goalId = randomUUID();
    const goal: GoalState = Object.freeze({
      goalId,
      objective: trimmed,
      objectiveDigest: digestObjective(trimmed),
      status: "active",
      tokenBudget: options.tokenBudget ?? null,
      tokensBaselinePending: true,
      tokensAtStart: 0,
      tokensNow: 0,
      tokensEstimated: false,
      turn: 0,
      maxTurns: Math.min(options.maxTurns ?? DEFAULT_MAX_TURNS, MAX_TURNS_CEILING),
      noProgressStreak: 0,
      stallCap: Math.min(options.stallCap ?? DEFAULT_STALL_CAP, STALL_CAP_CEILING),
      notMetStreak: 0,
      inconclusiveStreak: 0,
      blockedProposalStreak: 0,
      lease: Object.freeze({ goalId, generation: 0 }),
      revision: 0,
      updatedAt: now,
    });
    this.goal = goal;
    this.commit(goal, undefined);
    return { kind: "created", goal };
  }

  pause(reason: Extract<GoalStatusReason, `paused${string}`>): GoalState | undefined {
    const goal = this.goal;
    // A waiting goal (external event) is just as drivable as an active one:
    // pausing it stops the wake timer from re-driving it.
    if (!goal || (goal.status !== "active" && goal.status !== "waiting")) return undefined;
    const next = this.withGoal(goal, { status: "paused", reason, lease: renew(goal.lease) });
    this.goal = next;
    this.commit(next, goal.status);
    return next;
  }

  resume(): GoalState | undefined {
    const goal = this.goal;
    if (!goal || goal.status !== "paused") return undefined;
    const next = this.withGoal(goal, {
      status: "active",
      lease: renew(goal.lease),
      // mcode: a resumed run gets a fresh blocked audit (and a fresh
      // inconclusive streak: the human looked at it).
      blockedProposalStreak: 0,
      inconclusiveStreak: 0,
    });
    this.goal = next;
    this.commit(next, goal.status);
    return next;
  }

  wakeWaiting(): GoalState | undefined {
    const goal = this.goal;
    if (!goal || goal.status !== "waiting") return undefined;
    const next = this.withGoal(goal, { status: "active" });
    this.goal = next;
    this.commit(next, goal.status);
    return next;
  }

  clear(): GoalState | undefined {
    const goal = this.goal;
    if (!goal || TERMINAL_GOAL_STATUSES.has(goal.status)) return undefined;
    const next = this.withGoal(goal, { status: "complete", reason: "complete(user_requested)", lease: renew(goal.lease) });
    this.goal = next;
    this.commit(next, goal.status);
    return next;
  }

  /** Budget mutation after the tool layer CAS-checked get_goal freshness. */
  setTokenBudget(budget: number | null): GoalState | undefined {
    const goal = this.goal;
    if (!goal) return undefined;
    const next = this.withGoal(goal, { tokenBudget: budget });
    this.goal = next;
    this.commit(next, goal.status);
    return next;
  }

  markKickoffDelivered(goalId: string): GoalState | undefined {
    const goal = this.goal;
    if (!goal || goal.goalId !== goalId || goal.kickoffDelivered) return goal ?? undefined;
    const next = this.withGoal(goal, { kickoffDelivered: true });
    this.goal = next;
    this.commit(next, goal.status);
    return next;
  }

  isWrapUpDelivered(goal: GoalState): boolean {
    return goal.wrapUpDeliveredRevision !== undefined;
  }

  markWrapUpDelivered(goalId: string, revision: number): GoalState | undefined {
    const goal = this.goal;
    if (!goal || goal.goalId !== goalId) return undefined;
    const next = this.withGoal(goal, { wrapUpDeliveredRevision: revision });
    this.goal = next;
    this.commit(next, goal.status);
    return next;
  }

  // ── pending continuation (durable outbox) ───────────────────────────

  /**
   * Persist the next prompt BEFORE delivery. Outbox metadata, not a goal
   * transition: the revision/updatedAt CAS pair is untouched (Maka records
   * it beside the goal record, at the same revision). Any later transition
   * (withGoal) drops it — a settled/paused/resumed goal renders a new one.
   */
  recordPendingContinuation(goalId: string, text: string, attempts = 0): GoalState | undefined {
    const goal = this.goal;
    if (!goal || goal.goalId !== goalId) return undefined;
    if (goal.status !== "active" && goal.status !== "waiting") return undefined;
    const next: GoalState = Object.freeze({
      ...goal,
      pendingContinuation: Object.freeze({
        text: text.length > PENDING_CONTINUATION_TEXT_LIMIT ? text.slice(0, PENDING_CONTINUATION_TEXT_LIMIT) : text,
        revision: goal.revision,
        attempts: Math.max(0, attempts),
        recordedAt: new Date(this.deps.now?.() ?? Date.now()).toISOString(),
      }),
    });
    this.goal = next;
    this.persist(next);
    return next;
  }

  /** The prompt was delivered / its turn began: drop the outbox entry. */
  clearPendingContinuation(): GoalState | undefined {
    const goal = this.goal;
    if (!goal || goal.pendingContinuation === undefined) return undefined;
    const { pendingContinuation: _dropped, ...rest } = goal;
    const next: GoalState = Object.freeze(rest);
    this.goal = next;
    this.persist(next);
    return next;
  }

  /**
   * Usage of a side call made for the goal (verifier, progress estimate).
   * Bookkeeping, not a transition: the revision/updatedAt CAS pair is
   * untouched, so a settlement already in flight (verify → settle) still
   * lands. The budget is enforced at the next settlement.
   */
  recordSideUsage(tokens: number): GoalState | undefined {
    const goal = this.goal;
    if (!goal || TERMINAL_GOAL_STATUSES.has(goal.status) || !(tokens > 0)) return undefined;
    const next: GoalState = Object.freeze({ ...goal, ...addUsage(goal, tokens) });
    this.goal = next;
    this.persist(next);
    return next;
  }

  // ── settlement ───────────────────────────────────────────────────────

  settleTurn(input: GoalSettlement): GoalState | undefined {
    const goal = this.goal;
    if (!goal) return undefined;
    // CAS: stale settlements are silently ignored.
    if (goal.goalId !== input.goalId || goal.revision !== input.revision) return undefined;
    if (goal.status !== "active" && goal.status !== "waiting") return undefined;

    let status: GoalStatus = goal.status;
    let reason: GoalStatusReason | undefined = goal.reason;
    // Token accounting first: every outcome below (met included) records it.
    const tokens: Partial<GoalState> = {
      ...(input.tokensUsed !== undefined ? addUsage(goal, input.tokensUsed) : {}),
      ...(input.tokensEstimated !== undefined ? { tokensEstimated: input.tokensEstimated } : {}),
    };
    let turn = goal.turn;
    let noProgressStreak = goal.noProgressStreak;
    let notMetStreak = goal.notMetStreak;
    let inconclusiveStreak = goal.inconclusiveStreak ?? 0;
    let blockedProposalStreak = goal.blockedProposalStreak;

    // 1. Verification of a completion claim decides completion.
    if (input.completionClaim && input.verifier) {
      // 1a. The evaluator itself failed twice in this settlement: pause — an
      // unproven verdict must never advance (or stall) the goal.
      if (input.verifierUnavailable) {
        const next = this.withGoal(goal, {
          ...tokens,
          status: "paused",
          reason: "paused(verifier_unavailable)",
          inconclusiveStreak: 0,
        });
        this.goal = next;
        this.commit(next, goal.status);
        return next;
      }
      if (input.verifier.verdict === "met") {
        const next = this.withGoal(goal, { ...tokens, status: "complete", reason: "complete(verifier_met)", inconclusiveStreak: 0 });
        this.goal = next;
        this.commit(next, goal.status);
        return next;
      }
      if (input.verifier.verdict === "impossible") {
        const next = this.withGoal(goal, { ...tokens, status: "blocked", reason: "blocked(verifier_impossible)", inconclusiveStreak: 0 });
        this.goal = next;
        this.commit(next, goal.status);
        return next;
      }
      // not_met: the claim failed. Count it; the cap parks unconditionally.
      if (input.verifier.verdict === "not_met") {
        notMetStreak = notMetStreak + 1;
        inconclusiveStreak = 0;
        if (notMetStreak >= NOT_MET_STREAK_CAP) {
          const next = this.withGoal(goal, {
            ...tokens,
            status: "paused",
            reason: "paused(no_progress_after_completion_claim)",
            notMetStreak,
            inconclusiveStreak,
          });
          this.goal = next;
          this.commit(next, goal.status);
          return next;
        }
      }
      // inconclusive: evidence too weak either way; twice in a row = human call.
      if (input.verifier.verdict === "inconclusive") {
        inconclusiveStreak = inconclusiveStreak + 1;
        if (inconclusiveStreak >= INCONCLUSIVE_STREAK_CAP) {
          const next = this.withGoal(goal, {
            ...tokens,
            status: "paused",
            reason: "paused(verifier_inconclusive)",
            inconclusiveStreak,
          });
          this.goal = next;
          this.commit(next, goal.status);
          return next;
        }
      }
    }
    // A turn without a verdict leaves inconclusiveStreak alone (#46): only a
    // decisive verdict or a resume resets it, so repeated weak-evidence claims
    // with work in between (ralph_done, then the turn-end settlement) still
    // reach the human-call pause.

    // 2. Safety refusal is immediately terminal.
    if (input.safetyRefusal) {
      const next = this.withGoal(goal, { ...tokens, status: "blocked", reason: "blocked(safety_policy)" });
      this.goal = next;
      this.commit(next, goal.status);
      return next;
    }

    // 3. Blocked audit: 3 consecutive non-safety proposals.
    if (input.blockedProposal) {
      blockedProposalStreak += 1;
      if (blockedProposalStreak >= BLOCKED_PROPOSAL_THRESHOLD) {
        const next = this.withGoal(goal, { ...tokens, status: "blocked", reason: "blocked(threshold_3turns)", blockedProposalStreak });
        this.goal = next;
        this.commit(next, goal.status);
        return next;
      }
    } else {
      blockedProposalStreak = 0;
    }

    // 4. Token budget (turn usage + side calls recorded since the last turn).
    const tokensAtStart = tokens.tokensAtStart ?? goal.tokensAtStart;
    const tokensNow = tokens.tokensNow ?? goal.tokensNow;
    const baselinePending = tokens.tokensBaselinePending ?? goal.tokensBaselinePending;
    if (goal.tokenBudget !== null && !baselinePending && tokensNow - tokensAtStart >= goal.tokenBudget) {
      const next = this.withGoal(goal, { ...tokens, status: "budget_limited", reason: "budget_limited(token)" });
      this.goal = next;
      this.commit(next, goal.status);
      return next;
    }

    // 5. Turn cap.
    turn += 1;
    if (turn >= goal.maxTurns) {
      const next = this.withGoal(goal, { ...tokens, status: "budget_limited", reason: "budget_limited(max_turns)", turn });
      this.goal = next;
      this.commit(next, goal.status);
      return next;
    }

    // 6. Stall accounting (undefined = neutral).
    if (input.madeProgress !== undefined) {
      if (input.madeProgress) {
        noProgressStreak = 0;
      } else {
        noProgressStreak += 1;
        if (noProgressStreak >= goal.stallCap) {
          const next = this.withGoal(goal, {
            ...tokens,
            status: "paused",
            reason: "paused(no_progress)",
            turn,
            noProgressStreak,
            notMetStreak,
            blockedProposalStreak,
          });
          this.goal = next;
          this.commit(next, goal.status);
          return next;
        }
      }
    }

    // 7. Waiting.
    if (input.waiting) {
      status = "waiting";
      reason = "waiting(external_event)";
    } else if (status === "waiting") {
      status = "active";
      reason = undefined;
    }

    const next = this.withGoal(goal, {
      ...tokens,
      status,
      ...(reason !== undefined ? { reason } : { reason: undefined }),
      turn,
      noProgressStreak,
      notMetStreak,
      inconclusiveStreak,
      blockedProposalStreak,
    });
    this.goal = next;
    this.commit(next, goal.status);
    return next;
  }

  // ── internals ────────────────────────────────────────────────────────

  private withGoal(goal: GoalState, patch: Partial<GoalState>): GoalState {
    // Every transition invalidates the outbox: the pending prompt was rendered
    // against the previous revision (Maka keeps it only at the same revision).
    const { pendingContinuation: _stale, ...base } = goal;
    return Object.freeze({
      ...base,
      ...patch,
      revision: goal.revision + 1,
      updatedAt: this.nowIso(),
    });
  }

  private persist(goal: GoalState): void {
    const path = this.deps.statePath();
    ensureDir(path);
    writeJson(path, { version: 1, goal } satisfies StoredState);
  }

  private commit(goal: GoalState, previous: GoalStatus | undefined): void {
    this.persist(goal);
    this.deps.onChange?.(goal, previous);
  }
}

/**
 * Add usage to the goal's running total. The first recording drops the
 * baseline-pending flag; tokensAtStart stays where it was (0 for new goals,
 * the old absolute baseline for goals persisted before #45), so
 * `tokensNow - tokensAtStart` is always the goal's usage.
 */
function addUsage(
  goal: GoalState,
  tokens: number,
): Pick<GoalState, "tokensAtStart" | "tokensNow" | "tokensBaselinePending"> {
  const base = goal.tokensBaselinePending ? goal.tokensNow : goal.tokensAtStart;
  return {
    tokensAtStart: base,
    tokensNow: goal.tokensNow + Math.max(0, tokens),
    tokensBaselinePending: false,
  };
}

function renew(lease: GoalLease): GoalLease {
  return Object.freeze({ goalId: lease.goalId, generation: lease.generation + 1 });
}
