import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, beforeEach } from "node:test";
import { bus, callCommandRunner, resetBusForTests, UNIPI_EVENTS } from "@pi-unipi/core";
import { GoalMachine } from "../engine/goal-state.js";
import { GoalToolset } from "../tools/goal.js";
import { OwnerCoordinator } from "../owner.js";
import { Gate } from "../gate.js";
import { GoalContinuation } from "../engine/continuation.js";
import { DEFAULT_SETTINGS } from "../settings.js";
import { RalphLoop } from "../engine/ralph.js";
import { parseRalphStartArgs, registerLongHorizonCommands, stopActiveOwner, syncGoalWithOwner } from "../commands.js";

interface Handler {
  handler: (args: string, ctx: never) => Promise<void>;
  getArgumentCompletions?: (prefix: string) => unknown;
}

interface Rig {
  machine: GoalMachine;
  owner: OwnerCoordinator;
  toolset: GoalToolset;
  gate: Gate;
  continuation: GoalContinuation;
  notifications: string[];
  sent: string[];
  events: Array<{ name: string; payload: Record<string, unknown> }>;
  run: (command: string, args?: string) => Promise<void>;
  tool: (name: string, params: Record<string, unknown>) => Promise<string>;
  completions: (command: string, prefix: string) => unknown;
  idle: { value: boolean };
  sentOptions: unknown[];
}

function rig(): Rig {
  const dir = mkdtempSync(join(tmpdir(), "lh-cmds-"));
  const machine = new GoalMachine({ statePath: () => join(dir, "goal.json") });
  // Production wiring (index.ts): owner park/resume/clear drives the goal machine.
  const owner = new OwnerCoordinator({ statePath: () => join(dir, "owner.json"), onChange: (_s, event) => syncGoalWithOwner(event, machine) });
  const toolset = new GoalToolset({ machine, owner });
  const gate = new Gate({ owner, loadSettings: () => DEFAULT_SETTINGS, env: {} });
  const notifications: string[] = [];
  const sent: string[] = [];
  const sentOptions: unknown[] = [];
  const events: Array<{ name: string; payload: Record<string, unknown> }> = [];
  const commands = new Map<string, Handler>();
  const tools = new Map<string, { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> }>();
  const pi = {
    registerCommand: (name: string, options: Handler) => {
      commands.set(name, options);
    },
    registerTool: (definition: { name: string; execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> }) => {
      tools.set(definition.name, definition);
    },
    on: () => () => undefined,
    sendUserMessage: (text: string, options?: unknown) => {
      sent.push(text);
      sentOptions.push(options);
    },
    events: { emit: (name: string, payload: Record<string, unknown>) => events.push({ name, payload }) },
  } as never;
  resetBusForTests();
  // commands.ts publishes owner transitions via the bus now.
  bus.on(pi as Parameters<typeof bus.on>[0], UNIPI_EVENTS.LONG_HORIZON_OWNER_CHANGED, (payload) => {
    events.push({ name: UNIPI_EVENTS.LONG_HORIZON_OWNER_CHANGED, payload: payload as Record<string, unknown> });
  });
  toolset.register(pi as Parameters<GoalToolset["register"]>[0]);
  registerLongHorizonCommands(pi, gate, owner, undefined, undefined, machine, toolset);
  const continuation = new GoalContinuation({
    machine,
    toolset,
    owner,
    verifier: { evaluate: async () => { throw new Error("verifier unbound"); } },
    send: (message: string) => {
      sent.push(message);
    },
  });
  const idle = { value: true };
  const ctx = { hasUI: true, isIdle: () => idle.value, ui: { notify: (text: string) => notifications.push(text) } } as never;
  return {
    machine,
    owner,
    toolset,
    gate,
    continuation,
    notifications,
    sent,
    events,
    idle,
    sentOptions,
    run: async (command: string, args = "") => {
      const handler = commands.get(command)?.handler;
      assert.ok(handler, `command ${command} not registered`);
      await handler(args, ctx);
    },
    tool: async (name: string, params: Record<string, unknown>) => {
      const definition = tools.get(name);
      assert.ok(definition, `tool ${name} not registered`);
      const result = await definition.execute("test-call", params);
      return result.content.map((part) => part.text).join("");
    },
    completions: (command: string, prefix: string) => commands.get(command)?.getArgumentCompletions?.(prefix),
  };
}

