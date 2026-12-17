import { expect, it } from "vitest";
import { presentInteraction, rowTimeline } from "./presentation.js";
import type { PendingInteraction } from "./vendor/zcode/packages/shared/src/zcode-protocol-v4/snapshot.js";
const question: PendingInteraction = {
  interactionId: "question-1",
  kind: "userInput",
  anchorRowId: 1,
  createdAt: 1,
  payload: {
    kind: "userInput",
    prompt: "Choose",
    freeText: true,
    questions: [
      {
        question: "First",
        header: "a",
        options: [{ value: "native-one", label: "One" }],
      },
      {
        question: "Second",
        header: "b",
        multiSelect: true,
        options: [
          { value: "x", label: "X" },
          { value: "y", label: "Y" },
        ],
      },
    ],
  },
};
it("preserves native values for multiple questions and accepts explicit empty/free text answers", () => {
  const p = presentInteraction(question)!;
  expect(
    p.answer({
      behavior: "allow",
      updatedInput: { answers: { a: "One", b: "X, Y" } },
    }),
  ).toMatchObject({
    action: "accept",
    content: {
      answer_0: "native-one",
      answer_1: ["x", "y"],
      answers: { First: ["native-one"], Second: ["x", "y"] },
    },
  });
  expect(
    p.answer({
      behavior: "allow",
      updatedInput: { answers: { a: "", b: "free text" } },
    }),
  ).toMatchObject({
    content: { answers: { First: [], Second: ["free text"] } },
  });
});
it.each([false, true])(
  "distinguishes decline and cancel (interrupt=%s)",
  (interrupt) => {
    expect(
      presentInteraction(question)!.answer({ behavior: "deny", interrupt }),
    ).toEqual({ action: interrupt ? "cancel" : "decline" });
  },
);
it("declines each interaction with its first deny action, without interrupting", () => {
  const permission = presentInteraction({
    interactionId: "p",
    kind: "permission",
    anchorRowId: 1,
    createdAt: 1,
    payload: {
      kind: "permission",
      toolCallId: "t",
      toolName: "CreateWorkflow",
      summary: "create",
      detail: {},
      options: [
        { optionId: "allowOnce", label: "Once", kind: "allowOnce" },
        { optionId: "deny", label: "Deny", kind: "deny" },
        {
          optionId: "workflowRefine",
          label: "Refine",
          kind: "custom",
          response: { decision: "deny" },
        },
      ],
    },
  })!;
  expect(permission.decline).toEqual({ optionId: "deny" });
  const plan = presentInteraction({
    ...question,
    payload: {
      kind: "userInput",
      prompt: "Review",
      freeText: true,
      input: { plan: "# Plan" },
      schema: { interaction: "plan_approval", toolName: "ExitPlanMode" },
      questions: [
        {
          question: "Approve?",
          header: "Plan",
          options: [{ value: "approve", label: "Approve" }],
        },
      ],
    },
  })!;
  expect(plan.decline).toEqual(
    plan.answer({ behavior: "deny", selectedActionId: "dismiss:question-1" }),
  );
  const asked = presentInteraction(question)!;
  expect(asked.decline).toEqual(asked.answer({ behavior: "deny" }));
  expect(asked.decline).toEqual({ action: "decline" });
});
it("does not offer full access as allow once", () => {
  const p = presentInteraction({
    interactionId: "p",
    kind: "permission",
    anchorRowId: 1,
    createdAt: 1,
    payload: {
      kind: "permission",
      toolCallId: "t",
      toolName: "Bash",
      summary: "run",
      detail: { command: "pwd" },
      options: [
        { optionId: "once", label: "Once", kind: "allowOnce" },
        { optionId: "deny", label: "Deny", kind: "deny" },
      ],
      fullAccessOption: {
        optionId: "fullAccess",
        label: "Full access",
        kind: "custom",
      },
    },
  })!;
  expect(p.request.actions?.map((a) => a.id)).toEqual(["once", "deny"]);
  expect(() =>
    p.answer({ behavior: "allow", selectedActionId: "fullAccess" }),
  ).toThrow();
  expect(p.answer({ behavior: "allow", selectedActionId: "once" })).toEqual({
    optionId: "once",
  });
});
it("marks bounded tool output as truncated", () => {
  const row: any = {
    rowId: 1,
    turnId: "p",
    productTurnId: "p",
    entityId: "t",
    createdAt: 1,
    createdAtSeq: 1,
    kind: "toolCall",
    toolCallId: "t",
    toolName: "Bash",
    status: "success",
    inputText: "",
    input: { command: "pwd" },
    output: {
      text: "head and tail",
      truncated: { totalBytes: 90000, ref: "artifact:x" },
    },
  };
  const item = rowTimeline(row);
  expect(item).toMatchObject({
    status: "completed",
    metadata: { truncated: true },
    detail: {
      output: expect.stringContaining("full result has not been loaded"),
    },
  });
});

