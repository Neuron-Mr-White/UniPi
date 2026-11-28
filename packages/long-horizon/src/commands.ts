/**
 * Long-horizon commands — the explicit mode triggers.
 *
 *   /unipi:goal|ralph|swarm|graph <prompt>   turn override + prompt
 *   /unipi:goal|swarm|graph stop             END the active owner (terminal)
 *   /unipi:ralph stop                        park the active loop
 *   /unipi:goal|ralph|swarm|graph status     owner + mode snapshot
 *   /unipi:goal|ralph|swarm|graph resume     reactivate the parked owner
 *   /unipi:goal|ralph|swarm|graph clear      drop the parked owner
 *   /unipi:regular                           stop any owner, pin regular mode
 *   /unipi:continue                          resume the parked owner
 *
 * Switching while an owner is active suspends it (max-1 park slot; the
 * coordinator refuses when the slot is held and we surface the message).
 * Design: docs/long-horizon-design.md §3.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { bus, appendProgress, registerCommandRunner, sendHarnessUserMessage, UNIPI_EVENTS, type ProgressData } from "@pi-unipi/core";
import type { LhMode, OwnerKind } from "./modes.js";
import { isLhMode, MODE_REGISTRY, modeForOwnerKind } from "./modes.js";
import type { Gate } from "./gate.js";
import type { OwnerCoordinator, OwnerEvent } from "./owner.js";
import type { RalphLoop } from "./engine/ralph.js";
import type { GoalMachine } from "./engine/goal-state.js";
import type { GoalToolset } from "./tools/goal.js";
import { loadSettings } from "./settings.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** CRLF → LF; drop leading blank lines and trailing whitespace, keep indentation. */
function normalizeTaskContent(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
}

/**
 * Parse what follows `/unipi:ralph start` from the RAW argument string (#48):
 * the markdown keeps its newlines, headings, and indentation. Returns the
 * loop name plus either inline content or a `--file <path>` to read.
 */
export function parseRalphStartArgs(
  raw: string,
): { name: string; content: string; file?: string } | undefined {
  const match = raw.replace(/^\s+/, "").match(/^(?:"([^"]+)"|(\S+))([\s\S]*)$/);
  if (!match) return undefined;
  const name = (match[1] ?? match[2]).trim();
  if (!name) return undefined;
  const rest = match[3] ?? "";
  const file = rest.match(/^\s+--file\s+(?:"([^"]+)"|(\S+))\s*$/);
  if (file) return { name, content: "", file: file[1] ?? file[2] };
  return { name, content: normalizeTaskContent(rest.replace(/^[ \t]+/, "")) };
}

/** Progress-bar hooks (all output is user-only; see src/progress.ts). */
export interface ProgressHooks {
  ralphBar(): ProgressData | undefined;
  estimateGoal(ctx: ExtensionCommandContext): Promise<"ok" | "none" | "failed">;
  goalEstimateOn(): boolean;
  /** UNI-281: graph/swarm status line + past runs (Maka /graph history). */
  graphStatus?(): string | undefined;
  graphHistory?(): string;
}

export interface LongHorizonCommandDeps {
  readonly gate: Gate;
  readonly owner: OwnerCoordinator;
  /** Ralph engine for the /unipi:ralph start surface (optional in tests). */
  readonly ralph?: RalphLoop;
}

function notify(ctx: ExtensionCommandContext, text: string): void {
  if (ctx.hasUI) ctx.ui.notify(text, "info");
}

/**
 * Terminally end the active owner (optionally only one kind): goal marked
 * complete(user_requested), pending proposal dropped, owner → history, session
 * pinned to regular mode. Returns the stopped owner id, undefined when nothing
 * (of that kind) is active. Shared by /unipi:<mode> stop, /unipi:regular, and
 * the unipi:goal-stop runner.
 */
export function stopActiveOwner(
  pi: ExtensionAPI,
  gate: Gate,
  owner: OwnerCoordinator,
  machine?: GoalMachine,
  toolset?: GoalToolset,
  kind?: OwnerKind,
): string | undefined {
  const active = owner.getActive();
  if (!active || (kind !== undefined && active.kind !== kind)) return undefined;
  // A ralph loop rides the goal machine too: ending it must not leave its
  // checklist goal active (a later /unipi:goal would resume the old one).
  if (active.kind === "goal" || active.kind === "ralph-loop") {
    machine?.clear();
    toolset?.discardProposal();
  }
  const finished = owner.finish("stopped(user_requested)");
  bus.emit(UNIPI_EVENTS.LONG_HORIZON_OWNER_CHANGED, {
    event: "stopped",
    kind: active.kind,
    ...(finished ? { ownerId: finished.ownerId } : {}),
  });
  gate.setSessionMode("none");
  return finished?.ownerId ?? active.ownerId;
}

