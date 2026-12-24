import { afterEach, expect, it, vi } from "vitest";
import type {
  ProviderEvent,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import type { TurnHeaderRow } from "../server/vendor/zcode/packages/shared/src/zcode-protocol-v4/rows.js";
import { providerFixture } from "./provider-fixture.js";
import { completeTurn } from "./fake-host.js";
import { AdapterError } from "../server/errors.js";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function fixture(...args: Parameters<typeof providerFixture>) {
  const f = await providerFixture(...args);
  cleanups.push(f.close);
  return f;
}
it("accepts only after ACK even if rows and terminal state arrive first", async () => {
  const f = await fixture();
  await f.open();
  f.host.afterAdmit = () => completeTurn(f.host);
  await f.prompt();
  await f.wait((e) => e.type === "session.turn" && e.state === "completed");
  const ack = f.events.findIndex((e) => e.type === "session.prompt_result");
  expect(
    f.events.findIndex(
      (e) => e.type === "session.turn" && e.state === "started",
    ),
  ).toBeGreaterThan(ack);
  expect(
    f.events.filter((e) => e.type === "session.prompt_result"),
  ).toHaveLength(1);
  expect(
    f.events.filter(
      (e) => e.type === "session.turn" && e.state === "completed",
    ),
  ).toHaveLength(1);
});
it("hides the shared Browser and Computer Use tool and the Session tools that start work from every input", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  expect(await f.prompt("m2", "guide")).toMatchObject({
    result: { type: "steer" },
  });
  await completeTurn(f.host);
  const payloads = f.host.calls
    .filter((c) => c.params?.envelope?.type === "sendText")
    .map((c) => c.params.envelope.payload);
  expect(payloads).toHaveLength(2);
  for (const payload of payloads)
    expect(payload.toolDisallowlist).toEqual([
      "mcp__node_repl__js",
      "CreateSession",
      "ForkSession",
      "SendToSession",
      "InterruptSession",
    ]);
});
it("aggregates guide input and emits complete row snapshots with stable IDs", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  await f.host.append({
    ...f.host.rowBase(),
    kind: "assistantText",
    text: "a",
    state: "streaming",
  });
  const row = f.host.state.rows.window.at(-1)!;
  await f.host.deltas([
    { op: "row.delta", rowId: row.rowId, path: "text", append: "b" },
  ]);
  const second = await f.prompt("m2", "guide");
  expect(second).toMatchObject({ result: { type: "steer" } });
  await completeTurn(f.host);
  const items = f.events.filter(
    (e) => e.type === "timeline.item" && e.item.type === "assistant_message",
  );
  expect(
    items
      .slice(0, 2)
      .map((e) => (e.type === "timeline.item" ? e.item : undefined)),
  ).toMatchObject([
    { id: `zcode:row:${row.rowId}`, text: "a" },
    { id: `zcode:row:${row.rowId}`, text: "ab" },
  ]);
  expect(
    f.events.filter(
      (e) => e.type === "session.turn" && e.state === "completed",
    ),
  ).toHaveLength(1);
});
it("preserves native row timestamps during replay, live updates and resume", async () => {
  const f = await fixture();
  const createdAt = Date.parse("2026-01-02T03:04:05.000Z");
  const original = {
    ...f.host.rowBase(),
    createdAt,
    kind: "assistantText" as const,
    text: "Earlier response",
    state: "complete" as const,
  };
  await f.host.append(original);
  await f.open();
  const replay = await f.wait(
    (e) =>
      e.type === "timeline.item" && e.item.id === `zcode:row:${original.rowId}`,
  );
  expect(replay).toMatchObject({
    timestamp: new Date(createdAt).toISOString(),
  });
  await f.prompt();
  const live = {
    ...f.host.rowBase(),
    createdAt: createdAt + 60_000,
    kind: "assistantText" as const,
    text: "Live",
    state: "streaming" as const,
  };
  await f.host.append(live);
  await f.host.deltas([
    { op: "row.delta", rowId: live.rowId, path: "text", append: " response" },
  ]);
  const updates = f.events.filter(
    (e) =>
      e.type === "timeline.item" && e.item.id === `zcode:row:${live.rowId}`,
  );
  expect(updates).toHaveLength(2);
  for (const event of updates)
    expect(event).toMatchObject({
      timestamp: new Date(live.createdAt).toISOString(),
    });
  await completeTurn(f.host);
  const persisted = f.events.find((e) => e.type === "session.opened");
  if (persisted?.type !== "session.opened")
    throw new Error("Missing persistence");
  await f.send({
    type: "session.close",
    sessionId: "public",
    requestId: "close",
  });
  f.events.length = 0;
  await f.open({}, persisted.persistence);
  expect(
    await f.wait(
      (e) =>
        e.type === "timeline.item" && e.item.id === `zcode:row:${live.rowId}`,
    ),
  ).toMatchObject({ timestamp: new Date(live.createdAt).toISOString() });
});
it("does not infer queue consumption from disappearance", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  f.host.deferConsumption = true;
  await f.prompt("m2", "queued");
  const item = f.host.state.queue.items[0]!;
  await f.host.deltas([
    { op: "state.updated", patch: { queue: { autoDrain: true, items: [] } } },
  ]);
  await f.host.finish();
  expect(
    f.events.some((e) => e.type === "session.turn" && e.state === "completed"),
  ).toBe(false);
  await f.host.consume(item.sourceCommandId, "queued");
  await completeTurn(f.host);
  expect(
    f.events.filter(
      (e) => e.type === "session.turn" && e.state === "completed",
    ),
  ).toHaveLength(1);
});
it("never resends an input with an unknown admission result", async () => {
  const f = await fixture();
  await f.open();
  f.host.failAdmission = "unknown";
  expect(await f.prompt()).toMatchObject({ result: { type: "failed" } });
  expect(
    f.host.calls.filter((c) => c.params?.envelope?.type === "sendText"),
  ).toHaveLength(1);
  expect(f.events.some((e) => e.type === "session.runtime_failed")).toBe(true);
});
it("rejects failed admission without destroying a running turn", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  f.host.failAdmission = "rejected";
  expect(await f.prompt("m2")).toMatchObject({ result: { type: "failed" } });
  expect(f.host.closed).toBe(false);
  await completeTurn(f.host);
});
it("targets stop by foreground execution ID and cancels queued input", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  const target = f.host.activeProductTurn;
  f.host.deferConsumption = true;
  await f.prompt("m2");
  await f.send({
    type: "session.interrupt",
    sessionId: "public",
    requestId: "stop",
  });
  await f.wait((e) => e.type === "request.completed" && e.requestId === "stop");
  expect(
    f.host.calls.find((c) => c.params?.envelope?.type === "stop")?.params
      .envelope.payload,
  ).toEqual({ expectedForegroundExecutionId: target });
  expect(f.host.state.queue).toMatchObject({ autoDrain: false, items: [] });
  expect(
    f.events.filter((e) => e.type === "session.turn" && e.state === "canceled"),
  ).toHaveLength(1);
  f.host.deferConsumption = false;
  await f.prompt("m3", "resume");
  expect(f.host.state.queue.autoDrain).toBe(true);
  await completeTurn(f.host);
});
it("records the native ID before sending and rejects write failure", async () => {
  const f = await fixture();
  await f.open();
  vi.spyOn(f.store, "save").mockRejectedValue(
    new AdapterError("PERSISTENCE_WRITE_FAILED", "test"),
  );
  expect(await f.prompt()).toMatchObject({
    result: { type: "failed", error: { code: "PERSISTENCE_WRITE_FAILED" } },
  });
  expect(
    f.host.calls.some((c) => c.params?.envelope?.type === "sendText"),
  ).toBe(false);
});
it.each([1, 2])(
  "rejects old persistence version %s without creating a replacement",
  async (version) => {
    const f = await fixture();
    expect(
      await f.open(
        {},
        { version, data: { kind: "native", sessionId: "old", cwd: f.cwd } },
      ),
    ).toMatchObject({
      type: "request.failed",
      error: { code: "PERSISTENCE_VERSION_UNSUPPORTED" },
    });
    expect(f.host.calls).toEqual([]);
  },
);
it.each([
  {
    override: { persist: false },
    message: "The verified ZCode host requires persistent sessions",
  },
  {
    override: { systemPrompt: "custom" },
    message: expect.stringContaining("does not support custom system prompts"),
  },
  // Schema failures carry no plugin-authored reason, so the text stays generic.
  {
    override: { providerOptions: { unknown: true } },
    message: "ZCode operation failed (INVALID_CONFIGURATION)",
  },
])(
  "explicitly rejects unsupported configuration with its reason",
  async ({ override, message }) => {
    const f = await fixture();
    expect(await f.open(override)).toMatchObject({
      type: "request.failed",
      error: { code: "INVALID_CONFIGURATION", message },
    });
    expect(f.host.calls).toEqual([]);
  },
);
it("reports cumulative usage without adding repeated snapshots", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  await completeTurn(f.host);
  await f.host.emitSnapshot();
  await f.host.emitSnapshot();
  expect(
    f.events.filter(
      (e) => e.type === "session.usage" && e.usage.inputTokens === 20,
    ),
  ).toHaveLength(1);
});
it("reports ZCode's turn and session metrics", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  await f.host.append({
    ...f.host.rowBase(),
    kind: "assistantText",
    text: "done",
    state: "complete",
  });
  await f.host.finish("completedSuccess", undefined, {
    endedAt: 4_001,
    activeMs: 3_000,
    modelDurationMs: 2_000,
    toolDurationMs: 500,
    outputTokens: 120,
    fileChanges: { additions: 7, deletions: 2, files: 2 },
  });
  const completed = await f.wait(
    (e) => e.type === "session.turn" && e.state === "completed",
  );
  expect(completed).toMatchObject({
    metrics: [
      { label: "Model", value: "model (high)" },
      { label: "Speed", value: "~60 tok/s" },
      { label: "Elapsed", value: "4.0s" },
      { label: "Worked", value: "3.0s" },
      { label: "Model time", value: "2.0s" },
      { label: "Tool time", value: "0.5s" },
      { label: "Output tokens", value: "120" },
      { label: "Files changed", value: "2 (+7 −2)" },
    ],
  });
  expect(
    f.events.filter((e) => e.type === "session.metrics").at(-1),
  ).toMatchObject({ metrics: [{ label: "Tokens", value: "20 ↑ · 10 ↓" }] });
});

