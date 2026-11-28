/**
 * Ralph loop re-hosted on the long-horizon coordinator.
 *
 * Design (docs/long-horizon-design.md §4): ralph = goal mode where the
 * objective is checklist-shaped. The task-file methodology survives intact
 * (<ralphDir>/<name>.md, iteration cadence, reflection); what changes is
 * the engine underneath — GoalMachine brings the turn cap, token budget,
 * stall semantics, verification, and durable state for free.
 *
 *   start()          write task file + state, create the goal, activate the
 *                    ralph-loop owner, deliver iteration 1
 *   onRalphDone()    lease-guarded iteration yield: settle the turn, deliver
 *                    the next iteration (or propose completion when every
 *                    item is checked → verifier judges the file)
 *
 * Task-file format is the same markdown the old package used, so existing
 * loops migrate by pointing at their files.
 *
 * The task file lives under `deps.ralphDir()` (index.ts: the workspace state
 * dir, ~/.unipi/workspace/<id>/state/long-horizon/ralph/) — every
 * model-facing path is rendered from taskFilePath(), never a hard-coded
 * `.unipi/ralph/` (UNI-283).
 */

import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { ensureDir, tryRead, writeJson } from "@pi-unipi/core";
import type { GoalMachine, GoalState } from "./goal-state.js";
import type { OwnerCoordinator } from "../owner.js";
import {
  assembleEvidenceBrief,
  verifyCompletion,
  type EvidenceBriefInput,
  type VerificationVerdict,
  type VerifierDeps,
} from "./verifier.js";

/** What the loop did, for the completion verifier (runtime wiring supplies it). */
export type RalphEvidence = Pick<EvidenceBriefInput, "changedFiles" | "commands" | "recentTail">;

/** Legacy in-repo location (v2). Model-facing text uses RalphLoop.taskFilePath(). */
export const RALPH_DIR = ".unipi/ralph";
export const RALPH_COMPLETE_MARKER = "<promise>COMPLETE</promise>";

export interface LoopFileState {
  readonly version: number;
  readonly loopId: string;
  readonly name: string;
  readonly taskFile: string;
  readonly iteration: number;
  readonly maxIterations: number;
  readonly itemsPerIteration: number;
  readonly reflectEvery: number;
  readonly status: "active" | "paused" | "complete";
  readonly goalId: string;
  readonly startedAt: string;
}

export interface RalphStartOptions {
  readonly maxIterations?: number;
  readonly itemsPerIteration?: number;
  readonly reflectEvery?: number;
  readonly tokenBudget?: number | null;
}

export interface ChecklistItem {
  readonly text: string;
  readonly checked: boolean;
  readonly line: number;
}

/** Parse markdown checkboxes; headings separate phases (kept verbatim in output). */
export function parseChecklist(markdown: string): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  const lines = markdown.split("\n");
  lines.forEach((line, index) => {
    const match = line.match(/^\s*[-*]\s+\[( |x|X)\]\s*(.*)$/);
    if (match) {
      items.push({ checked: match[1].toLowerCase() === "x", text: match[2].trim(), line: index });
    }
  });
  return items;
}

export function nextUnchecked(items: readonly ChecklistItem[], count: number): ChecklistItem[] {
  const pending = items.filter((item) => !item.checked);
  return count > 0 ? pending.slice(0, count) : pending;
}

export const DEFAULT_REFLECT_INSTRUCTIONS = `REFLECTION CHECKPOINT

Pause and reflect on your progress:
1. What has been accomplished so far?
2. What's working well?
3. What's not working or blocking progress?
4. Should the approach be adjusted?
5. What are the next priorities?

Update the task file with your reflection, then continue working.`;

export interface RalphLoopDeps {
  readonly machine: GoalMachine;
  readonly owner: OwnerCoordinator;
  /** Resolve the ralph dir (usually ctx.cwd-based). */
  ralphDir(): string;
  /** Lands in the arbiter's nudge stash; the first prompt is the kickoff contract. */
  send(message: string, kind?: "kickoff"): void;
  now?(): number;
  /** Footer/info-screen events (loop_start / iteration_done / loop_end). */
  onEvent?(event: RalphEvent): void;
}

export type RalphEvent =
  | { type: "loop_start"; name: string; iteration: number; total: number }
  | { type: "iteration_done"; name: string; iteration: number; remaining: number }
  | { type: "loop_end"; name: string; reason: string; iterations: number };

export class RalphLoop {
  private state: LoopFileState | null = null;
  private evaluateOverride?: VerifierDeps["evaluate"];
  private evidence?: () => RalphEvidence;
  /** Checked items at the last ralph_done (progress = this grew); unknown after a restart. */
  private lastChecked?: number;
  private readonly deps: RalphLoopDeps;