/**
 * Keep the goal machine in step with the owner that drives it (#47). A goal
 * or ralph-loop owner rides the machine: parking the owner pauses the goal
 * (no continuation can drive it), resuming the owner resumes it, and clearing
 * the parked owner ends it. Wired to OwnerCoordinator.onChange, so every
 * park/resume path (slash commands, gate switches, the app's mode chip, ralph
 * stop) stays consistent, and a refused park never touches the goal.
 */
export function syncGoalWithOwner(event: OwnerEvent, machine: GoalMachine): void {
  if (!("owner" in event) || (event.owner.kind !== "goal" && event.owner.kind !== "ralph-loop")) return;
  if (event.type === "suspended") {
    machine.pause(event.owner.reason === "paused(user_requested)" ? "paused(user_requested)" : "paused(superseded)");
  } else if (event.type === "resumed") {
    machine.resume();
  } else if (event.type === "cleared") {
    machine.clear();
  }
}

function ownerSnapshotText(owner: OwnerCoordinator): string {
  const active = owner.getActive();
  const parked = owner.getParked();
  const history = owner.snapshot().history;
  const lines: string[] = [];
  lines.push(
    active
      ? `Active owner: ${active.kind} "${active.label}" (rev ${active.revision}, lease gen ${active.lease.generation})`
      : "No active owner.",
  );
  lines.push(
    parked
      ? `Parked owner: ${parked.kind} "${parked.label}" (${parked.reason ?? "paused"})`
      : "Park slot: empty.",
  );
  if (history.length > 0) {
    lines.push(`Recent: ${history.slice(0, 3).map((h) => `${h.kind}→${h.terminalReason}`).join(", ")}`);
  }
  return lines.join("\n");
}

/** Short user-facing mode descriptions: use case + cost/success (design §2 rubric). */
const MODE_DESCRIPTIONS = {
  goal: "One objective until verifiably true. Use: medium-complex single deliverables. Cost/success: pareto per success. (<prompt> | status | stop | resume | clear)",
  ralph: "Checklist grind over iterations. Use: enumerable chores, repo-scale plans. Cost/success: low cost, solid success. (start <name> <checklist> | start <name> --file <path> | stop | status | resume | clear | <prompt>)",
  swarm: "Parallel fan-out + one synthesis on the agent graph. Use: complex decomposable work. Cost/success: higher cost, high coverage. (<prompt> | status | history | stop | resume | clear)",
  graph: "Dependent multi-step work on the durable agent graph. Use: later steps need earlier results. Cost/success: highest; run when the shape demands it. (<prompt> | status | history | stop | resume | clear)",
} as const;

interface CompletionItem {
  value: string;
  label: string;
  description?: string;
}

/** Shared subcommand completions: <prompt> | status | resume | clear. */
const goalCompletions = (prefix: string): CompletionItem[] => {
  const subs: CompletionItem[] = [
    { value: "status", label: "status", description: "show owner + mode snapshot" },
    { value: "stop", label: "stop", description: "end the active owner (terminal)" },
    { value: "resume", label: "resume", description: "reactivate the parked owner" },
    { value: "clear", label: "clear", description: "drop the parked owner" },
  ];
  const hits = subs.filter((item) => item.value.startsWith(prefix));
  if (prefix.length === 0) {
    return [{ value: "", label: "<prompt>", description: "run one turn in this mode" }, ...subs];
  }
  return hits;
};

/** Graph/swarm: the goal subcommands + history (Maka /graph history). */
const graphCompletions = (prefix: string): CompletionItem[] => {
  const history: CompletionItem = { value: "history", label: "history", description: "past agent graphs and their selected results" };
  if (prefix.length === 0) return [...goalCompletions(prefix), history];
  return [...goalCompletions(prefix), ...(history.value.startsWith(prefix) ? [history] : [])];
};