/** Start a goal + its owner the way create_goal does. */
function startGoal(rig: Rig, objective = "ship the fix"): void {
  rig.machine.create(objective);
  rig.owner.activate("goal", objective);
}

function ownerChangedEvents(rig: Rig): Array<Record<string, unknown>> {
  return rig.events.filter((event) => event.name === "unipi:long-horizon:owner:changed").map((event) => event.payload);
}

test("stop ends the active goal terminally, drops the pending proposal, and the loop stays quiet", async () => {
  const r = rig();
  startGoal(r);
  assert.equal((await r.tool("update_goal", { mode: "status", status: "complete" })).includes("Completion proposed"), true);
  assert.notEqual(r.toolset.peekProposal(), null);

  await r.run("unipi:goal", "stop");

  assert.deepEqual(r.notifications, ["Goal stopped."]);
  assert.equal(r.owner.getActive(), undefined);
  assert.equal(r.owner.snapshot().history[0]?.terminalReason, "stopped(user_requested)");
  const goal = r.machine.get();
  assert.equal(goal?.status, "complete");
  assert.equal(goal?.reason, "complete(user_requested)");
  assert.equal(r.toolset.peekProposal(), null, "pending completion proposal discarded");
  assert.equal(r.sent.length, 0, "no chat message and no continuation follow-up");
  const stopped = ownerChangedEvents(r).at(-1);
  assert.equal(stopped?.event, "stopped");
  assert.equal(stopped?.kind, "goal");

  // The continuation driver has nothing to drive: settle a turn anyway.
  const decision = await r.continuation.onTurnEnd({ toolCalls: 3, changedFiles: [], commands: [], recentTail: [] });
  assert.deepEqual(decision, { action: "none", reason: "no-active-goal" });
  assert.equal(r.sent.length, 0);
});

test("stop with nothing active only notifies", async () => {
  const r = rig();
  await r.run("unipi:goal", "stop");
  assert.deepEqual(r.notifications, ["No active goal."]);
  assert.equal(ownerChangedEvents(r).length, 0);
  assert.equal(r.sent.length, 0, "stop is never sent as a chat message");
});

test("stop only ends an owner of its own mode; swarm stop leaves a goal alone", async () => {
  const r = rig();
  startGoal(r);
  await r.run("unipi:swarm", "stop");
  assert.deepEqual(r.notifications, ["No active swarm."]);
  assert.notEqual(r.owner.getActive(), undefined);
});

test("stop works for swarm owners and pins regular mode", async () => {
  const r = rig();
  r.owner.activate("swarm", "fan out");
  await r.run("unipi:swarm", "stop");
  assert.deepEqual(r.notifications, ["Swarm stopped."]);
  assert.equal(r.owner.getActive(), undefined);
  const state = await r.gate.resolveForTurn("hello");
  assert.equal(state.mode, "none");
  assert.equal(state.source, "explicit");
  assert.equal(state.sticky, true);
});

test("stop is a subcommand, not a prompt — it never reaches sendUserMessage", async () => {
  const r = rig();
  startGoal(r);
  await r.run("unipi:goal", "stop");
  await r.run("unipi:graph", "stop");
  await r.run("unipi:swarm", "stop");
  assert.equal(r.sent.length, 0);
});

test("clear while an owner is active only hints and clears nothing", async () => {
  const r = rig();
  startGoal(r);
  await r.run("unipi:goal", "clear");
  assert.match(r.notifications[0] ?? "", /A goal is running — use \/unipi:goal stop to end it\./);
  assert.notEqual(r.owner.getActive(), undefined, "active owner untouched");
  assert.deepEqual(ownerChangedEvents(r), []);
});

test("clear with nothing anywhere says so", async () => {
  const r = rig();
  await r.run("unipi:goal", "clear");
  assert.deepEqual(r.notifications, ["Nothing to clear."]);
});

test("clear still drops a parked owner", async () => {
  const r = rig();
  startGoal(r);
  assert.notEqual(r.owner.suspend("paused(user_requested)"), undefined);
  await r.run("unipi:goal", "clear");
  assert.match(r.notifications[0] ?? "", /^Cleared parked goal/);
  assert.equal(r.owner.getParked(), undefined);
});