it("publishes session metrics only when Paseo offers them", async () => {
  const f = await fixture(undefined, ["session.metrics"]);
  await f.open();
  await f.prompt();
  await completeTurn(f.host);
  await f.wait((e) => e.type === "session.turn" && e.state === "completed");
  expect(f.events.some((e) => e.type === "session.metrics")).toBe(false);
});

it("announces background continuation without fabricating user input", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  await completeTurn(f.host);
  const before = f.events.filter(
    (e) => e.type === "timeline.item" && e.item.type === "user_message",
  ).length;
  f.host.activeProductTurn = "background-1";
  await f.host.append({
    ...f.host.rowBase(),
    kind: "turnHeader",
    origin: "backgroundResult",
    state: "running",
    startedAt: 2,
  });
  await f.host.finish();
  expect(
    f.events.filter((e) => e.type === "session.turn" && e.state === "started"),
  ).toHaveLength(2);
  expect(
    f.events.filter(
      (e) => e.type === "timeline.item" && e.item.type === "user_message",
    ),
  ).toHaveLength(before);
});
it("cancels unconsumed queue input after a native failure and finishes once", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  f.host.deferConsumption = true;
  await f.prompt("second");
  await f.host.finish("failed");
  await f.wait((e) => e.type === "session.turn" && e.state === "failed");
  expect(f.host.state.queue.items).toEqual([]);
  expect(
    f.events.filter((e) => e.type === "session.turn" && e.state === "failed"),
  ).toHaveLength(1);
});
it("reports a provider quota failure by its attribution without ZCode's text", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  // The shape the 3.16.2 runtime reported for a GLM weekly quota (429/1310).
  const providerText =
    "您已达到每周/每月使用上限，您的限额将在 2026-11-07 16:34:13 重置。";
  await f.host.finish("failed", {
    code: "1310",
    message: providerText,
    recoverable: true,
    at: 2,
    source: "provider",
    traceId: "trace-1",
    detail: `Turn execution failed\nprovider=account:bigmodel model=GLM-5.3-Flash request=request-1 reason=rate_limited status=429`,
    underlyingErrorMessage: providerText,
    attribution: {
      source: "provider",
      reason: "rate_limited",
      errorPhase: "stream",
      exceptionKind: "provider_business",
      providerId: "account:bigmodel",
      modelId: "GLM-5.3-Flash",
      statusCode: 429,
      providerErrorCode: "1310",
      retryable: false,
    },
  });
  const failed = await f.wait(
    (e) => e.type === "session.turn" && e.state === "failed",
  );
  if (failed.type !== "session.turn" || !failed.error)
    throw new Error("Expected a failed turn");
  expect(failed.error.code).toBe("MODEL_RATE_LIMITED");
  expect(failed.error.message).toMatch(
    /^The model provider's usage or rate limit was reached \(HTTP 429, provider code 1310\)\./u,
  );
  expect(JSON.parse(failed.error.diagnostic!)).toMatchObject({
    code: "MODEL_RATE_LIMITED",
    stage: "turn",
    failure: {
      source: "provider",
      reason: "rate_limited",
      errorPhase: "stream",
      exceptionKind: "provider_business",
      statusCode: 429,
      providerErrorCode: "1310",
      retryable: false,
    },
  });
  const output = JSON.stringify(failed);
  for (const native of [providerText, "bigmodel", "request-1", "trace-1"])
    expect(output).not.toContain(native);
});
it("keeps the generic turn failure when ZCode reports no error", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  await f.host.finish("failed");
  const failed = await f.wait(
    (e) => e.type === "session.turn" && e.state === "failed",
  );
  expect(failed).toMatchObject({
    error: { code: "NATIVE_TURN_FAILED", message: "ZCode turn failed." },
  });
});
it("warns once about untrusted project MCP servers only when the project's configuration is used", async () => {
  const admission = (digest: string) =>
    [
      {
        op: "state.updated" as const,
        patch: {
          workspaceMcpAdmission: { pendingCount: 1, bundleDigest: digest },
        },
      },
    ] as const;
  const compaction = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.host.append({
      ...f.host.rowBase(),
      kind: "timelineMarker",
      marker: { type: "compact", origin: "auto", status: "success" },
    });
  const notices = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.events.flatMap((e) =>
      e.type === "timeline.item" && e.item.type === "notification"
        ? [e.item.message]
        : [],
    );
  const project = await fixture();
  await project.open();
  await project.host.deltas([...admission("a".repeat(64))]);
  await project.host.deltas([...admission("b".repeat(64))]);
  await compaction(project);
  await project.wait(
    (e) =>
      e.type === "timeline.item" &&
      e.item.type === "notification" &&
      e.item.message.startsWith("Context compaction"),
  );
  expect(notices(project)).toEqual([
    "ZCode has not started this project's MCP servers because they are not trusted. Trust them in ZCode Desktop under Settings → MCP Servers, then start a new session.",
    "Context compaction: success",
  ]);
  // Paseo's servers replace the project's, which ZCode still counts.
  const paseo = await fixture();
  await paseo.open({
    mcpServers: { paseo: { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  await paseo.host.deltas([...admission("a".repeat(64))]);
  await compaction(paseo);
  await paseo.wait(
    (e) =>
      e.type === "timeline.item" &&
      e.item.type === "notification" &&
      e.item.message.startsWith("Context compaction"),
  );
  expect(notices(paseo)).toEqual(["Context compaction: success"]);
});
it("shows model change markers only while the setting is on when first seen", async () => {
  const preferences = { showModelChanges: false };
  const f = await fixture(() => preferences);
  await f.open();
  const marker = async (toModel: string) => {
    const { productTurnId, turnId, ...base } = f.host.rowBase();
    await f.host.append({
      ...base,
      turnId: "",
      kind: "timelineMarker",
      marker: {
        type: "modelChange",
        toProvider: "provider",
        toModel,
        toThought: "high",
      },
    });
  };
  const shown = () =>
    f.events.flatMap((e) =>
      e.type === "timeline.item" && e.item.type === "notification"
        ? [e.item.message]
        : [],
    );
  await marker("hidden");
  preferences.showModelChanges = true;
  // A configuration marker does not invent a product turn.
  await marker("shown");
  await f.wait(
    (e) => e.type === "timeline.item" && e.item.type === "notification",
  );
  preferences.showModelChanges = false;
  await marker("hidden-again");
  await f.host.append({
    ...f.host.rowBase(),
    kind: "timelineMarker",
    marker: { type: "compact", origin: "auto", status: "success" },
  });
  await f.wait(
    (e) =>
      e.type === "timeline.item" &&
      e.item.type === "notification" &&
      e.item.message.startsWith("Context compaction"),
  );
  expect(shown()).toEqual([
    "Using provider/shown",
    "Context compaction: success",
  ]);
  expect(f.events.some((e) => e.type === "session.runtime_failed")).toBe(false);
});
it("replays model change markers with the setting current at reopening", async () => {
  const preferences = { showModelChanges: false };
  const f = await fixture(() => preferences);
  const { productTurnId, turnId, ...base } = f.host.rowBase();
  const marker = {
    ...base,
    turnId: "",
    kind: "timelineMarker" as const,
    marker: {
      type: "modelChange" as const,
      toProvider: "provider",
      toModel: "model",
      toThought: "high",
    },
  };
  const id = `zcode:row:${marker.rowId}`;
  await f.host.append(marker);
  await f.open();
  await f.prompt();
  await completeTurn(f.host);
  await f.wait((e) => e.type === "session.turn" && e.state === "completed");
  expect(
    f.events.some((e) => e.type === "timeline.item" && e.item.id === id),
  ).toBe(false);
  const persisted = f.events.find((e) => e.type === "session.opened");
  if (persisted?.type !== "session.opened")
    throw new Error("Missing persistence");
  await f.send({
    type: "session.close",
    sessionId: "public",
    requestId: "close",
  });
  f.events.length = 0;
  preferences.showModelChanges = true;
  await f.open({}, persisted.persistence);
  expect(
    await f.wait((e) => e.type === "timeline.item" && e.item.id === id),
  ).toMatchObject({ item: { message: "Using provider/model" } });
});
it("keeps an idle runtime while ZCode background work or a goal remains", async () => {
  const f = await fixture();
  expect(await f.open()).toMatchObject({ type: "session.ready" });
  expect(
    f.events.find((e) => e.type === "session.opened")?.capabilities,
  ).toContain("session.can_stop_runtime");
  let request = 0;
  const canStop = async () => {
    const requestId = `stop-${++request}`;
    await f.send({
      type: "session.can_stop_runtime",
      requestId,
      sessionId: "public",
    });
    const reply = await f.wait(
      (e) => "requestId" in e && e.requestId === requestId,
    );
    expect(reply).toMatchObject({
      type: "session.can_stop_runtime",
      sessionId: "public",
    });
    return reply.type === "session.can_stop_runtime" && reply.canStop;
  };
  const work = (status: "running" | "resultPending") => ({
    workId: "work-1",
    kind: "bash" as const,
    title: "npm run dev",
    status,
    startedAt: 1,
    anchorRowId: null,
  });
  expect(await canStop()).toBe(true);
  await f.prompt();
  expect(await canStop()).toBe(false);
  await completeTurn(f.host);
  await f.wait((e) => e.type === "session.turn" && e.state === "completed");
  expect(await canStop()).toBe(true);
  await f.host.deltas([
    { op: "state.updated", patch: { backgroundWorks: [work("running")] } },
  ]);
  expect(await canStop()).toBe(false);
  // ZCode keeps a finished work as resultPending after delivering its result.
  await f.host.deltas([
    {
      op: "state.updated",
      patch: { backgroundWorks: [work("resultPending")] },
    },
  ]);
  expect(await canStop()).toBe(true);
  const subagents = (running: number) => ({
    revision: running + 1,
    childSessionIds: ["child-1"],
    running: Array.from({ length: running }, () => ({
      childSessionId: "child-1",
      subagentType: "explore",
      title: "Explore",
      status: "running" as const,
    })),
    endedTotal: 1 - running,
  });
  await f.host.deltas([
    { op: "state.updated", patch: { subagents: subagents(1) } },
  ]);
  expect(await canStop()).toBe(false);
  await f.host.deltas([
    { op: "state.updated", patch: { subagents: subagents(0) } },
  ]);
  expect(await canStop()).toBe(true);
  const goal = (status: "active" | "verifying" | "paused") => ({
    targetId: "goal-1",
    objective: "Ship it",
    summaryTitle: null,
    timeUsedSeconds: 0,
    activeRunStartedAtMs: null,
    status,
    iteration: 1,
    verifications: [],
    iterations: [],
  });
  for (const status of ["active", "verifying"] as const) {
    await f.host.deltas([
      { op: "state.updated", patch: { goal: goal(status) } },
    ]);
    expect(await canStop()).toBe(false);
  }
  await f.host.deltas([
    { op: "state.updated", patch: { goal: goal("paused") } },
  ]);
  expect(await canStop()).toBe(true);
  // The reply is the answer; Paseo rejects request.completed for this query.
  expect(
    f.events.filter(
      (e) => e.type === "request.completed" && e.requestId.startsWith("stop-"),
    ),
  ).toEqual([]);
  await f.send({
    type: "session.can_stop_runtime",
    requestId: "unknown",
    sessionId: "missing",
  });
  expect(
    await f.wait((e) => "requestId" in e && e.requestId === "unknown"),
  ).toMatchObject({ type: "request.failed" });
});
it("lists native sessions using the current handle version", async () => {
  const f = await fixture();
  await f.send({ type: "sessions", requestId: "list", cwd: f.cwd });
  const result = await f.wait((e) => e.type === "sessions");
  expect(result).toMatchObject({
    sessions: [
      {
        persistence: {
          version: 3,
          data: { kind: "native", sessionId: "session-1" },
        },
      },
    ],
  });
});
it("completes /plan without creating a model turn or persisting a draft", async () => {
  const f = await fixture();
  await f.open();
  expect(await f.prompt("plan", "/plan")).toMatchObject({
    result: { type: "completed" },
  });
  expect(f.host.state.config.planEnabled).toBe(true);
  expect(f.events.some((e) => e.type === "session.turn")).toBe(false);
  expect(
    f.host.calls.some((c) => c.params?.envelope?.type === "sendText"),
  ).toBe(false);
});
it("answers native interactions once and ignores responses after their observed resolution", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  const interaction = {
    interactionId: "child-question",
    kind: "userInput" as const,
    anchorRowId: 1,
    createdAt: 1,
    payload: {
      kind: "userInput" as const,
      prompt: "Choose",
      freeText: true,
      questions: [
        {
          header: "Choice",
          question: "Select",
          options: [{ label: "One", value: "native-one" }],
        },
      ],
    },
  };
  await f.host.deltas([
    { op: "state.updated", patch: { pendingInteractions: [interaction] } },
  ]);
  await f.wait((e) => e.type === "session.permission");
  const answer = {
    type: "session.permission" as const,
    sessionId: "public",
    permissionId: interaction.interactionId,
    response: {
      behavior: "allow" as const,
      updatedInput: { answers: { Choice: "One" } },
    },
  };
  await f.send(answer);
  await f.wait((e) => e.type === "session.permission_resolved");
  await completeTurn(f.host);
  await f.prompt("next");
  await f.send(answer);
  expect(await f.prompt("after-late")).toMatchObject({
    result: { type: "steer" },
  });
  expect(f.events.some((e) => e.type === "session.runtime_failed")).toBe(false);
  await completeTurn(f.host);
  await f.connection.close();
  const calls = f.host.calls.filter(
    (c) => c.params?.envelope?.type === "resolveInteraction",
  );
  expect(calls).toHaveLength(1);
  expect(calls[0]?.params.envelope.payload).toMatchObject({
    interactionId: "child-question",
    answer: {
      action: "accept",
      content: { answers: { Select: ["native-one"] } },
    },
  });
});
it("steers a typed message, which always asks to clear pending permissions", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  await f.send({
    type: "session.prompt",
    sessionId: "public",
    prompt: {
      clientMessageId: "typed",
      input: { type: "message", content: [{ type: "text", text: "steer" }] },
      delivery: "steer",
      clearPendingPermissions: true,
    },
  });
  expect(
    await f.wait(
      (e) =>
        e.type === "session.prompt_result" && e.clientMessageId === "typed",
    ),
  ).toMatchObject({ result: { type: "steer" } });
  await completeTurn(f.host);
  expect(
    f.host.calls.some((c) => c.params?.envelope?.type === "resolveInteraction"),
  ).toBe(false);
});
it("declines interactions blocking a typed steer until ZCode reads it", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  const permission = (id: string) => ({
    interactionId: id,
    kind: "permission" as const,
    anchorRowId: 1,
    createdAt: 1,
    payload: {
      kind: "permission" as const,
      toolCallId: id,
      toolName: "Bash",
      summary: "run",
      detail: { command: "pwd" },
      options: [
        { optionId: "once", label: "Once", kind: "allowOnce" as const },
        { optionId: "deny", label: "Deny", kind: "deny" as const },
      ],
    },
  });
  const request = async (id: string) => {
    await f.host.deltas([
      {
        op: "state.updated",
        patch: {
          pendingInteractions: [
            ...f.host.state.pendingInteractions,
            permission(id),
          ],
        },
      },
    ]);
    await f.wait((e) => e.type === "session.permission" && e.request.id === id);
  };
  const resolutions = () =>
    f.host.calls
      .filter((c) => c.params?.envelope?.type === "resolveInteraction")
      .map((c) => c.params.envelope.payload);
  await request("blocking");
  f.host.deferConsumption = true;
  await f.send({
    type: "session.prompt",
    sessionId: "public",
    prompt: {
      clientMessageId: "typed",
      input: { type: "message", content: [{ type: "text", text: "steer" }] },
      delivery: "steer",
      clearPendingPermissions: true,
    },
  });
  expect(
    await f.wait(
      (e) =>
        e.type === "session.prompt_result" && e.clientMessageId === "typed",
    ),
  ).toMatchObject({ result: { type: "steer" } });
  await f.wait(
    (e) =>
      e.type === "session.permission_resolved" && e.permissionId === "blocking",
  );
  // A later tool of the same model step asks again before the steer is read.
  await request("later");
  await f.wait(
    (e) =>
      e.type === "session.permission_resolved" && e.permissionId === "later",
  );
  const steer = f.host.calls.findLast(
    (c) => c.params?.envelope?.type === "sendText",
  )!.params.envelope.commandId;
  await f.host.consume(steer, "steer", true);
  await request("after-read");
  await f.send({
    type: "session.permission",
    sessionId: "public",
    permissionId: "after-read",
    response: { behavior: "allow", selectedActionId: "once" },
  });
  await f.wait(
    (e) =>
      e.type === "session.permission_resolved" &&
      e.permissionId === "after-read",
  );
  expect(resolutions()).toEqual([
    { interactionId: "blocking", answer: { optionId: "deny" } },
    { interactionId: "later", answer: { optionId: "deny" } },
    { interactionId: "after-read", answer: { optionId: "once" } },
  ]);
  await completeTurn(f.host);
  expect(f.events.some((e) => e.type === "session.runtime_failed")).toBe(false);
});
it("accepts Paseo's replacement prompt after a steer was not admitted", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt();
  const input = {
    type: "message" as const,
    content: [{ type: "text" as const, text: "/review src" }],
  };
  await f.send({
    type: "session.prompt",
    sessionId: "public",
    prompt: { clientMessageId: "m2", input, delivery: "steer" },
  });
  expect(
    await f.wait(
      (e) => e.type === "session.prompt_result" && e.clientMessageId === "m2",
    ),
  ).toMatchObject({ result: { type: "failed" } });
  // Paseo interrupts and resends the unavailable steer with its clientMessageId.
  await f.send({
    type: "session.interrupt",
    sessionId: "public",
    requestId: "stop",
  });
  await f.wait((e) => e.type === "session.turn" && e.state === "canceled");
  f.events.length = 0;
  await f.send({
    type: "session.prompt",
    sessionId: "public",
    prompt: { clientMessageId: "m2", input, delivery: "auto" },
  });
  expect(
    await f.wait(
      (e) => e.type === "session.prompt_result" && e.clientMessageId === "m2",
    ),
  ).toMatchObject({ result: { type: "turn" } });
  await completeTurn(f.host);
});
it("offers guarded mode only on ZCode 3.15.1 and later", async () => {
  const f = await fixture();
  const modes = () =>
    (
      f.events.findLast((e) => e.type === "session.config") as Extract<
        (typeof f.events)[number],
        { type: "session.config" }
      >
    ).config.modes?.map((m) => m.id);
  const configure = async (requestId: string) => {
    await f.send({
      type: "session.configure",
      sessionId: "public",
      requestId,
      changes: { mode: "guarded" },
    });
    return f.wait(
      (e) =>
        (e.type === "request.completed" || e.type === "request.failed") &&
        e.requestId === requestId,
    );
  };
  await f.open();
  expect(modes()).toEqual(["build", "edit", "yolo"]);
  expect(await configure("old")).toMatchObject({
    type: "request.failed",
    error: { code: "INVALID_CONFIGURATION" },
  });
  expect(f.host.state.config.mode).toBe("build");

  f.host.diagnostic.appVersion = "3.16.2";
  expect(await configure("new")).toMatchObject({ type: "request.completed" });
  expect(f.host.state.config.mode).toBe("guarded");
  expect(modes()).toEqual(["build", "edit", "guarded", "yolo"]);
  expect(
    f.host.calls.find(
      (c) => c.params?.envelope?.type === "switchCollaborationMode",
    )?.params.envelope.payload,
  ).toEqual({ mode: "guarded" });
});