const ralphCompletions = (prefix: string): CompletionItem[] => {
  const subs: CompletionItem[] = [
    { value: "start ", label: "start <name>", description: "begin a loop: <checklist> inline or --file <path>" },
    { value: "stop", label: "stop", description: "park the active loop" },
    { value: "status", label: "status", description: "loop + task-file progress" },
    { value: "resume", label: "resume", description: "reactivate the parked loop" },
    { value: "clear", label: "clear", description: "drop the parked loop" },
  ];
  // UNI-277: never offer a "<prompt>" item with value "" once the user has
  // typed — Enter accepts the highlighted completion and would replace the
  // typed prompt with "" (the text vanished on `/unipi:ralph <text>` + Enter).
  if (prefix.trim().length === 0) {
    return [{ value: "", label: "<prompt>", description: "run one turn in ralph mode" }, ...subs];
  }
  return subs.filter((item) => item.value.trim().startsWith(prefix.trim()));
};

/** pi is mid-run (a send without deliverAs would throw, silently). */
function isBusy(ctx: ExtensionCommandContext): boolean {
  try {
    return typeof ctx.isIdle === "function" && !ctx.isIdle();
  } catch {
    return false;
  }
}

export function registerLongHorizonCommands(
  pi: ExtensionAPI,
  gate: Gate,
  owner: OwnerCoordinator,
  ralph?: RalphLoop,
  progressHooks?: ProgressHooks,
  machine?: GoalMachine,
  toolset?: GoalToolset,
): void {
  /** Kept for the modeHandler closure — see exported stopActiveOwner. */
  const stopActiveOwnerFor = (kind?: OwnerKind): string | undefined =>
    stopActiveOwner(pi, gate, owner, machine, toolset, kind);
  const modeHandler = (mode: LhMode) => async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    const definition = MODE_REGISTRY[mode];
    const parts = args.trim().split(/\s+/);
    const sub = parts[0];

    // Ralph-specific: start reads/writes a task file; stop suspends.
    if (mode === "ralph" && ralph && sub === "start") {
      const parsed = parseRalphStartArgs(args.trimStart().slice(sub.length));
      if (!parsed) {
        notify(ctx, `Usage: /unipi:ralph start <name> <task content> | --file <path> — the checklist is written to ${ralph.taskDirPath()}/<name>.md.`);
        return;
      }
      const { name } = parsed;
      let content = parsed.content;
      if (parsed.file !== undefined) {
        const path = resolve(ctx.cwd, parsed.file);
        try {
          content = normalizeTaskContent(readFileSync(path, "utf-8"));
        } catch (err) {
          notify(ctx, `Loop not started: cannot read ${path} (${err instanceof Error ? err.message : String(err)}).`);
          return;
        }
      }
      if (!content) {
        notify(ctx, `Provide the task content (markdown with \`- [ ]\` items) after the name — it is written to ${ralph.taskFilePath(name)}.`);
        return;
      }
      const started = ralph.start(name, content);
      if (!started.ok) {
        notify(ctx, `Loop not started: ${started.reason}`);
        return;
      }
      gate.setExplicit("ralph");
      notify(ctx, `Ralph loop "${started.state.name}" started — iteration 1 dispatched.`);
      return;
    }
    if (mode === "ralph" && ralph && (sub === "stop" || sub === "pause")) {
      const active = owner.getActive();
      if (active?.kind !== "ralph-loop" || !ralph.get()) {
        notify(ctx, "No active ralph loop.");
        return;
      }
      const suspended = owner.suspend("paused(user_requested)");
      notify(ctx, suspended ? `Loop parked (iteration ${ralph.get()?.iteration}). /unipi:ralph resume to continue.` : "Park slot busy — resume or clear the parked owner first.");
      return;
    }
    if (mode === "ralph" && ralph && (sub === "list" || sub === "status")) {
      const loopState = ralph.get();
      const progress = ralph.progressSummary();
      notify(
        ctx,
        loopState
          ? `Loop "${loopState.name}": iteration ${loopState.iteration}, ${progress.checked}/${progress.total} items checked.\nNext: ${progress.next.slice(0, 3).join(" · ") || "(all checked)"}\n${ownerSnapshotText(owner)}`
          : ownerSnapshotText(owner),
      );
      const bar = progress.total > 0 ? progressHooks?.ralphBar() : undefined;
      if (bar) appendProgress(pi, bar);
      return;
    }

    // stop — terminally END the active owner (goal/swarm/graph; ralph's stop
    // stays park). A subcommand, never a prompt: it must not fall through to
    // the <prompt> branch below.
    if (mode !== "ralph" && sub === "stop") {
      const stopped = stopActiveOwnerFor(mode as OwnerKind);
      notify(
        ctx,
        stopped !== undefined
          ? `${definition.label} stopped.`
          : `No active ${definition.label.toLowerCase()}.`,
      );
      return;
    }

    if ((mode === "graph" || mode === "swarm") && sub === "history" && parts.length === 1) {
      notify(ctx, progressHooks?.graphHistory?.() ?? "No agent graph history.");
      return;
    }

    if (sub === "status" || (sub === "" && parts.length <= 1)) {
      const current = gate.current();
      const settings = loadSettings();
      notify(
        ctx,
        `Mode command: ${definition.label}\nLast resolved: ${current ? `${current.mode} (${current.source})` : "none yet"}\n${ownerSnapshotText(owner)}` +
          ((mode === "graph" || mode === "swarm") && progressHooks?.graphStatus?.() ? `\n${progressHooks.graphStatus()}` : "") +
          `\nJudge: ${settings.judge.enabled ? `${settings.judge.provider}/${settings.judge.model} (threshold ${settings.judge.threshold})` : "off"} — default mode: ${settings.defaultMode}` +
          `\nSettings: ~/.pi/agent/settings.json → unipi.longHorizon`,
      );
      // /goal status: estimate progress + summary in a side call (user-only).
      // The estimate is a model call: run it in the background so the input
      // stays free; it posts its progress bar / failure note when done.
      if (mode === "goal" && progressHooks?.goalEstimateOn()) {
        ctx.ui.setStatus?.("lh-progress", "◎ estimating goal progress…");
        void progressHooks
          .estimateGoal(ctx)
          .then((outcome) => {
            if (outcome === "failed") notify(ctx, "Goal progress estimate failed (model unavailable or unparseable reply).");
          })
          .catch(() => notify(ctx, "Goal progress estimate failed."))
          .finally(() => ctx.ui.setStatus?.("lh-progress", undefined));
      }
      return;
    }

    if (sub === "resume") {
      if (owner.getActive()) {
        notify(ctx, `Cannot resume: ${owner.getActive()?.kind} "${owner.getActive()?.label}" is already active.`);
        return;
      }
      const resumed = owner.resume();
      if (!resumed) {
        notify(ctx, "No parked owner to resume.");
        return;
      }
      bus.emit(UNIPI_EVENTS.LONG_HORIZON_OWNER_CHANGED, { event: "resumed", ownerId: resumed.ownerId });
      const resumeMode = resumed.kind === "ralph-loop" ? "ralph" : resumed.kind;
      gate.setExplicit(resumeMode as LhMode);
      // Mid-run: queue it (sendUserMessage without deliverAs throws while streaming, silently).
      await sendHarnessUserMessage(
        pi,
        "Continue the resumed owner from its own durable state; re-read its status before acting.",
        { source: "Long-horizon", title: "Resume", synopsis: "Owner resumed from durable state" },
        isBusy(ctx) ? { deliverAs: "followUp" } : undefined,
      );
      return;
    }

    if (sub === "clear") {
      const active = owner.getActive();
      if (active) {
        const noun = active.kind === "ralph-loop" ? "ralph loop" : active.kind;
        notify(
          ctx,
          active.kind === "ralph-loop"
            ? "A ralph loop is running — /unipi:ralph stop parks it, or /unipi:regular ends it."
            : `A ${noun} is running — use /unipi:${noun} stop to end it.`,
        );
        return;
      }
      const cleared = owner.clearParked();
      notify(
        ctx,
        cleared
          ? `Cleared parked ${cleared.kind} "${cleared.label}".`
          : "Nothing to clear.",
      );
      if (cleared) {
        bus.emit(UNIPI_EVENTS.LONG_HORIZON_OWNER_CHANGED, { event: "cleared", ownerId: cleared.ownerId });
      }
      return;
    }

    // <prompt> — explicit turn override. If an owner is active, suspend it
    // first (suspend-and-switch); the coordinator refuses when the park
    // slot is held and we surface that verbatim.
    if (owner.getActive()) {
      const suspended = owner.suspend(`paused(superseded_by:${mode})`);
      if (!suspended) {
        const parked = owner.getParked();
        notify(
          ctx,
          parked
            ? `${parked.kind} "${parked.label}" is parked — /unipi:${parked.kind === "ralph-loop" ? "ralph" : parked.kind} resume or clear before parking another.`
            : "Cannot switch: the active owner could not be parked.",
        );
        return;
      }
      bus.emit(UNIPI_EVENTS.LONG_HORIZON_OWNER_CHANGED, {
        event: "suspended",
        ownerId: suspended.ownerId,
        reason: `paused(superseded_by:${mode})`,
      });
    }
    gate.setExplicit(mode);
    const prompt = args.trim();
    const collapsed = prompt.replace(/\s+/g, " ").trim();
    const busy = isBusy(ctx);
    await sendHarnessUserMessage(
      pi,
      prompt,
      {
        source: "Long-horizon",
        title: definition.label,
        synopsis: collapsed.length > 80 ? `${collapsed.slice(0, 80)}…` : collapsed,
      },
      busy ? { deliverAs: "followUp" } : undefined,
    );
    if (busy) notify(ctx, `${definition.label} queued — it starts when the current turn ends.`);
  };

  pi.registerCommand("unipi:goal", { description: MODE_DESCRIPTIONS.goal, getArgumentCompletions: goalCompletions, handler: modeHandler("goal") });
  pi.registerCommand("unipi:ralph", { description: MODE_DESCRIPTIONS.ralph, getArgumentCompletions: ralphCompletions, handler: modeHandler("ralph") });
  pi.registerCommand("unipi:swarm", { description: MODE_DESCRIPTIONS.swarm, getArgumentCompletions: graphCompletions, handler: modeHandler("swarm") });
  pi.registerCommand("unipi:graph", { description: MODE_DESCRIPTIONS.graph, getArgumentCompletions: graphCompletions, handler: modeHandler("graph") });
  pi.registerCommand("unipi:regular", {
    description: "Regular mode — stop any active owner and run prompts without long-horizon routing",
    handler: async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
      stopActiveOwnerFor();
      gate.setSessionMode("none");
      notify(ctx, "Regular mode.");
    },
  });

  // UNI-269: the app's mode chip (app-bridge `set_lh_mode`) — switch the
  // session's working mode without sending a prompt.
  registerCommandRunner(LH_MODE_RUNNER, async (_ctx, args) =>
    selectSessionMode(gate, owner, String((args as { mode?: unknown } | undefined)?.mode ?? ""), stopActiveOwnerFor),
  );
}

