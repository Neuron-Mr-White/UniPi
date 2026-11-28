/**
 * @pi-unipi/long-horizon — Extension entry
 *
 * Mode-gated long-horizon execution: /goal /ralph /swarm /graph behind a
 * prompt judge (TypeSafe jev). One automation owner per session, max one
 * parked. Design: docs/long-horizon-design.md.
 */

import { existsSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendProgress, bus, getPackageVersion, isChildProcess, harnessMetadata, installArbiter, installPendingWorkMonitor, kanboardClaimsReminder, registerCommandRunner, registerCompactionContext, registerNudgeProvider, sendHarnessUserMessage, stateDir, UNIPI_EVENTS } from "@pi-unipi/core";
import { longHorizonCompactionBrief } from "./src/compaction-brief.js";
import { OwnerCoordinator, type OwnerEvent } from "./src/owner.js";
import { Gate } from "./src/gate.js";
import { lhStateFrom } from "./src/lh-state.js";
import { registerLongHorizonCommands, stopActiveOwner, syncGoalWithOwner } from "./src/commands.js";
import { loadSettings } from "./src/settings.js";
import { GoalMachine } from "./src/engine/goal-state.js";
import { GoalToolset } from "./src/tools/goal.js";
import { GoalContinuation } from "./src/engine/continuation.js";
import { NudgeStash, nextStashMetaState, ownerEventClearsStash, type StashMetaState } from "./src/engine/nudge-stash.js";
import { RalphLoop } from "./src/engine/ralph.js";
import { registerRalphTools } from "./src/tools/ralph.js";
import { registerGraphTools } from "./src/tools/graph.js";
import { countStatuses, GraphEngine, type GraphMode } from "./src/graph/engine.js";
import { graphRunnerFromPort, readGraphRunPort } from "./src/graph/runner.js";
import { TodoStore, registerTodoTool } from "./src/tools/todo.js";
import { wireRuntime } from "./src/runtime.js";
import {
  adoptLegacyState,
  legacyOwnershipEvidence,
  graphUpdatedAt as graphUpdatedAtFallback,
  aggregateGraphHistory,
  findSiblingWork,
  graphOwnerNote,
  isContinuedSession,
  legacyInRepoDir,
  legacyWorkspaceDir,
  pruneSiblingSessionDirs,
  scanSiblingGraphOwners,
  sessionHasState,
  sessionStateDir,
  type SiblingGraphOwner,
} from "./src/session-state.js";
import { ralphProgressData } from "./src/progress.js";
import { lhProgressSnapshot, sameProgress, withProgressLog, type ProgressGoalEstimate } from "./src/progress-snapshot.js";
import { registerVisualizeProgress } from "./src/visualize.js";

export * from "./src/modes.js";
export * from "./src/owner.js";
export * from "./src/gate.js";

const LH_DIR = ".unipi/long-horizon";

/**
 * Durable project state now lives at ~/.unipi/workspace/<id>/state/long-horizon/
 * (survives repo moves, keyed by the workspace marker). One-time lazy migration:
 * if the new file is absent but the legacy in-repo <cwd>/.unipi/long-horizon/
 * file exists, move it over on first access.
 */
/**
 * UNI-followup: a run belongs to the session that started it — the dir is
 * `.../long-horizon/sessions/<sessionId>/` once session_start has stamped
 * `currentSessionId` (before that, pre-session access still lands in the
 * legacy workspace-level dir). The legacy workspace-level files and the
 * older in-repo `.unipi/long-horizon/` files are adopted into the session
 * dir at session_start (continued sessions only, see the adoption there).
 */
let currentSessionId: string | undefined;
const workspaceStateDir = (): string => stateDir("long-horizon", "state");
const lhSessionsDir = (): string => join(workspaceStateDir(), "sessions");

function lhStatePath(file: string): string {
  const dir = currentSessionId ? sessionStateDir(workspaceStateDir(), currentSessionId) : workspaceStateDir();
  return join(dir, file);
}