// ZCode 3.18 sends a row this provider's schemas cannot read as it is; the
// snapshot keeps it as a placeholder instead of failing the whole frame.
it("opens a conversation that has a row of an unknown kind", async () => {
  const f = await fixture();
  const row = { ...f.host.rowBase(), kind: "futureRow", detail: "x" };
  f.host.state.rows.window.push(row as never);
  f.host.state.rows.totalCount = f.host.state.rows.window.length;
  const ready = await f.open();
  expect(ready.type).toBe("session.ready");
  expect(
    f.events.find(
      (e) =>
        e.type === "timeline.item" && e.item.id === `zcode:row:${row.rowId}`,
    ),
  ).toMatchObject({
    item: { type: "notification", level: "warning" },
  });
});

// ZCode 3.18 refuses input for a model it cannot use before admitting it.
it("says why ZCode refused the input when its model is unavailable", async () => {
  const f = await fixture();
  await f.open();
  f.host.failAdmission = "rejected";
  f.host.rejectionReason = "modelUnavailable";
  expect(await f.prompt("m1")).toMatchObject({
    result: {
      type: "failed",
      error: {
        code: "MODEL_UNAVAILABLE",
        message: expect.stringMatching(
          /^ZCode cannot use the selected model\./,
        ),
      },
    },
  });
  f.host.rejectionReason = "somethingElse";
  expect(await f.prompt("m2")).toMatchObject({
    result: { error: { code: "NATIVE_INPUT_REJECTED" } },
  });
  expect(f.events.some((e) => e.type === "session.runtime_failed")).toBe(false);
});