test("/unipi:regular stops any active owner (including ralph-loop) and pins none for the session", async () => {
  const r = rig();
  r.owner.activate("ralph-loop", "grind");
  assert.equal(r.owner.getActive()?.kind, "ralph-loop");

  await r.run("unipi:regular");

  assert.deepEqual(r.notifications, ["Regular mode."]);
  assert.equal(r.owner.getActive(), undefined);
  assert.equal(r.owner.snapshot().history[0]?.kind, "ralph-loop");
  const first = await r.gate.resolveForTurn("fix the bug");
  assert.equal(first.mode, "none");
  assert.equal(first.source, "explicit");
  // Sticky: later turns stay regular without a new command.
  const second = await r.gate.resolveForTurn("another prompt");
  assert.equal(second.mode, "none");
  assert.equal(second.source, "explicit");
});

test("an explicit mode command escapes the regular latch", async () => {
  const r = rig();
  await r.run("unipi:regular");
  await r.run("unipi:goal", "work on the thing");
  const state = await r.gate.resolveForTurn("continue");
  assert.equal(state.mode, "goal");
  assert.equal(state.sticky, undefined);
});

test("goal completions advertise stop", () => {
  const r = rig();
  const items = r.completions("unipi:goal", "s") as Array<{ value: string }>;
  assert.ok(items.some((item) => item.value === "stop"), "stop offered among s* subcommands");
});

test("UNI-277: typed ralph/goal prompts get no empty completion that Enter would apply", () => {
  const r = rig();
  for (const command of ["unipi:ralph", "unipi:goal", "unipi:swarm", "unipi:graph"]) {
    const typed = r.completions(command, "fix the flaky test") as Array<{ value: string }>;
    assert.ok(!typed.some((item) => item.value === ""), `${command}: no "" item once text is typed`);
  }
  const empty = r.completions("unipi:ralph", "") as Array<{ value: string }>;
  assert.ok(empty.some((item) => item.value === "start "), "subcommands still listed on an empty argument");
});

test("mid-run a mode prompt is queued as a follow-up (a plain send would be dropped)", async () => {
  const r = rig();
  r.idle.value = false;
  await r.run("unipi:goal", "ship it");
  assert.deepEqual(r.sentOptions.at(-1), { deliverAs: "followUp" });
  assert.match(r.notifications.at(-1) ?? "", /queued/);
  r.idle.value = true;
  await r.run("unipi:swarm", "fan out");
  assert.equal(r.sentOptions.at(-1), undefined);
});

// ── UNI-269: the app's mode chip (unipi:lh-mode runner) ──────────────────

async function selectMode(mode: string): Promise<{ ok: boolean; mode?: string; reason?: string }> {
  const out = await callCommandRunner<{ ok: boolean; mode?: string; reason?: string }>("unipi:lh-mode", {}, { mode });
  assert.ok(out.found, "unipi:lh-mode runner registered");
  return out.result!;
}

test("UNI-269: picking a mode with no owner shows it at once and sticks for the next turns", async () => {
  const r = rig();
  const states: string[] = [];
  const gate = r.gate as unknown as { deps: { onDisplayChanged?: () => void } };
  gate.deps.onDisplayChanged = () => states.push(r.gate.displayMode());
  assert.deepEqual(await selectMode("graph"), { ok: true, mode: "graph" });
  assert.equal(r.gate.displayMode(), "graph", "display flips before any turn");
  assert.deepEqual(states, ["graph"]);
  assert.deepEqual(r.sent, [], "no prompt is sent");
  const turn = await r.gate.resolveForTurn("do the thing");
  assert.equal(turn.mode, "graph");
  assert.equal(turn.source, "explicit");
});

test("UNI-269: none ends the active owner and pins regular", async () => {
  const r = rig();
  startGoal(r);
  assert.deepEqual(await selectMode("none"), { ok: true, mode: "none" });
  assert.equal(r.owner.getActive(), undefined);
  assert.equal(r.owner.getParked(), undefined, "terminal, not parked");
  assert.equal(r.gate.displayMode(), "none");
  assert.equal((await r.gate.resolveForTurn("x")).mode, "none");
});