export default function longHorizon(pi: ExtensionAPI): void {
  const version = getPackageVersion("long-horizon");
  const statePath = () => lhStatePath("state.json");

  // Standalone loads (`-e long-horizon/index.ts`) must install the arbiter
  // themselves; the umbrella installs it before modules mount, and this call
  // is a no-op there (holder flag).
  try {
    installArbiter(pi);
  } catch {
    // Never block module load on the arbiter.
  }
  // Same standalone-safety note (UNI-162): idempotent, no-op under the umbrella.
  try {
    installPendingWorkMonitor(pi);
  } catch {
    // Never block module load on the monitor.
  }

  // Owner lifecycle → unipi event bus (footer/info-screen consume these).
  // A finished or parked owner invalidates an undelivered nudge (declared
  // before `owner` so the onChange closure can clear it).
  const stash = new NudgeStash();
  // Provenance mirror state lives with the stash (declared BEFORE the owner
  // constructor — its onChange may fire immediately).
  let stashMetaState: StashMetaState<ReturnType<typeof harnessMetadata>> = { meta: undefined, kickoff: false };
  // True once `gate` exists — owner onChange can fire before that (TDZ guard).
  let gateReady = false;
  // THE single publish point for the footer's LH_STATE (UNI-122): one payload
  // shape for active owner, parked owner, last stop, and display mode.
  function publishLh(): void {
    if (!gateReady) return;
    const active = owner.getActive();
    const parked = owner.getParked();
    const stop = owner.lastStop();
    bus.emit(UNIPI_EVENTS.LH_STATE, lhStateFrom(active, parked, stop, gate.displayMode()));
    publishProgress();
  }
  // UNI-222: the progress snapshot (TUI /unipi:visualize-progress + the app's
  // Progress sheet) — one sticky LH_PROGRESS publish point, on every change.
  let progressReady = false;
  let goalEstimate: ProgressGoalEstimate | undefined;
  function publishProgress(): void {
    if (!progressReady) return;
    try {
      const active = owner.getActive();
      const ownerView = active ?? owner.getParked();
      const ralphState = ralph.get();
      const next = lhProgressSnapshot({
        ...(ownerView ? { owner: ownerView } : {}),
        ...(owner.snapshot().history[0] ? { finished: owner.snapshot().history[0] } : {}),
        graph: graphEngine.current() ?? null,
        graphEngine,
        ralph: ralphState ? { state: ralphState, checklist: ralph.checklist() } : null,
        goal: machine.get(),
        ...(goalEstimate ? { goalEstimate } : {}),
        now: Date.now(),
      });
      const prev = bus.get(UNIPI_EVENTS.LH_PROGRESS);
      if (sameProgress(prev, next)) return;
      bus.emit(UNIPI_EVENTS.LH_PROGRESS, withProgressLog(prev, next));
    } catch {
      // The progress view never breaks the owner lifecycle.
    }
  }
  // Bound once the graph engine exists (owner events can fire before that).
  let graphOwnerChanged: ((event: OwnerEvent) => void) | undefined;
  let goalOwnerChanged: ((event: OwnerEvent) => void) | undefined;
  const sessionInfo: { id?: string; name?: string; pid?: number } = {};
  const owner = new OwnerCoordinator({
    statePath,
    session: () => sessionInfo,
    onChange: (_snapshot, event: OwnerEvent) => {
      // Owner transitions sync pi's active set (UNI-90): activate/resume/restore
      // outside before_agent_start must expose the owner's mode tools at once.
      // `gate` below is initialized in this same synchronous body before any
      // transition can fire, so the forward reference is safe.
      gate.onOwnerChanged(event);
      if (ownerEventClearsStash(event)) {
        stash.take();
        stashMetaState = { meta: undefined, kickoff: false };
      }
      // #47: a goal/ralph owner's park/resume/clear drives its goal machine.
      goalOwnerChanged?.(event);
      // UNI-279: a graph/swarm owner's lifecycle drives its durable graph.
      graphOwnerChanged?.(event);
      bus.emit(UNIPI_EVENTS.LONG_HORIZON_OWNER_CHANGED, {
        event: event.type,
        ...("owner" in event && event.owner
          ? { ownerId: event.owner.ownerId, kind: event.owner.kind, status: event.owner.status }
          : {}),
        ...(event.type === "finished" ? { reason: event.reason } : {}),
      });
      publishLh();
    },
  });

  const suspendActiveFor = (mode: string): boolean => {
    const active = owner.getActive();
    if (!active) return true;
    const suspended = owner.suspend(`paused(superseded_by:${mode})`);
    if (suspended) {
      bus.emit(UNIPI_EVENTS.LONG_HORIZON_OWNER_CHANGED, {
        event: "suspended",
        ownerId: suspended.ownerId,
        reason: `paused(superseded_by:${mode})`,
      });
    }
    return Boolean(suspended);
  };
  const gate = new Gate({ owner, loadSettings, onExplicitSwitch: suspendActiveFor, onDisplayChanged: publishLh });
  gate.register(pi);
  gateReady = true;
  // Decision badge renderer — special background so routing decisions are
  // visible in the transcript (UI-only; appendEntry never reaches the LLM).
  try {
    pi.registerEntryRenderer<{ mode: string; source: string; confidence?: number }>(
      "long-horizon-decision",
      (entry, _options, theme) => {
        const data = entry.data;
        if (!data) return undefined;
        const t = theme as unknown as {
          bg?: (c: string, t: string) => string;
          fg?: (c: string, t: string) => string;
          bold?: (t: string) => string;
        };
        const badge = t.bg?.("customMessageBg", ` ⟐ long-horizon ${t.bold?.(data.mode) ?? data.mode} `) ?? ` ⟐ ${data.mode} `;
        const via =
          data.source === "judge"
            ? `judged${data.confidence !== undefined ? ` (${data.confidence.toFixed(2)})` : ""}`
            : data.source === "explicit"
              ? "/unipi command"
              : data.source === "owner"
                ? "active owner"
                : data.source === "judge_abstained_low_confidence"
                  ? "judge abstained → default"
                  : data.source === "child"
                    ? "child agent"
                    : "default";
        const line = `${t.fg?.("customMessageText", badge) ?? badge} ${t.fg?.("dim", via) ?? via}`;
        return new Text(line, 0, 0);
      },
    );
  } catch {
    // Renderer registration is UI-dependent; skip where unavailable.
  }

  // ── messaging: nudge stash, not the message queue ──────────────────
  // Continuation/ralph sends land in a one-slot stash; the arbiter delivers
  // it as the single before_settle nudge (priority 100) and takes it.
  // Timer wakes while idle (waiting-backoff) stay direct sends: they are
  // events, and nothing would settle to drain the stash for them.
  // (`stash` is declared above the owner so owner stops can clear it.)
  let runActive = false;
  try {
    pi.on("agent_start", () => {
      runActive = true;
      // UNI-283: the turn a pending goal continuation started has begun (or
      // newer work outranks it, Maka) — drop the durable outbox entry.
      try {
        machine.clearPendingContinuation();
      } catch {
        // Outbox bookkeeping must never block a turn.
      }
    });
    pi.on("agent_settled", () => {
      runActive = false;
    });
  } catch {
    // Idle tracking must never block load.
  }
  const send: (message: string, kind?: "kickoff", meta?: { source: string; title: string; synopsis?: string; severity?: "warning" }) => void = (
    message,
    kind,
    meta,
  ) => {
    // Idle (e.g. /unipi:ralph start from an empty prompt, a kanboard runner):
    // nothing will settle to drain the stash, so the prompt is sent now.
    if (!runActive) {
      sendNow(message, meta ?? { source: "Goal", title: kind === "kickoff" ? "Kickoff" : "Continuation" });
      return;
    }
    const next = nextStashMetaState(stashMetaState, stash.peek() !== null, kind, harnessMetadata(meta ?? { source: "Goal", title: kind === "kickoff" ? "Kickoff" : "Continuation" }, "boundary"));
    stashMetaState = next;
    stash.put(message, kind === "kickoff" ? { kickoff: true } : {});
  };
  const sendNow = (message: string, meta?: { source: string; title: string; synopsis?: string; severity?: "warning" }): void => {
    try {
      const options = runActive ? { deliverAs: "followUp" as const } : undefined;
      sendHarnessUserMessage(
        pi,
        message,
        meta ?? { source: "Goal", title: "Continuation" },
        options,
      );
    } catch {
      // A failed wake must never crash the session.
    }
  };
  try {
    registerNudgeProvider("long-horizon", 100, () => {
      const text = stash.peek();
      if (text === null) return null;
      return {
        source: "long-horizon",
        priority: 100,
        customType: "unipi:lh-continue",
        content: text,
        display: true,
        ...(stashMetaState.meta !== undefined ? { details: { unipiHarness: stashMetaState.meta } } : {}),
        onDelivered: () => {
          stash.take();
          stashMetaState = { meta: undefined, kickoff: false };
          // Delivered as the continuing turn's prompt: clear the outbox.
          try {
            machine.clearPendingContinuation();
          } catch {
            // Never block delivery.
          }
        },
      };
    });
  } catch {
    // Registration must never block load.
  }

  // Goal engine: machine + tools + continuation + runtime wiring.
  const machine = new GoalMachine({
    statePath: () => lhStatePath("goal.json"),
    onChange: () => publishProgress(),
  });
  goalOwnerChanged = (event) => syncGoalWithOwner(event, machine);
  const toolset = new GoalToolset({ machine, owner });
  toolset.register(pi);
  const todoStore = new TodoStore();
  registerTodoTool(pi, todoStore);
  const continuation = new GoalContinuation({
    machine,
    toolset,
    owner,
    verifier: { evaluate: async () => { throw new Error("verifier unbound"); } },
    // Continuation messages ride the arbiter's nudge stash (delivered as the
    // single before_settle nudge); timer wakes use sendNow directly.
    send,
    sendNow,
    // UNI-123b: goal continuations carry the kanboard board contract.
    boardLine: () => kanboardClaimsReminder(bus.get(UNIPI_EVENTS.KANBOARD_STATUS)),
    // UNI-283: open todowrite items gate a completion claim (Maka task gate).
    taskGate: {
      listActionableTasks: () =>
        todoStore
          .get()
          .filter((item) => item.status === "pending" || item.status === "in_progress")
          .map((item) => `${item.status === "in_progress" ? "[in_progress] " : ""}${item.content}`),
    },
  });
  // Ralph loop rides the same goal machine + verifier; footer events preserved.
  // ralphDir is the single source of truth for the task-file path the model
  // is told about (UNI-283).
  const ralphDir = (): string => join(stateDir("long-horizon", "state"), "ralph");
  const ralph = new RalphLoop({
    machine,
    owner,
    ralphDir,
    // Iteration prompts ride the arbiter's nudge stash like the goal's.
    send: (message, kind) => send(message, kind, { source: "Ralph", title: "Iteration", synopsis: "Loop iteration prompt" }),
    onEvent: (event) => {
      if (event.type === "iteration_done") {
        bus.emit(UNIPI_EVENTS.RALPH_ITERATION_DONE, { name: event.name, iteration: event.iteration, remaining: event.remaining });
      } else if (event.type === "loop_end") {
        bus.emit(UNIPI_EVENTS.RALPH_LOOP_END, { name: event.name, reason: event.reason, iterations: event.iterations });
      }
      // User-only progress bar on every loop update.
      const bar = ralphProgressData(ralph);
      if (bar) appendProgress(pi, bar);
      publishProgress();
    },
  });
  registerRalphTools(pi, ralph);
  // UNI-279/280/281: one durable Agent Graph for graph AND swarm mode
  // (Maka). The host runs the work as subagents; the supervisor is woken
  // once per durable checkpoint.
  const graphEngine: GraphEngine = new GraphEngine({
    openOwner: (mode: GraphMode, task: string) => {
      const active = owner.getActive();
      if (active) {
        if (active.kind === mode) return undefined; // the owner the command opened
        return `the session is owned by a ${active.kind} owner — finish or suspend it first`;
      }
      if (owner.getParked()?.kind === mode) owner.clearParked();
      try {
        return owner.activate(mode, task) ? undefined : "could not open the graph owner";
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    },
    closeOwner: (reason) => {
      const active = owner.getActive();
      if (active?.kind === "graph" || active?.kind === "swarm") owner.finish(reason);
    },
    canRun: () => {
      const kind = owner.getActive()?.kind;
      return kind === "graph" || kind === "swarm";
    },
    onChange: () => publishProgress(),
    onCheckpoint: (checkpoint) => {
      sendNow(checkpoint.text, {
        source: graphEngine.open()?.mode === "swarm" ? "Swarm" : "Graph",
        title: checkpoint.kind === "settled" ? "All work settled" : checkpoint.kind === "needs_attention" ? "Needs attention" : "Checkpoint",
        synopsis: checkpoint.text.split("\n")[0],
        ...(checkpoint.kind === "needs_attention" ? { severity: "warning" as const } : {}),
      });
    },
  });
  graphOwnerChanged = (event) => {
    if (!("owner" in event) || !event.owner) return;
    const kind = event.owner.kind;
    if (kind !== "graph" && kind !== "swarm") return;
    if (event.type === "finished" || event.type === "cleared") {
      // finish() from the engine itself already closed the graph (no-op then).
      graphEngine.abandon(event.type === "finished" ? `owner ${event.reason}` : "owner cleared");
    } else if (event.type === "resumed" || event.type === "activated") {
      queueMicrotask(() => graphEngine.reconcile());
    }
  };
  const bindGraphRunner = (): void => {
    const port = readGraphRunPort();
    graphEngine.setRunner(port ? graphRunnerFromPort(port, (graphId, workId, outcome) => graphEngine.settle(graphId, workId, outcome)) : undefined);
  };
  bindGraphRunner();
  registerGraphTools(pi, {
    engine: graphEngine,
    mode: () => {
      const kind = owner.getActive()?.kind;
      if (kind === "swarm" || kind === "graph") return kind;
      return gate.current()?.mode === "swarm" ? "swarm" : "graph";
    },
    profiles: () => readGraphRunPort()?.profiles() ?? [],
  });
  const runtime = wireRuntime(pi, {
    machine,
    toolset,
    continuation,
    gate,
    loadSettings,
    ralph,
    onGoalEstimate: (goalId, percent, summary) => {
      goalEstimate = { goalId, percent, summary, at: Date.now() };
      publishProgress();
    },
  });
  progressReady = true;
  // Ralph's checklist is ticked by the model editing the task file — no
  // ledger event; re-derive after every tool call (deduped by sameProgress).
  try {
    pi.on("tool_execution_end", () => {
      if (ralph.get()?.status === "active") publishProgress();
    });
  } catch {
    // Never block load.
  }
  registerVisualizeProgress(pi);
  // Compaction summaries lead with the live goal / ralph state.
  registerCompactionContext("long-horizon", () =>
    longHorizonCompactionBrief(machine.getActive(), ralph.get(), ralphDir()),
  );

  // Cross-module entry points: another module (kanboard's runner) can start a
  // goal and read its status without importing this package. Mirrors what the
  // create_goal tool does, minus the proposal the continuation drains.
  registerCommandRunner("unipi:goal-start", async (_ctx, args) => {
    const objective = String((args as { objective?: unknown } | undefined)?.objective ?? "").trim();
    if (!objective) return { ok: false, reason: "an objective is required" };
    const existing = machine.get();
    if (existing && existing.status === "paused") {
      return { ok: false, reason: `a parked goal exists ("${existing.objective}") — resume or clear it first` };
    }
    try {
      const result = machine.create(objective);
      if (result.kind === "unfinished") {
        return { ok: false, reason: `an unfinished goal is ${result.goal.status}` };
      }
      if (!owner.getActive()) {
        owner.activate("goal", result.goal.objective);
      } else if (owner.getActive()?.kind !== "goal") {
        return {
          ok: false,
          reason: `the session is owned by a ${owner.getActive()?.kind} owner — finish or suspend it first`,
        };
      }
      gate.setExplicit("goal");
      return { ok: true, goalId: result.goal.goalId, objective: result.goal.objective };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  });

  registerCommandRunner("unipi:goal-status", async (_ctx, args) => {
    const goalId = (args as { goalId?: unknown } | undefined)?.goalId;
    const goal = machine.get();
    if (!goal) return { found: false, reason: "no goal in this session" };
    if (typeof goalId === "string" && goalId.length > 0 && goal.goalId !== goalId) {
      return { found: false, reason: `the active goal is ${goal.goalId}` };
    }
    return { found: true, goalId: goal.goalId, status: goal.status, reason: goal.reason, objective: goal.objective };
  });

  // kanboard runner bridge: pause/resume/stop the goal around task releases
  // and re-claims, so an interrupted task keeps its goal for the next claim.
  registerCommandRunner("unipi:goal-pause", async (_ctx, args) => {
    const goal = machine.get();
    const active = owner.getActive();
    if (!goal || goal.status !== "active" || active?.kind !== "goal") {
      return { ok: false, reason: goal ? `goal is ${goal.status}` : "no goal in this session" };
    }
    const requested = (args as { goalId?: unknown } | undefined)?.goalId;
    if (typeof requested === "string" && requested.length > 0 && requested !== goal.goalId) {
      return { ok: false, reason: `the active goal is ${goal.goalId}` };
    }
    const paused = machine.pause("paused(user_requested)");
    if (!paused) return { ok: false, reason: `goal is ${goal.status}` };
    const parked = owner.suspend("paused(user_requested)");
    if (!parked) {
      // Slot held: the goal stays paused but unowned — resume reactivates it.
      bus.emit(UNIPI_EVENTS.LONG_HORIZON_OWNER_CHANGED, { event: "suspended", kind: "goal" });
    }
    return { ok: true, goalId: paused.goalId, status: paused.status };
  });

  registerCommandRunner("unipi:goal-resume", async (_ctx, args) => {
    const goal = machine.get();
    const requested = (args as { goalId?: unknown } | undefined)?.goalId;
    if (!goal) return { ok: false, reason: "no goal in this session" };
    if (goal.status !== "paused") return { ok: false, reason: `goal is ${goal.status}, not paused` };
    if (typeof requested === "string" && requested.length > 0 && requested !== goal.goalId) {
      return { ok: false, reason: `the parked goal is ${goal.goalId}` };
    }
    const resumed = machine.resume();
    if (!resumed) return { ok: false, reason: "goal could not be resumed" };
    if (owner.getParked()) owner.resume();
    gate.setExplicit("goal");
    return { ok: true, goalId: resumed.goalId, status: resumed.status };
  });

  registerCommandRunner("unipi:goal-stop", async (_ctx, args) => {
    const goal = machine.get();
    const requested = (args as { goalId?: unknown } | undefined)?.goalId;
    if (typeof requested === "string" && requested.length > 0 && goal && requested !== goal.goalId) {
      return { ok: false, reason: `the goal in this session is ${goal.goalId}` };
    }
    const stopped = stopActiveOwner(pi, gate, owner, machine, toolset, "goal");
    return stopped !== undefined
      ? { ok: true, goalId: requested || goal?.goalId }
      : { ok: false, reason: goal && goal.status === "complete" ? "goal already stopped" : "no active goal" };
  });

  // kanboard strategy runners: swarm/graph set the explicit mode for the next
  // turn; ralph starts the checklist loop (its own kickoff prompt ships via
  // ralph.start's send — the runner's task prompt lands behind it).
  registerCommandRunner("unipi:lh-explicit", async (_ctx, args) => {
    const mode = String((args as { mode?: unknown } | undefined)?.mode ?? "");
    if (mode !== "swarm" && mode !== "graph" && mode !== "goal" && mode !== "none") {
      return { ok: false, reason: `unknown mode "${mode}"` };
    }
    if (mode !== "none" && owner.getActive() && owner.getActive()?.kind !== mode) {
      return {
        ok: false,
        reason: `the session is owned by a ${owner.getActive()?.kind} owner — finish or suspend it first`,
      };
    }
    gate.setExplicit(mode);
    return { ok: true, mode };
  });

  registerCommandRunner("unipi:ralph-start", async (_ctx, args) => {
    const a = (args ?? {}) as { name?: unknown; content?: unknown };
    const name = String(a.name ?? "").trim();
    const content = String(a.content ?? "");
    if (!name || !content.trim()) {
      return { ok: false, reason: "name and content are required" };
    }
    return ralph.start(name, content);
  });

  registerLongHorizonCommands(pi, gate, owner, ralph, {
    ralphBar: () => ralphProgressData(ralph),
    estimateGoal: (ctx) => runtime.estimateGoal(ctx),
    goalEstimateOn: () => loadSettings().goalProgress !== "off",
    graphStatus: () => {
      const graph = graphEngine.current();
      if (!graph) return undefined;
      const counts = Object.entries(countStatuses(graph, (work) => graphEngine.viewStatus(graph, work))).filter(([, n]) => n > 0).map(([s, n]) => `${n} ${s}`).join(", ");
      const state = graph.finish ? "finished" : graph.abandoned ? `stopped (${graph.abandoned.reason})` : "open";
      return `Agent ${graph.mode} ${graph.graphId} "${graph.task}" — ${state}: ${counts || "no work"}`;
    },
    graphHistory: () => {
      const all = [graphEngine.current(), ...graphEngine.history()].filter((g): g is NonNullable<typeof g> => g !== undefined);
      if (all.length === 0) return "No agent graphs in this project yet.";
      return all
        .slice(0, 10)
        .map((g) => {
          const done = g.work.filter((w) => w.status === "completed").length;
          const state = g.finish ? `finished → ${g.finish.resultIds.join(", ")}` : g.abandoned ? `stopped (${g.abandoned.reason})` : "open";
          return `${new Date(g.createdAt).toLocaleString()}  ${g.mode} ${g.graphId}  "${g.task}"  ${done}/${g.work.length} done · ${state}`;
        })
        .join("\n");
    },
  }, machine, toolset);

  // Crash recovery: repair, don't resume — reload durable state so the gate
  // reattaches the owner's tool surface; the continuation arms a recovery
  // fragment for the first post-restart turn.
  pi.on("session_start", (event, ctx) => {
    // UNI-followup: stamp the session id FIRST — every lhStatePath() read below
    // (restore/bind) must land in THIS session's dir before any restore runs.
    const reason = (event as { reason?: string } | undefined)?.reason;
    const manager = (ctx as { sessionManager?: { getSessionId?: () => string; getEntries?: () => unknown[] } } | undefined)?.sessionManager;
    try {
      currentSessionId = manager?.getSessionId?.();
    } catch {
      // Keep the legacy workspace dir when the id is unavailable.
    }
    sessionInfo.id = currentSessionId;
    try {
      const name = (pi as unknown as { getSessionName?: () => string | undefined }).getSessionName?.();
      if (name) sessionInfo.name = name;
    } catch {
      // Name is cosmetic.
    }
    sessionInfo.pid = process.pid;
    const priorEntries = (() => {
      try {
        return manager?.getEntries?.().length ?? 0;
      } catch {
        return 0;
      }
    })();
    const continued = isContinuedSession(reason, priorEntries);

    // Legacy adoption (continued sessions only, and only when THIS session's
    // own transcript proves it owned the run — the entries must contain the
    // legacy graph id / goal id / objective / loop name). Otherwise the files
    // stay put: an unrelated `pi -r` must not adopt (and drive) someone's
    // graph — that would re-introduce the cross-session wake bug. The
    // sibling-owner note still points the user at it.
    const legacyDirs = [legacyWorkspaceDir(workspaceStateDir()), legacyInRepoDir(resolve(process.cwd()))];
    const entriesJson = (() => {
      try {
        return JSON.stringify(manager?.getEntries?.() ?? []);
      } catch {
        return "";
      }
    })();
    const legacyEvidence = continued && !sessionHasState(sessionStateDir(workspaceStateDir(), currentSessionId ?? ""))
      ? legacyOwnershipEvidence(entriesJson, legacyDirs)
      : false;
        if (continued && legacyEvidence && !sessionHasState(sessionStateDir(workspaceStateDir(), currentSessionId ?? ""))) {
      adoptLegacyState(sessionStateDir(workspaceStateDir(), currentSessionId ?? ""), legacyDirs, ["state.json", "goal.json", "graph.json"]);
    }
    // Housekeeping: siblings with no owner, no open graph, >30 days old.
    if (currentSessionId) pruneSiblingSessionDirs(lhSessionsDir(), currentSessionId, Date.now());

    // A sticky mode belongs to the session that picked it (UNI-165).
    if (reason === "new" || reason === "resume" || reason === "fork") gate.dropStickyWorkMode();
    // Mode tools start OFF; a restored active owner re-syncs them ON below.
    gate.resetModeTools();
    // Point the display at the sticky session mode / default BEFORE the
    // restore's onChange publishes — a persisted parked owner must surface as
    // "<Mode> · paused", not as a plain default mode.
    gate.resetDisplay(loadSettings().defaultMode);
    owner.restore();
    machine.restore();
    // UNI-279: the session's durable graph (interrupted work resumes once).
    // Child agents never bind it (Maka: children never get the supervisor
    // graph) — they share the project state dir and would "repair" and
    // re-run the parent's live work.
    if (!isChildProcess()) {
      bindGraphRunner();
      graphEngine.bind(lhStatePath("graph.json"));
      const graphKind = owner.getActive()?.kind;
      if (graphEngine.open() && graphKind !== "graph" && graphKind !== "swarm" && owner.getParked()?.kind !== "graph" && owner.getParked()?.kind !== "swarm") {
        graphEngine.abandon("owner gone at restart");
      }
      graphEngine.reconcile();
    }
    // UNI-283: reload the ralph loop the restored owner names (ralph_done
    // otherwise fails "no active loop" after a restart); an orphaned ralph
    // owner (loop/goal gone or finished) is retired so the states agree.
    ralph.restoreFromOwner();
    // Only a truly drivable goal recovers; a paused goal must come back idle
    // until the user (or the kanboard runner) resumes it. A durable pending
    // continuation (persisted before delivery) is re-delivered, bounded;
    // otherwise the recovery fragment rides the next continuation.
    const goalStatus = machine.get()?.status;
    if (goalStatus === "active" || goalStatus === "waiting") {
      // State is session-scoped, so this is always THIS session's pending
      // continuation. Print mode (no UI) owns its own prompt: never race it
      // with a wake.
      const redeliver = !isChildProcess() && (ctx as { hasUI?: boolean } | undefined)?.hasUI !== false;
      const recovery = redeliver ? continuation.recoverOnRestart() : (continuation.armRecovery(), undefined);
      if (recovery?.action === "redeliver") {
        // Outside any turn: a direct wake once startup has finished.
        setTimeout(() => {
          if (machine.get()?.pendingContinuation?.text !== recovery.text) return; // superseded
          sendNow(recovery.text, { source: "Goal", title: "Recovery", synopsis: `Pending continuation re-delivered (attempt ${recovery.attempt})` });
        }, 0);
      }
    }
    // UNI-followup: one-line note when another session holds a live graph —
    // never reaches the model (ui.notify is user-only) and never starts a turn.
    if (!isChildProcess() && (reason === "new" || reason === "fork" || reason === "startup" || reason === undefined) && (ctx as { hasUI?: boolean } | undefined)?.hasUI) {
      try {
        const siblings = scanSiblingGraphOwners(lhSessionsDir(), currentSessionId ?? "", legacyWorkspaceDir(workspaceStateDir()), legacyInRepoDir(resolve(process.cwd())))
          .filter((o: SiblingGraphOwner) => o.sessionId !== currentSessionId);
        const note = graphOwnerNote(siblings[0]);
        if (note) {
          const ui = (ctx as { ui?: { notify?: (message: string, level?: string) => void } }).ui;
          ui?.notify?.(note, "info");
        }
      } catch {
        // The note is best-effort; a failed scan must not break startup.
      }
    }
    // Resume (`pi -r`) starts no turn, so before_agent_start never fires.
    // Publish unconditionally so the header restores without depending on a
    // one-shot event beating the footer's subscription.
    publishLh();
  });

  // UNI-282: the app's Progress sheet — read a step's full result, stop the
  // graph, list past graphs as progress runs (Maka's panel: outputs, Stop
  // Graph, current vs history run selector).
  registerCommandRunner("unipi:lh-graph", async (_ctx, args) => {
    const a = (args ?? {}) as { op?: unknown; id?: unknown; graphId?: unknown };
    const op = String(a.op ?? "");
    if (op === "output") {
      const graphId = typeof a.graphId === "string" ? a.graphId : undefined;
      const found = graphEngine.readResult(String(a.id ?? ""), graphId);
      // UNI-followup: history spans the project — find results in sibling
      // sessions' FINISHED graphs too (read-only; never an open graph).
      const sibling = !found && graphId && currentSessionId ? findSiblingWork(lhSessionsDir(), currentSessionId, graphId, String(a.id ?? "")) : undefined;
      if (!found) {
        if (!sibling) return { ok: false, reason: "That step is gone." };
        const w = sibling.work as { workId?: unknown; status?: unknown; resultId?: unknown; operatorId?: unknown; instruction?: unknown; result?: unknown; failure?: unknown; resultTruncated?: unknown };
        return { ok: true, output: { graphId, id: String(w.workId ?? a.id ?? ""), status: String(w.status ?? ""), ...(w.resultId ? { resultId: w.resultId } : {}), ...(w.operatorId ? { operatorId: w.operatorId } : {}), instruction: String(w.instruction ?? ""), ...(w.result ? { text: w.result } : {}), ...(w.failure ? { failure: w.failure } : {}), ...(w.resultTruncated ? { truncated: true } : {}) } };
      }
      // This session's own copy (authoritative).
      const w = found.work;
      return { ok: true, output: { graphId: found.graphId, id: w.workId, status: w.status, ...(w.resultId ? { resultId: w.resultId } : {}), ...(w.operatorId ? { operatorId: w.operatorId } : {}), instruction: w.instruction, ...(w.result ? { text: w.result } : {}), ...(w.failure ? { failure: w.failure } : {}), ...(w.resultTruncated ? { truncated: true } : {}) } };
    }
    if (op === "stop") {
      const graph = graphEngine.open();
      if (!graph) return { ok: false, reason: "No agent graph is running." };
      const stopped = stopActiveOwner(pi, gate, owner, machine, toolset, graph.mode);
      if (stopped === undefined) graphEngine.abandon("stopped(user_requested)");
      return { ok: true };
    }
    if (op === "history") {
      // UNI-followup: the project's graph history — this engine's own history
      // plus siblings' FINISHED graphs (history entries and a closed current;
      // never another session's open graph), deduped by graphId, newest first.
      const aggregate = currentSessionId
        ? aggregateGraphHistory(graphEngine.history().map((g) => g as unknown as Record<string, unknown> & { graphId?: string }), lhSessionsDir(), currentSessionId)
        : graphEngine.history().map((g) => g as unknown as Record<string, unknown> & { graphId?: string });
      const runs = aggregate
        .slice(0, 20)
        .map((g) => {
          const graph = g as unknown as Parameters<typeof lhProgressSnapshot>[0]["graph"];
          const finish = g["finish"] as { at?: number } | undefined;
          const abandoned = g["abandoned"] as { reason?: string; at?: number } | undefined;
          return lhProgressSnapshot({
            finished: { kind: (g["mode"] as "graph" | "swarm"), label: String(g["task"] ?? ""), terminalReason: finish ? "complete(finish)" : (abandoned?.reason ?? "stopped"), endedAt: new Date(finish?.at ?? abandoned?.at ?? graphUpdatedAtFallback(g)).toISOString() },
            graph,
            graphEngine,
            now: Date.now(),
          }).last;
        })
        .filter((run) => run !== undefined);
      return { ok: true, runs };
    }
    return { ok: false, reason: `unknown op "${op}"` };
  });

  // UNI-280: freeze the graph BEFORE subagents cancels its children on
  // shutdown (long-horizon loads first, handlers run in registration order),
  // so in-flight work stays `running` on disk and resumes next session.
  pi.on("session_shutdown", () => {
    graphEngine.shutdown();
  });

  bus.emit(UNIPI_EVENTS.MODULE_READY, {
    name: "@pi-unipi/long-horizon",
    version,
    commands: [
      "unipi:goal",
      "unipi:ralph",
      "unipi:swarm",
      "unipi:graph",
      "unipi:regular",
      "unipi:visualize-progress",
    ],
    tools: ["create_goal", "get_goal", "update_goal", "todowrite", "ralph_done", "loop_status", "update_agent_graph", "view_agent_graph", "yield_agent_graph", "agent_output", "agent_swarm_status"],
  });
}