function userMessageItem(f: Awaited<ReturnType<typeof providerFixture>>) {
  const event = f.events.find(
    (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
      e.type === "timeline.item" && e.item.type === "user_message",
  );
  if (!event) throw new Error("Missing user_message timeline item");
  return event.item as Extract<ProviderTimelineItem, { type: "user_message" }>;
}
function turnHeader(
  f: Awaited<ReturnType<typeof providerFixture>>,
  turnId: string,
) {
  return f.host.state.rows.window.find(
    (r): r is TurnHeaderRow => r.kind === "turnHeader" && r.turnId === turnId,
  )!;
}
async function completedTurn(f: Awaited<ReturnType<typeof providerFixture>>) {
  await f.open();
  await f.prompt("m1", "change the note");
  await completeTurn(f.host);
  await f.wait((e) => e.type === "session.turn" && e.state === "completed");
  const message = userMessageItem(f);
  const user = f.host.state.rows.window.find(
    (r) => r.kind === "userInput" && r.origin === "realUser",
  )!;
  return { message, user };
}
const revertRequest = (
  requestId: string,
  token: unknown,
  scope: "files" | "conversation" | "both" = "files",
) =>
  ({
    type: "session.revert" as const,
    requestId,
    sessionId: "public",
    token,
    scope,
  }) as any;
const settled = (
  f: Awaited<ReturnType<typeof providerFixture>>,
  requestId: string,
) =>
  f.wait(
    (e) =>
      (e.type === "request.completed" || e.type === "request.failed") &&
      e.requestId === requestId,
  );

it("rewinds the files of a message's turn through applyFileRewind", async () => {
  const f = await fixture();
  const { message, user } = await completedTurn(f);
  // Paseo's rewind target and the plugin's token both follow ZCode's stable entity identity.
  expect(message.revertToken).toEqual({
    version: 1,
    entityId: user.entityId,
  });
  await f.host.makeRewindable(user.turnId!);
  const header = turnHeader(f, user.turnId!);
  await f.send(revertRequest("rewind", message.revertToken));
  expect(await settled(f, "rewind")).toMatchObject({
    type: "request.completed",
  });
  expect(f.host.rewinds).toHaveLength(1);
  expect(f.host.rewinds[0]!.envelope).toMatchObject({
    type: "applyFileRewind",
    baseRevision: expect.any(Number),
    baseLogEpoch: f.host.state.logEpoch,
    payload: { target: { rowId: header.rowId, entityId: header.entityId } },
  });
  const reverted = turnHeader(f, user.turnId!);
  expect(reverted.fileChanges?.state).toBe("reverted");
  expect(reverted.actions?.canRewindFiles).toBeUndefined();
});

it("declares file, conversation and both rewind scopes", async () => {
  const f = await fixture();
  await f.open();
  const opened = f.events.find((e) => e.type === "session.opened");
  const capabilities = (opened as { capabilities: readonly string[] })
    .capabilities;
  expect(capabilities).toEqual(
    expect.arrayContaining([
      "session.revert.files",
      "session.revert.conversation",
      "session.revert.both",
    ]),
  );
});

it("reports why a file rewind cannot run without sending it to ZCode", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt("m1", "change the note");
  const message = userMessageItem(f);
  const user = f.host.state.rows.window.find(
    (r) => r.kind === "userInput" && r.origin === "realUser",
  )!;
  // The turn is still running.
  await f.send(revertRequest("running", message.revertToken));
  expect(await settled(f, "running")).toMatchObject({
    type: "request.failed",
    error: {
      code: "SESSION_BUSY",
      message: expect.stringMatching(/^ZCode is busy right now\./),
    },
  });
  // The finished turn changed no files.
  await completeTurn(f.host);
  await f.wait((e) => e.type === "session.turn" && e.state === "completed");
  await f.send(revertRequest("no-changes", message.revertToken));
  expect(await settled(f, "no-changes")).toMatchObject({
    type: "request.failed",
    error: {
      code: "REWIND_UNAVAILABLE",
      message: expect.stringMatching(/^ZCode cannot rewind the files/),
    },
  });
  // ZCode holds the session's file rewind lock.
  await f.host.makeRewindable(user.turnId!);
  await f.host.deltas([
    {
      op: "state.updated",
      patch: {
        availability: {
          ...f.host.state.availability,
          rewindFiles: { allowed: false, reasonCode: "fileRewindUnavailable" },
        },
      },
    },
  ]);
  await f.send(revertRequest("locked", message.revertToken));
  expect(await settled(f, "locked")).toMatchObject({
    type: "request.failed",
    error: { code: "SESSION_BUSY" },
  });
  // The message is gone and the token is malformed.
  await f.send(
    revertRequest("missing", { version: 1, entityId: "entity-gone" }),
  );
  expect(await settled(f, "missing")).toMatchObject({
    type: "request.failed",
    error: { code: "REWIND_UNAVAILABLE" },
  });
  await f.send(revertRequest("invalid", { version: 9 }));
  expect(await settled(f, "invalid")).toMatchObject({
    type: "request.failed",
    error: {
      code: "INVALID_CONFIGURATION",
      message: "ZCode rewind token is invalid",
    },
  });
  expect(f.host.rewinds).toHaveLength(0);
});