  constructor(deps: RalphLoopDeps) {
    this.deps = deps;
  }

  /** Late-bound verifier (runtime wiring resolves the model per session). */
  setEvaluate(evaluate: VerifierDeps["evaluate"]): void {
    this.evaluateOverride = evaluate;
  }

  /** Late-bound evidence provider (runtime wiring: the loop's files, commands, tool results). */
  setEvidence(evidence: () => RalphEvidence): void {
    this.evidence = evidence;
  }

  /** Checked/total/next summary for the loop_status tool and footer. */
  progressSummary(): { checked: number; total: number; next: string[] } {
    const state = this.state;
    if (!state) return { checked: 0, total: 0, next: [] };
    const items = parseChecklist(tryRead(this.taskPath(state.name)) ?? "");
    const checked = items.filter((item) => item.checked).length;
    return {
      checked,
      total: items.length,
      next: nextUnchecked(items, state.itemsPerIteration).map((item) => item.text),
    };
  }

  /** The task file's checklist rows (UNI-222 progress view). */
  checklist(): ChecklistItem[] {
    const state = this.state;
    if (!state) return [];
    return parseChecklist(tryRead(this.taskPath(state.name)) ?? "");
  }

  private dir(): string {
    return this.deps.ralphDir();
  }

  private statePath(name: string): string {
    return `${this.dir()}/${sanitize(name)}.state.json`;
  }

  private taskPath(name: string): string {
    return `${this.dir()}/${sanitize(name)}.md`;
  }

  /** Absolute task-file path for a loop name — the single source of truth
   *  for every model-facing mention of the file (prompts, tools, objective). */
  taskFilePath(name: string): string {
    return this.taskPath(name);
  }

  /** Absolute directory holding the task files (model/user-facing text). */
  taskDirPath(): string {
    return this.dir();
  }

  get(): LoopFileState | null {
    return this.state;
  }

