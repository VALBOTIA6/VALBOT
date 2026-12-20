import assert from "node:assert/strict";
import test from "node:test";
import { ExperimentalAgentsAdapter } from "../../lib/ai/agents/adapter.ts";
import { regularPrompt, valbotExecutivePrompt } from "../../lib/ai/prompts.ts";

const req = (messageId = "m1", input = "Hola", chatId = "chat-1", ownerId = "owner-1") =>
  ({ ownerId, chatId, messageId, input });

function fixture(options = {}) {
  const calls = [];
  let sessions = 0;
  let turns = 0;
  const response = options.response ?? ((input) => "Respuesta ficticia: " + input);
  const transport = {
    async *start(request) {
      calls.push(["start", request]);
      const sessionId = "synthetic-session-" + ++sessions;
      if (options.failBeforeId) throw Error("offline");
      yield { type: "session_created", sessionId };
      yield* turn(request.input);
    },
    async *followUp(request) {
      calls.push(["followUp", request]);
      yield* turn(request.input);
    },
    async inspect(request) {
      calls.push(["inspect", request]);
      if (options.inspectError) throw Error("offline");
      return options.inspection ?? { status: "running" };
    },
  };
  async function* turn(input) {
    const turnId = "synthetic-turn-" + ++turns;
    yield { type: "turn_started", turnId };
    if (options.hold) await options.hold;
    if (options.disconnect) throw Error("stream disconnected");
    if (options.closeEarly) return;
    if (options.failed) yield { type: "turn_failed", turnId };
    else if (options.cancelled) yield { type: "turn_cancelled", turnId };
    else yield { type: "turn_completed", turnId, text: response(input) };
  }
  return { adapter: new ExperimentalAgentsAdapter(transport, regularPrompt), calls };
}
const rejectsCode = (promise, code) => assert.rejects(promise, (e) => e.code === code);

test("first turn uses the public identity with the mocked transport", async () => {
  const { adapter, calls } = fixture();
  const result = await adapter.runTurn(req());
  assert.equal(result.sessionId, "synthetic-session-1");
  assert.equal(result.turnId, "synthetic-turn-1");
  assert.equal(result.text, "Respuesta ficticia: Hola");
  assert.equal(calls[0][1].instructions, regularPrompt);
  assert.ok(!calls[0][1].instructions.includes(valbotExecutivePrompt));
  assert.deepEqual(Object.keys(calls[0][1]).sort(), ["input", "instructions"]);
});

test("follow-up uses the same session and sends only new input", async () => {
  const { adapter, calls } = fixture();
  const a = await adapter.runTurn(req());
  const b = await adapter.runTurn(req("m2", "¿Y después?"));
  assert.equal(a.sessionId, b.sessionId);
  assert.notEqual(a.turnId, b.turnId);
  assert.deepEqual(calls[1], ["followUp", { sessionId: a.sessionId, input: "¿Y después?" }]);
});

test("different conversations have distinct sessions", async () => {
  const { adapter } = fixture();
  const a = await adapter.runTurn(req());
  const b = await adapter.runTurn(req("m1", "Hola", "chat-2"));
  assert.notEqual(a.sessionId, b.sessionId);
});

test("rejects cross-owner access without invoking transport", async () => {
  const { adapter, calls } = fixture();
  await adapter.runTurn(req());
  await rejectsCode(adapter.runTurn(req("m2", "Hola", "chat-1", "other-owner")), "FORBIDDEN");
  await rejectsCode(adapter.reconcile("other-owner", "chat-1", "m1"), "FORBIDDEN");
  assert.equal(calls.length, 1);
});

test("completed duplicate returns the same result without resending", async () => {
  const { adapter, calls } = fixture();
  assert.deepEqual(await adapter.runTurn(req()), await adapter.runTurn(req()));
  assert.equal(calls.length, 1);
});

test("reused message ID with different input is rejected", async () => {
  const { adapter, calls } = fixture();
  await adapter.runTurn(req());
  await rejectsCode(adapter.runTurn(req("m1", "Diferente")), "MESSAGE_CONFLICT");
  assert.equal(calls.length, 1);
});

test("concurrent turn in the same chat is rejected", async () => {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const { adapter, calls } = fixture({ hold });
  const first = adapter.runTurn(req());
  try {
    await rejectsCode(adapter.runTurn(req("m2")), "BUSY");
  } finally {
    release();
    await first;
  }
  assert.equal(calls.length, 1);
});

test("disconnect after IDs blocks duplicate and new input until reconciliation", async () => {
  const { adapter, calls } = fixture({ disconnect: true, inspection: { status: "completed", text: "Resultado recuperado" } });
  await rejectsCode(adapter.runTurn(req()), "UNKNOWN_OUTCOME");
  await rejectsCode(adapter.runTurn(req()), "UNKNOWN_OUTCOME");
  await rejectsCode(adapter.runTurn(req("m2")), "UNKNOWN_OUTCOME");
  const recovered = await adapter.reconcile("owner-1", "chat-1", "m1");
  assert.equal(recovered.text, "Resultado recuperado");
  assert.deepEqual(calls[1], ["inspect", { sessionId: "synthetic-session-1", turnId: "synthetic-turn-1" }]);
  assert.deepEqual(await adapter.runTurn(req()), recovered);
  assert.equal(calls.length, 2);
});

test("running inspection stays unknown without resubmitting input", async () => {
  const { adapter, calls } = fixture({ disconnect: true });
  await rejectsCode(adapter.runTurn(req()), "UNKNOWN_OUTCOME");
  await rejectsCode(adapter.reconcile("owner-1", "chat-1", "m1"), "UNKNOWN_OUTCOME");
  await rejectsCode(adapter.runTurn(req("m2")), "UNKNOWN_OUTCOME");
  assert.deepEqual(calls.map((call) => call[0]), ["start", "inspect"]);
});

test("disconnect before session ID prevents blind retry and inspection", async () => {
  const { adapter, calls } = fixture({ failBeforeId: true });
  await rejectsCode(adapter.runTurn(req()), "UNKNOWN_OUTCOME");
  await rejectsCode(adapter.reconcile("owner-1", "chat-1", "m1"), "UNKNOWN_OUTCOME");
  await rejectsCode(adapter.runTurn(req("m2")), "UNKNOWN_OUTCOME");
  assert.equal(calls.length, 1);
});

test("closed stream is not accepted as success", async () => {
  const { adapter } = fixture({ closeEarly: true });
  await rejectsCode(adapter.runTurn(req()), "UNKNOWN_OUTCOME");
});

test("failed turn is terminal, and duplicate is not re-sent", async () => {
  const { adapter, calls } = fixture({ failed: true });
  await rejectsCode(adapter.runTurn(req()), "TURN_FAILED");
  await rejectsCode(adapter.runTurn(req()), "TURN_FAILED");
  assert.equal(calls.length, 1);
});

test("cancelled turn is terminal, not a successful output", async () => {
  const { adapter } = fixture({ cancelled: true });
  await rejectsCode(adapter.runTurn(req()), "TURN_CANCELLED");
});

test("empty final result is not accepted", async () => {
  const { adapter } = fixture({ response: () => "" });
  await rejectsCode(adapter.runTurn(req()), "UNKNOWN_OUTCOME");
});

test("rejects invalid input and unknown reconciliation without transport", async () => {
  const { adapter, calls } = fixture();
  await rejectsCode(adapter.runTurn(req("m1", " ")), "INVALID_INPUT");
  await rejectsCode(adapter.reconcile("owner-1", "chat-1", "unknown"), "NOT_FOUND");
  assert.equal(calls.length, 0);
});