it("fails the file rewind when ZCode refuses or cannot apply it safely", async () => {
  const f = await fixture();
  const { message, user } = await completedTurn(f);
  await f.host.makeRewindable(user.turnId!);
  f.host.rewindUnsafe = true;
  await f.send(revertRequest("unsafe", message.revertToken));
  expect(await settled(f, "unsafe")).toMatchObject({
    type: "request.failed",
    error: { code: "REWIND_UNAVAILABLE" },
  });
  f.host.rewindUnsafe = false;
  f.host.rewindRejected = true;
  await f.send(revertRequest("rejected", message.revertToken));
  expect(await settled(f, "rejected")).toMatchObject({
    type: "request.failed",
    error: { code: "REWIND_UNAVAILABLE" },
  });
  expect(f.host.rewinds).toHaveLength(2);
});

it("defers conversation rewind to the next message and applies editUserQuery", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt("m1", "first message");
  await completeTurn(f.host);
  await f.wait((e) => e.type === "session.turn" && e.state === "completed");
  const message = userMessageItem(f);
  const user = f.host.state.rows.window.find(
    (r) => r.kind === "userInput" && r.origin === "realUser",
  )! as Extract<
    (typeof f.host.state.rows.window)[number],
    { kind: "userInput" }
  >;
  await f.host.makeEditable(user.rowId);
  const persistence = (
    f.events.findLast((e) => e.type === "session.opened") as {
      persistence: unknown;
    }
  ).persistence;
  await f.send(revertRequest("rewind", message.revertToken, "conversation"));
  expect(await settled(f, "rewind")).toMatchObject({
    type: "request.completed",
  });
  // Nothing is sent to ZCode until the user sends the next message.
  expect(f.host.edits).toHaveLength(0);
  // Paseo closes and reopens the provider session after a conversation rewind.
  await f.send({
    type: "session.close",
    sessionId: "public",
    requestId: "close-rewind",
  });
  await f.wait((e) => e.type === "session.closed" && e.sessionId === "public");
  f.events.length = 0;
  expect(await f.open({}, persistence)).toMatchObject({
    type: "session.ready",
  });
  expect(await f.prompt("m2", "edited message")).toMatchObject({
    result: { type: "turn" },
  });
  await completeTurn(f.host);
  await f.wait((e) => e.type === "session.turn" && e.state === "completed");
  expect(f.host.edits).toHaveLength(1);
  expect(f.host.edits[0]!.envelope).toMatchObject({
    type: "editUserQuery",
    baseLogEpoch: "epoch",
    payload: {
      target: { rowId: user.rowId, entityId: user.entityId },
      newText: "edited message",
      workspaceMode: "preserve",
      mode: "build",
      planEnabled: false,
      modelSelection: {
        providerId: "provider",
        modelId: "model",
      },
    },
  });
  const rows = f.host.state.rows.window;
  expect(
    rows.some(
      (r) =>
        r.kind === "userInput" &&
        r.origin === "realUser" &&
        r.text === "edited message",
    ),
  ).toBe(true);
  expect(
    rows.some((r) => r.kind === "userInput" && r.text === "first message"),
  ).toBe(false);
});