const hookRow = (executions: Record<string, unknown>[], state = "completed") =>
  ({
    rowId: 7,
    turnId: "p",
    productTurnId: "p",
    entityId: "hook",
    createdAt: 1,
    createdAtSeq: 1,
    kind: "hookInvocation",
    hookInvocationId: "hook",
    hookEventName: "PreToolUse",
    hookCount: executions.length,
    state,
    startedAt: 1,
    lane: "toolBefore",
    executions: executions.map((execution, hookIndex) => ({
      hookRunId: `run-${hookIndex}`,
      hookIndex,
      didExecute: true,
      state: "completed",
      startedAt: 1,
      sourceKind: "plugin",
      ...execution,
    })),
  }) as any;

it("hides running and successful hooks", () => {
  expect(
    rowTimeline(
      hookRow([{ displayName: "check", state: "running" }], "running"),
    ),
  ).toBeUndefined();
  expect(
    rowTimeline(
      hookRow([
        { displayName: "check", outcome: "success" },
        { displayName: "skipped", didExecute: false, outcome: "blocked" },
      ]),
    ),
  ).toBeUndefined();
});

it("reports a finished hook that did not succeed once, with the worst level", () => {
  expect(
    rowTimeline(
      hookRow([
        { displayName: "check", outcome: "success" },
        { displayName: "guard", outcome: "blocked", blockReason: "No rm" },
      ]),
    ),
  ).toEqual({
    id: "zcode:row:7",
    type: "notification",
    level: "warning",
    message: "PreToolUse hook blocked: guard (No rm)",
  });
  expect(
    rowTimeline(
      hookRow(
        [
          { displayName: "slow", outcome: "timed_out" },
          { displayName: "lint", state: "failed" },
        ],
        "failed",
      ),
    ),
  ).toMatchObject({
    level: "error",
    message: "PreToolUse hook timed out: slow; failed: lint",
  });
});

it("reports context compaction only when it ends", () => {
  const marker = (status: string) =>
    ({
      rowId: 8,
      turnId: "p",
      createdAt: 1,
      createdAtSeq: 1,
      kind: "timelineMarker",
      marker: { type: "compact", origin: "auto", status },
    }) as any;
  expect(rowTimeline(marker("running"))).toBeUndefined();
  expect(rowTimeline(marker("success"))).toMatchObject({
    type: "notification",
    message: "Context compaction: success",
  });
});

it("reports a goal verification only when it ends", () => {
  const marker = (outcome: string, detail?: string) =>
    ({
      rowId: 9,
      turnId: "p",
      createdAt: 1,
      createdAtSeq: 1,
      kind: "timelineMarker",
      marker: { type: "goalVerify", iteration: 1, outcome, detail },
    }) as any;
  expect(rowTimeline(marker("running"))).toBeUndefined();
  expect(rowTimeline(marker("notSatisfied", "goal.txt is missing"))).toEqual({
    id: "zcode:row:9",
    type: "notification",
    level: "info",
    message: "Goal verification: notSatisfied — goal.txt is missing",
  });
});