test("UNI-269: switching away from an active owner parks it (and pauses a goal)", async () => {
  const r = rig();
  startGoal(r);
  assert.deepEqual(await selectMode("swarm"), { ok: true, mode: "swarm" });
  assert.equal(r.owner.getActive(), undefined);
  assert.equal(r.owner.getParked()?.kind, "goal");
  assert.equal(r.machine.get()?.status, "paused");
  assert.equal(r.gate.displayMode(), "swarm");
  assert.ok(ownerChangedEvents(r).some((e) => e.event === "suspended"));
});

test("UNI-269: the active owner's own mode is a no-op; a held park slot refuses; garbage is refused", async () => {
  const r = rig();
  r.owner.activate("graph", "g1");
  assert.deepEqual(await selectMode("graph"), { ok: true, mode: "graph" });
  assert.equal(r.owner.getActive()?.kind, "graph");
  r.owner.suspend("paused(user_requested)");
  r.owner.activate("swarm", "s1");
  const refused = await selectMode("goal");
  assert.equal(refused.ok, false);
  assert.match(refused.reason ?? "", /graph \("g1"\) is already parked/);
  assert.equal(r.owner.getActive()?.kind, "swarm", "the active owner keeps the session");
  assert.deepEqual(await selectMode("plan"), { ok: false, reason: 'unknown mode "plan"' });
});

test("stopping a ralph loop also ends its checklist goal (a later /unipi:goal must not resume it)", () => {
  const dir = mkdtempSync(join(tmpdir(), "lh-stop-ralph-"));
  const owner = new OwnerCoordinator({ statePath: () => join(dir, "owner.json") });
  const machine = new GoalMachine({ statePath: () => join(dir, "goal.json") });
  const gate = new Gate({ owner, loadSettings: () => DEFAULT_SETTINGS });
  machine.create("Complete every checklist item in chores.md");
  owner.activate("ralph-loop", "chores");
  const pi = { getActiveTools: () => [], setActiveTools: () => undefined } as never;
  assert.ok(stopActiveOwner(pi, gate, owner, machine));
  assert.equal(owner.getActive(), undefined);
  assert.notEqual(machine.get()?.status, "active");
  rmSync(dir, { recursive: true, force: true });
});

// ── #47: a parked goal never keeps driving ───────────────────────────────

test("#47: /unipi:swarm <prompt> mid-goal pauses the goal; no continuation while parked; resume restores it", async () => {
  const r = rig();
  startGoal(r, "create two files");
  const goalId = r.machine.get()!.goalId;
  r.machine.markKickoffDelivered(goalId);

  await r.run("unipi:swarm", "Reply only with PARK_SWITCH_OK.");
  assert.equal(r.owner.getParked()?.kind, "goal");
  assert.equal(r.machine.get()?.status, "paused");
  assert.equal(r.machine.get()?.reason, "paused(superseded)");

  const sentBefore = r.sent.length;
  const decision = await r.continuation.onTurnEnd({ toolCalls: 3, changedFiles: [], commands: [], recentTail: [] });
  assert.deepEqual(decision, { action: "none", reason: "no-active-goal" });
  assert.equal(r.sent.length, sentBefore, "no Goal · Continuation dispatched for the parked goal");

  await r.run("unipi:goal", "resume");
  assert.equal(r.owner.getActive()?.kind, "goal");
  assert.equal(r.machine.get()?.status, "active");
  assert.equal(r.machine.get()?.goalId, goalId, "same goal resumed");
  const resumed = await r.continuation.onTurnEnd({ toolCalls: 1, changedFiles: [], commands: [], recentTail: [] });
  assert.equal(resumed.action, "continue");
});

test("#47: a refused switch (park slot held) leaves the goal active and owned", async () => {
  const r = rig();
  r.owner.activate("graph", "g1");
  r.owner.suspend("paused(user_requested)");
  startGoal(r);
  await r.run("unipi:swarm", "do something else");
  assert.equal(r.owner.getActive()?.kind, "goal");
  assert.equal(r.machine.get()?.status, "active");
});

test("#47: a goal settled by a non-goal owner's turn is never driven", async () => {
  const r = rig();
  r.machine.create("recorded but not driving");
  r.machine.markKickoffDelivered(r.machine.get()!.goalId);
  r.owner.activate("swarm", "s1");
  const decision = await r.continuation.onTurnEnd({ toolCalls: 2, changedFiles: [], commands: [], recentTail: [] });
  assert.deepEqual(decision, { action: "none", reason: "no-active-goal" });
  assert.equal(r.machine.get()?.turn, 0);
});