it("rejects conversation rewind before the last message", async () => {
  const f = await fixture();
  await f.open();
  await f.prompt("m1", "first message");
  await completeTurn(f.host);
  await f.wait((e) => e.type === "session.turn" && e.state === "completed");
  const first = userMessageItem(f);
  await f.prompt("m2", "second message");
  await completeTurn(f.host);
  await f.wait(
    (e) =>
      e.type === "session.turn" &&
      e.state === "completed" &&
      f.events.filter(
        (x) => x.type === "session.turn" && x.state === "completed",
      ).length >= 2,
  );
  await f.send(revertRequest("older", first.revertToken, "conversation"));
  expect(await settled(f, "older")).toMatchObject({
    type: "request.failed",
    error: {
      code: "REWIND_LAST_MESSAGE_ONLY",
      message: "ZCode can only rewind the conversation to the last message.",
    },
  });
  expect(f.host.edits).toHaveLength(0);
});

it("rewinds files immediately and defers the conversation for both scope", async () => {
  const f = await fixture();
  const { message, user } = await completedTurn(f);
  await f.host.makeEditable(user.rowId);
  await f.host.makeRewindable(user.turnId!);
  await f.send(revertRequest("both", message.revertToken, "both"));
  expect(await settled(f, "both")).toMatchObject({
    type: "request.completed",
  });
  expect(f.host.rewinds).toHaveLength(1);
  expect(f.host.edits).toHaveLength(0);
  expect(turnHeader(f, user.turnId!).fileChanges?.state).toBe("reverted");
  expect(await f.prompt("m2", "edited both")).toMatchObject({
    result: { type: "turn" },
  });
  await completeTurn(f.host);
  expect(f.host.edits).toHaveLength(1);
  expect(f.host.edits[0]!.envelope.payload).toMatchObject({
    newText: "edited both",
    workspaceMode: "preserve",
  });
});