/** Runner name the app bridge calls for `set_lh_mode` (UNI-269). */
export const LH_MODE_RUNNER = "unipi:lh-mode";

export type SelectModeResult = { ok: true; mode: LhMode } | { ok: false; reason: string };

/**
 * UNI-269: pick the session's working mode from outside the TUI (the app's
 * mode chip), with no prompt. Mirrors the slash commands:
 *  - `none` = /unipi:regular: ends the active owner (terminal) and pins
 *    regular mode.
 *  - a work mode = /unipi:<mode> minus the prompt: an active owner of
 *    another mode is parked first (refused when the park slot is held),
 *    then the mode is sticky for the next turns and shows at once.
 *  - the active owner's own mode is a no-op.
 */
export function selectSessionMode(
  gate: Gate,
  owner: OwnerCoordinator,
  mode: string,
  stopActive: () => string | undefined,
): SelectModeResult {
  if (!isLhMode(mode)) return { ok: false, reason: `unknown mode "${mode}"` };
  if (mode === "none") {
    stopActive();
    gate.setSessionMode("none");
    return { ok: true, mode };
  }
  const active = owner.getActive();
  if (active && modeForOwnerKind(active.kind) === mode) return { ok: true, mode };
  if (active) {
    // A goal pauses with its owner (syncGoalWithOwner on the suspended event).
    const reason = `paused(superseded_by:${mode})`;
    const suspended = owner.suspend(reason);
    if (!suspended) {
      const parked = owner.getParked();
      return {
        ok: false,
        reason: parked
          ? `A ${parked.kind === "ralph-loop" ? "ralph loop" : parked.kind} ("${parked.label}") is already parked — resume or clear it first.`
          : "The running work could not be parked.",
      };
    }
    bus.emit(UNIPI_EVENTS.LONG_HORIZON_OWNER_CHANGED, { event: "suspended", ownerId: suspended.ownerId, reason });
  }
  gate.selectMode(mode);
  return { ok: true, mode };
}