it("reports model changes with providers and without the reasoning level", () => {
  const marker = (change: object) =>
    ({
      rowId: 9,
      turnId: "p",
      createdAt: 1,
      createdAtSeq: 1,
      kind: "timelineMarker",
      marker: { type: "modelChange", ...change },
    }) as any;
  expect(
    rowTimeline(
      marker({ toProvider: "magpie", toModel: "GLM-5.3-Flash", toThought: "" }),
    ),
  ).toMatchObject({
    type: "notification",
    message: "Using magpie/GLM-5.3-Flash",
  });
  expect(
    rowTimeline(
      marker({
        fromProvider: "magpie",
        fromModel: "GLM-5.3-Flash",
        toProvider: "magpie",
        toModel: "auto/glm-5.3-flash",
        toThought: "max",
      }),
    ),
  ).toMatchObject({
    type: "notification",
    message: "Model switched magpie/GLM-5.3-Flash → magpie/auto/glm-5.3-flash",
  });
});

// ZCode 3.18 keeps a frame whose row it cannot parse and puts a placeholder in
// its place (`displayConversationRowSchema`).
it("shows a row that ZCode's schemas could not read as a warning", () => {
  expect(
    rowTimeline({
      kind: "unreadable",
      rowId: 10,
      turnId: "p",
      createdAt: 1,
      createdAtSeq: 1,
      sourceKind: "futureRow",
    }),
  ).toEqual({
    id: "zcode:row:10",
    type: "notification",
    level: "warning",
    message:
      "Part of this ZCode conversation cannot be shown (futureRow). Update the ZCode Provider plugin to show it.",
  });
});

it("reports the worktree of a task that ZCode Desktop started in one", () => {
  expect(
    rowTimeline({
      rowId: 11,
      turnId: "p",
      productTurnId: "p",
      entityId: "e",
      createdAt: 1,
      createdAtSeq: 1,
      kind: "timelineMarker",
      marker: {
        type: "worktreeCreated",
        path: "/work/.zcode/worktrees/task",
        sha: "0123456789abcdef0123",
        ref: null,
        output: "",
      },
    } as any),
  ).toMatchObject({
    type: "notification",
    message:
      "ZCode created the worktree /work/.zcode/worktrees/task at 0123456789ab.",
  });
});

it("does not present a plugin installation offer", () => {
  expect(
    presentInteraction({
      interactionId: "install-1",
      kind: "pluginInstall",
      anchorRowId: null,
      createdAt: 1,
      payload: {
        kind: "pluginInstall",
        pluginId: "design@zcode-plugins-official",
        name: "design",
        reason: "Design checks",
        action: "install",
        scope: "user",
        toolCallId: "tool-1",
      },
    }),
  ).toBeUndefined();
});

it("names another ZCode session or an extension that sent input", () => {
  const input = (source: object) =>
    rowTimeline({
      rowId: 12,
      turnId: "p",
      productTurnId: "p",
      entityId: "e",
      createdAt: 1,
      createdAtSeq: 1,
      kind: "userInput",
      origin: "realUser",
      text: "Run the tests",
      source,
    } as any);
  expect(input({ kind: "session", sessionId: "sess_1" })).toEqual({
    id: "zcode:row:12",
    type: "notification",
    level: "info",
    message: "ZCode session sess_1 sent: Run the tests",
  });
  expect(input({ kind: "extension", pluginId: "acme" })).toMatchObject({
    type: "notification",
    message: "ZCode extension acme sent: Run the tests",
  });
  // A plugin view in Desktop sends for the user.
  expect(
    input({ kind: "pluginUi", pluginId: "acme", toolCallId: "t" }),
  ).toMatchObject({ type: "user_message", text: "Run the tests" });
});
it("gives a real user message a file rewind token keyed by its entity", () => {
  const row = (overrides: Record<string, unknown> = {}) =>
    ({
      rowId: 14,
      turnId: "p",
      productTurnId: "p",
      entityId: "entity-14",
      createdAt: 1,
      createdAtSeq: 1,
      kind: "userInput",
      origin: "realUser",
      text: "Change the note",
      ...overrides,
    }) as any;
  expect(rowTimeline(row())).toMatchObject({
    type: "user_message",
    messageId: "entity-14",
    revertToken: { version: 1, entityId: "entity-14" },
  });
  // Input that did not start a user turn is not a message to rewind.
  expect(rowTimeline(row({ origin: "goalContinuation" }))).toMatchObject({
    type: "notification",
  });
  expect(
    rowTimeline(row({ entityId: undefined, sourceCommandId: "cmd" })),
  ).not.toHaveProperty("revertToken");
});