it("allows both scope on a turn that changed no files", async () => {
  const f = await fixture();
  const { message, user } = await completedTurn(f);
  await f.host.makeEditable(user.rowId);
  await f.send(revertRequest("both", message.revertToken, "both"));
  expect(await settled(f, "both")).toMatchObject({
    type: "request.completed",
  });
  expect(f.host.rewinds).toHaveLength(0);
  expect(await f.prompt("m2", "edited again")).toMatchObject({
    result: { type: "turn" },
  });
  await completeTurn(f.host);
  expect(f.host.edits).toHaveLength(1);
});

it("fails the next message when the deferred rewind target is no longer last", async () => {
  const f = await fixture();
  const { message, user } = await completedTurn(f);
  await f.host.makeEditable(user.rowId);
  await f.send(revertRequest("rewind", message.revertToken, "conversation"));
  expect(await settled(f, "rewind")).toMatchObject({
    type: "request.completed",
  });
  // Another message in ZCode replaced the target as the latest editable input.
  await f.host.append({
    ...f.host.rowBase(),
    kind: "userInput",
    origin: "realUser",
    text: "written elsewhere",
    clientId: "zcode-desktop",
  });
  expect(await f.prompt("m2", "edited message")).toMatchObject({
    result: {
      type: "failed",
      error: {
        code: "REWIND_LAST_MESSAGE_ONLY",
        message: "ZCode can only rewind the conversation to the last message.",
      },
    },
  });
  expect(f.host.edits).toHaveLength(0);
});