test("#47: clearing a parked goal ends it, so a new goal can start", async () => {
  const r = rig();
  startGoal(r);
  await r.run("unipi:swarm", "switch");
  await r.run("unipi:goal", "clear");
  assert.equal(r.owner.getParked(), undefined);
  assert.equal(r.machine.get()?.status, "complete");
  assert.equal(r.machine.create("next goal").kind, "created");
});

// ── #48: ralph start keeps the markdown structure ────────────────────────

test("#48: parseRalphStartArgs keeps newlines, headings, indentation and code fences", () => {
  const rows = parseRalphStartArgs(" lh-md-smoke\n- [ ] Task A\n- [ ] Task B\n- [ ] Task C");
  assert.deepEqual(rows, { name: "lh-md-smoke", content: "- [ ] Task A\n- [ ] Task B\n- [ ] Task C" });

  const structured = "# Phase 1\n\n- [ ] Task A\n  - [ ] nested  two  spaces\n\n## Phase 2\n\n```sh\nnpm test\n```\n- [ ] Task C";
  assert.equal(parseRalphStartArgs(` "my loop"\n${structured}\n`)?.content, structured);
  assert.equal(parseRalphStartArgs(` "my loop"\n${structured}`)?.name, "my loop");

  const crlf = parseRalphStartArgs(" win\r\n- [ ] A\r\n- [ ] B\r\n");
  assert.equal(crlf?.content, "- [ ] A\n- [ ] B");
  assert.equal(parseRalphStartArgs(" one - [ ] inline")?.content, "- [ ] inline");

  assert.deepEqual(parseRalphStartArgs(" plan --file PLAN.md"), { name: "plan", content: "", file: "PLAN.md" });
  assert.deepEqual(parseRalphStartArgs(' plan --file "docs/my plan.md" '), { name: "plan", content: "", file: "docs/my plan.md" });
  assert.equal(parseRalphStartArgs("   "), undefined);
});

test("#48: /unipi:ralph start writes the multiline checklist verbatim; --file reads a workspace file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lh-ralph-start-"));
  const machine = new GoalMachine({ statePath: () => join(dir, "goal.json") });
  const owner = new OwnerCoordinator({ statePath: () => join(dir, "owner.json") });
  const gate = new Gate({ owner, loadSettings: () => DEFAULT_SETTINGS, env: {} });
  const ralph = new RalphLoop({ machine, owner, ralphDir: () => join(dir, "ralph"), send: () => undefined });
  const commands = new Map<string, Handler>();
  const pi = { registerCommand: (name: string, options: Handler) => commands.set(name, options), on: () => () => undefined } as never;
  registerLongHorizonCommands(pi, gate, owner, ralph, undefined, machine);
  const notes: string[] = [];
  const ctx = { hasUI: true, cwd: dir, isIdle: () => true, ui: { notify: (text: string) => notes.push(text) } } as never;
  const run = (args: string) => commands.get("unipi:ralph")!.handler(args, ctx);

  const markdown = "# Phase 1\n\n- [ ] Task A\n- [ ] Task B\n\n## Phase 2\n\n- [ ] Task C";
  await run(`start lh-md-smoke\n${markdown}`);
  assert.equal(readFileSync(ralph.taskFilePath("lh-md-smoke"), "utf-8"), markdown);
  assert.equal(ralph.progressSummary().total, 3);

  // Finish it so a second loop can start, then start one from a file.
  owner.finish("stopped(test)");
  machine.clear();
  writeFileSync(join(dir, "PLAN.md"), "- [ ] one\r\n- [ ] two\r\n");
  await run("start from-file --file PLAN.md");
  assert.equal(readFileSync(ralph.taskFilePath("from-file"), "utf-8"), "- [ ] one\n- [ ] two");
  assert.equal(ralph.progressSummary().total, 2);

  owner.finish("stopped(test)");
  machine.clear();
  await run("start missing --file nope.md");
  assert.match(notes.at(-1) ?? "", /cannot read .*nope\.md/);
  rmSync(dir, { recursive: true, force: true });
});