  restore(name: string): LoopFileState | null {
    this.lastChecked = undefined;
    const raw = tryRead(this.statePath(name));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as LoopFileState;
      if (parsed?.version === 1) this.state = parsed;
    } catch {
      // corrupt = absent
    }
    return this.state;
  }

  /**
   * session_start recovery (UNI-283): reload the loop the owner coordinator
   * names (an active or parked `ralph-loop` owner — its label is the loop
   * name) and reconcile the three durable states. Call AFTER owner.restore()
   * and machine.restore().
   *
   *   no ralph owner            → no loop (state cleared)
   *   loop file missing/corrupt,
   *   loop already complete, or
   *   goal missing/terminal/not
   *   the loop's goal           → orphaned owner: finished (active) or
   *                               cleared (parked) so it can't wedge the slot
   *   otherwise                 → restored; ralph_done works again
   */
  restoreFromOwner():
    | { kind: "none" }
    | { kind: "restored"; state: LoopFileState }
    | { kind: "orphaned"; reason: string } {
    this.state = null;
    const owner = this.deps.owner;
    const active = owner.getActive();
    const parked = owner.getParked();
    const ralphOwner = active?.kind === "ralph-loop" ? active : parked?.kind === "ralph-loop" ? parked : undefined;
    if (!ralphOwner) return { kind: "none" };
    const restored = this.restore(ralphOwner.label);
    const goal = this.deps.machine.get();
    let reason: string | undefined;
    if (!restored) reason = "loop state missing";
    else if (restored.status === "complete") reason = "loop already complete";
    else if (!goal || goal.goalId !== restored.goalId) reason = "loop goal missing";
    else if (goal.status === "complete" || goal.status === "blocked" || goal.status === "budget_limited" || goal.status === "usage_limited") {
      reason = `loop goal ${goal.status}`;
    }
    if (reason === undefined && restored) return { kind: "restored", state: restored };
    this.state = null;
    const why = reason ?? "inconsistent";
    const terminal = `stopped(ralph_${why.replace(/\s+/g, "_")})`;
    if (ralphOwner === active) owner.finish(terminal);
    else owner.clearParked();
    return { kind: "orphaned", reason: why };
  }

  /**
   * Start a loop. Rejects while another owner is active (one automation
   * owner) or while an unfinished goal exists in the machine.
   */
  start(
    name: string,
    taskContent: string,
    options: RalphStartOptions = {},
  ): { ok: true; state: LoopFileState; firstPrompt: string } | { ok: false; reason: string } {
    if (this.deps.owner.getActive()) {
      return {
        ok: false,
        reason: `session is owned by a ${this.deps.owner.getActive()?.kind} owner — finish or suspend it first`,
      };
    }
    const items = parseChecklist(taskContent);
    if (items.length === 0) {
      return { ok: false, reason: "task content has no checklist items (`- [ ]`)" };
    }

    const taskFile = `${sanitize(name)}.md`;
    const goal = this.deps.machine.create(`Complete every checklist item in ${this.taskPath(name)}`, {
      ...(options.maxIterations !== undefined ? { maxTurns: options.maxIterations } : {}),
      ...(options.tokenBudget !== undefined && options.tokenBudget !== null
        ? { tokenBudget: options.tokenBudget }
        : {}),
    });
    if (goal.kind === "unfinished") {
      return { ok: false, reason: `unfinished goal exists (${goal.goal.status}) — clear or complete it first` };
    }

    ensureDir(this.taskPath(name));
    writeFileSync(this.taskPath(name), taskContent, "utf-8");

    const now = new Date(this.deps.now?.() ?? Date.now()).toISOString();
    const state: LoopFileState = {
      version: 1,
      loopId: randomUUID(),
      name: sanitize(name),
      taskFile,
      iteration: 1,
      maxIterations: options.maxIterations ?? 0,
      itemsPerIteration: options.itemsPerIteration ?? 2,
      reflectEvery: options.reflectEvery ?? 5,
      status: "active",
      goalId: goal.goal.goalId,
      startedAt: now,
    };
    this.state = state;
    this.lastChecked = items.filter((item) => item.checked).length;
    writeJson(this.statePath(name), state);

    this.deps.owner.activate("ralph-loop", name);
    const itemsTotal = parseChecklist(taskContent).length;
    this.deps.onEvent?.({ type: "loop_start", name: state.name, iteration: 1, total: itemsTotal });
    const firstPrompt = this.buildIterationPrompt(state, false);
    this.persistPending(state.goalId, firstPrompt);
    this.deps.send(firstPrompt, "kickoff");
    return { ok: true, state, firstPrompt };
  }

  /** Lease-guarded iteration yield (the ralph_done tool's engine). */
  onRalphDone(): { ok: true; prompt?: string; completionClaim?: boolean } | { ok: false; reason: string } {
    const state = this.state;
    if (!state) return { ok: false, reason: "no active loop" };
    const owner = this.deps.owner.getActive();
    if (!owner || owner.kind !== "ralph-loop") {
      return { ok: false, reason: "ralph is not the active owner (suspended?)" };
    }

    const markdown = tryRead(this.taskPath(state.name)) ?? "";
    const items = parseChecklist(markdown);
    const remaining = items.filter((item) => !item.checked).length;
    const checked = items.length - remaining;
    // Progress = more items checked than at the last ralph_done (#46); a
    // repeated ralph_done with nothing new is no progress. Unknown after a
    // restart → neutral.
    const madeProgress = this.lastChecked === undefined ? undefined : checked > this.lastChecked;
    this.lastChecked = checked;

    if (remaining === 0) {
      // All items checked → completion claim; verifyCompletion settles the
      // turn with the verdict (settling here too would reset its streaks).
      this.deps.onEvent?.({ type: "iteration_done", name: state.name, iteration: state.iteration, remaining: 0 });
      return { ok: true, completionClaim: true };
    }

    const goal = this.deps.machine.getActive();
    if (goal) {
      const settled = this.deps.machine.settleTurn({
        goalId: goal.goalId,
        revision: goal.revision,
        ...(madeProgress !== undefined ? { madeProgress } : {}),
      });
      const stopped = this.stopIfSettledOut(settled);
      if (stopped) return { ok: false, reason: stopped };
    }

    const next = { ...state, iteration: state.iteration + 1 };
    this.state = next;
    writeJson(this.statePath(next.name), next);
    this.deps.onEvent?.({ type: "iteration_done", name: state.name, iteration: next.iteration, remaining });
    const isReflection = next.reflectEvery > 0 && next.iteration % next.reflectEvery === 0;
    const prompt = this.buildIterationPrompt(next, isReflection);
    this.persistPending(next.goalId, prompt);
    this.deps.send(prompt);
    return { ok: true, prompt };
  }

  /**
   * Verify an all-checked claim against the task file and settle the goal.
   * met completes the loop; anything else keeps it running with feedback.
   */
  async verifyCompletion(): Promise<
    | { kind: "met"; reason: string }
    | { kind: "not_met"; reason: string; missing: string[] }
    | { kind: "inconclusive"; reason: string }
    | { kind: "stopped"; reason: string }
  > {
    const state = this.state;
    const goal = state ? this.deps.machine.getActive() : undefined;
    if (!state || !goal) return { kind: "inconclusive", reason: "no active loop goal" };

    // #46: the verifier has no tools — give it the checklist itself and what
    // the loop actually did, not just the task-file path.
    const taskFile = this.taskPath(state.name);
    const evidence = this.evidence?.();
    const brief = assembleEvidenceBrief({
      objective: goal.objective,
      objectiveDigest: goal.objectiveDigest,
      claim: "Every checklist item in the task file is checked.",
      checklist: { path: taskFile, text: tryRead(taskFile) ?? "" },
      changedFiles: evidence?.changedFiles.length ? evidence.changedFiles : [taskFile],
      commands: evidence?.commands ?? [],
      recentTail: evidence?.recentTail ?? [],
    });
    const verdict: VerificationVerdict = await verifyCompletion(
      {
        evaluate: this.evaluateOverride ?? (async () => { throw new Error("verifier unbound"); }),
      },
      goal.objective,
      brief,
    );

    const settled = this.deps.machine.settleTurn({
      goalId: goal.goalId,
      revision: goal.revision,
      completionClaim: { summary: "all items checked" },
      verifier: {
        verdict: verdict.verdict,
        ...(verdict.missing.length > 0 ? { missing: verdict.missing } : {}),
      },
    });

    if (verdict.verdict === "met" || settled?.status === "complete") {
      this.state = state.status === "complete" ? state : { ...state, status: "complete" };
      writeJson(this.statePath(state.name), this.state);
      this.deps.owner.finish("complete(verifier_met)");
      this.deps.onEvent?.({
        type: "loop_end",
        name: state.name,
        reason: "complete(verifier_met)",
        iterations: state.iteration,
      });
      return { kind: "met", reason: verdict.reason };
    }
    const stopped = this.stopIfSettledOut(settled);
    if (stopped) return { kind: "stopped", reason: stopped };
    if (verdict.verdict === "not_met") {
      return { kind: "not_met", reason: verdict.reason, missing: [...verdict.missing] };
    }
    return { kind: "inconclusive", reason: verdict.reason };
  }

  /**
   * The settlement paused or ended the loop's goal (stall cap, repeated
   * inconclusive/not_met verdicts, turn cap, …): park the owner on a pause
   * (resumable) or finish it, like the goal continuation does. Returns the
   * user-facing reason, undefined while the goal is still running.
   */
  private stopIfSettledOut(settled: GoalState | undefined): string | undefined {
    if (!settled || settled.status === "active" || settled.status === "waiting") return undefined;
    const state = this.state;
    const reason = settled.reason ?? settled.status;
    if (settled.status === "paused") {
      if (!this.deps.owner.suspend(reason)) this.deps.owner.finish(reason);
      return `loop paused (${reason}) — needs a human call; /unipi:ralph resume to continue.`;
    }
    this.deps.owner.finish(reason);
    if (state) this.deps.onEvent?.({ type: "loop_end", name: state.name, reason, iterations: state.iteration });
    return `loop ended (${reason}).`;
  }

  /** Durable outbox (UNI-283): the iteration prompt survives a crash before delivery. */
  private persistPending(goalId: string, prompt: string): void {
    try {
      this.deps.machine.recordPendingContinuation(goalId, prompt);
    } catch {
      // A failed outbox write never blocks the iteration.
    }
  }

  buildIterationPrompt(state: LoopFileState, isReflection: boolean): string {
    const markdown = tryRead(this.taskPath(state.name)) ?? "";
    const items = parseChecklist(markdown);
    const selected = nextUnchecked(items, state.itemsPerIteration);
    const maxStr = state.maxIterations > 0 ? `/${state.maxIterations}` : "";
    const header = `───────────────────────────────────────────────────────────────────────
🔄 RALPH LOOP: ${state.name} | Iteration ${state.iteration}${maxStr}${isReflection ? " | 🪞 REFLECTION" : ""}
───────────────────────────────────────────────────────────────────────`;
    const parts = [header, ""];
    if (isReflection) parts.push(DEFAULT_REFLECT_INSTRUCTIONS, "\n---\n");
    parts.push(
      `## This iteration${state.itemsPerIteration > 0 ? ` (≈${state.itemsPerIteration} items)` : ""}\n`,
    );
    if (selected.length > 0) {
      for (const item of selected) {
        parts.push(`- [ ] ${item.text}`);
      }
    } else {
      parts.push("(no unchecked items — verify the file, then claim completion)");
    }
    parts.push(`\nTask file: ${this.taskPath(state.name)} (${items.length - countUnchecked(items)}/${items.length} done)`);
    parts.push("\n## Instructions\n");
    parts.push("1. Work the items above; update the task file as you go (`- [x]`)");
    if (state.itemsPerIteration > 0) {
      parts.push(`2. Then call ralph_done — approximately ${state.itemsPerIteration} items per iteration`);
    } else {
      parts.push("2. Then call ralph_done to advance the iteration");
    }
    parts.push(
      `3. When EVERY item is checked and verified, call ralph_done one final time to claim completion`,
    );
    return parts.join("\n");
  }
}

function countUnchecked(items: readonly ChecklistItem[]): number {
  return items.filter((item) => !item.checked).length;
}

function sanitize(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "loop";
}