it("refuses a pending rewind when the next prompt is a command", async () => {
  const f = await fixture();
  const { message, user } = await completedTurn(f);
  await f.host.makeEditable(user.rowId);
  await f.send(revertRequest("rewind", message.revertToken, "conversation"));
  expect(await settled(f, "rewind")).toMatchObject({
    type: "request.completed",
  });
  await f.send({
    type: "session.prompt",
    sessionId: "public",
    prompt: {
      clientMessageId: "cmd",
      delivery: "auto",
      input: { type: "command", name: "review", arguments: "src" },
    },
  });
  const failed = await f.wait(
    (e) => e.type === "session.prompt_result" && e.clientMessageId === "cmd",
  );
  expect(failed).toMatchObject({
    result: {
      type: "failed",
      error: {
        code: "INVALID_CONFIGURATION",
        message: expect.stringMatching(
          /waiting for a message to finish the rewind/,
        ),
      },
    },
  });
  expect(f.host.edits).toHaveLength(0);
});

it("retries a file rewind with the newer revision after a stale ACK", async () => {
  const f = await fixture();
  const { message, user } = await completedTurn(f);
  await f.host.makeRewindable(user.turnId!);
  const before = f.host.state.revision;
  f.host.staleRewindOnce = true;
  await f.send(revertRequest("rewind", message.revertToken));
  expect(await settled(f, "rewind")).toMatchObject({
    type: "request.completed",
  });
  expect(f.host.rewinds).toHaveLength(2);
  expect(f.host.rewinds[0]!.envelope.baseRevision).toBe(before);
  expect(f.host.rewinds[1]!.envelope.baseRevision).toBe(before + 1);
  expect(f.host.rewinds[1]!.envelope.baseLogEpoch).toBe(f.host.state.logEpoch);
});
