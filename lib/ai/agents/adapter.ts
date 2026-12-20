/**
 * BUILD 3A: an isolated, transport-agnostic experiment.
 * Events are an internal normalized contract, not OpenAI SDK event types.
 * No SDK, network, credentials, production route, database or tools are used.
 */

export type AgentEvent =
  | { type: "session_created"; sessionId: string }
  | { type: "turn_started"; turnId: string }
  | { type: "turn_completed"; turnId: string; text: string }
  | { type: "turn_failed" | "turn_cancelled"; turnId: string };

export type TurnInspection =
  | { status: "running" }
  | { status: "completed"; text: string }
  | { status: "failed" | "cancelled" };

export interface AgentTransport {
  start(request: { instructions: string; input: string }): AsyncIterable<AgentEvent>;
  followUp(request: { sessionId: string; input: string }): AsyncIterable<AgentEvent>;
  inspect(request: { sessionId: string; turnId: string }): Promise<TurnInspection>;
}

type TurnStatus = "pending" | "unknown" | "completed" | "failed" | "cancelled";
type Turn = {
  input: string;
  status: TurnStatus;
  turnId?: string;
  text?: string;
};
type Session = {
  ownerId: string;
  sessionId?: string;
  turns: Map<string, Turn>;
  busy: boolean;
};

export type AdapterErrorCode =
  | "INVALID_INPUT" | "FORBIDDEN" | "BUSY" | "MESSAGE_CONFLICT"
  | "UNKNOWN_OUTCOME" | "TURN_FAILED" | "TURN_CANCELLED" | "NOT_FOUND";

export class AdapterError extends Error {
  readonly code: AdapterErrorCode;

  constructor(code: AdapterErrorCode) {
    super(code);
    this.code = code;
    this.name = "AdapterError";
  }
}

export type AgentTurnRequest = {
  // The caller must derive ownerId and authorize chatId on the server.
  ownerId: string;
  chatId: string;
  messageId: string;
  input: string;
};

export type AgentTurnResult = { sessionId: string; turnId: string; text: string };

function requireNonEmpty(...values: string[]) {
  if (values.some((value) => typeof value !== "string" || !value.trim())) {
    throw new AdapterError("INVALID_INPUT");
  }
}

function terminalResult(session: Session, turn: Turn): AgentTurnResult {
  if (turn.status === "completed" && session.sessionId && turn.turnId && turn.text?.trim()) {
    return { sessionId: session.sessionId, turnId: turn.turnId, text: turn.text };
  }
  if (turn.status === "failed") throw new AdapterError("TURN_FAILED");
  if (turn.status === "cancelled") throw new AdapterError("TURN_CANCELLED");
  throw new AdapterError("UNKNOWN_OUTCOME");
}

/**
 * In-memory state for the isolated experiment only. Concurrent turns are rejected
 * per chat in this instance. A future server integration needs an authenticated
 * chat owner, durable storage, transactional locks, recovery and retention.
 */
export class ExperimentalAgentsAdapter {
  private readonly chats = new Map<string, Session>();

  private readonly transport: AgentTransport;
  private readonly instructions: string;

  constructor(transport: AgentTransport, instructions: string) {
    requireNonEmpty(instructions);
    this.transport = transport;
    this.instructions = instructions;
  }

  private ownedSession(ownerId: string, chatId: string): Session | undefined {
    const session = this.chats.get(chatId);
    if (session && session.ownerId !== ownerId) throw new AdapterError("FORBIDDEN");
    return session;
  }

  async runTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    const { ownerId, chatId, messageId, input } = request;
    requireNonEmpty(ownerId, chatId, messageId, input);
    let session = this.ownedSession(ownerId, chatId);
    if (!session) {
      // Only safe in this simulated adapter. Real chat ownership must be
      // validated before calling it, including on first use of a chat ID.
      session = { ownerId, turns: new Map(), busy: false };
      this.chats.set(chatId, session);
    }
    if (session.busy) throw new AdapterError("BUSY");
    const previous = session.turns.get(messageId);
    if (previous) {
      if (previous.input !== input) throw new AdapterError("MESSAGE_CONFLICT");
      return terminalResult(session, previous);
    }
    if ([...session.turns.values()].some((turn) => turn.status === "unknown" || turn.status === "pending")) {
      throw new AdapterError("UNKNOWN_OUTCOME");
    }

    session.busy = true;
    const turn: Turn = { input, status: "pending" };
    session.turns.set(messageId, turn);
    try {
      const events = session.sessionId
        ? this.transport.followUp({ sessionId: session.sessionId, input })
        : this.transport.start({ instructions: this.instructions, input });

      for await (const event of events) {
        if (event.type === "session_created") {
          if (!event.sessionId?.trim() || (session.sessionId && session.sessionId !== event.sessionId) || turn.turnId) {
            throw new Error("Unexpected session event");
          }
          session.sessionId = event.sessionId;
          continue;
        }
        if (event.type === "turn_started") {
          if (!session.sessionId || !event.turnId?.trim() || turn.turnId) {
            throw new Error("Unexpected turn start");
          }
          turn.turnId = event.turnId;
          continue;
        }
        if (!session.sessionId || !turn.turnId || event.turnId !== turn.turnId) {
          throw new Error("Unexpected terminal event");
        }
        switch (event.type) {
          case "turn_completed":
            if (!event.text?.trim()) throw new Error("Missing final text");
            turn.text = event.text;
            turn.status = "completed";
            break;
          case "turn_failed":
            turn.status = "failed";
            break;
          case "turn_cancelled":
            turn.status = "cancelled";
            break;
          default:
            throw new Error("Unknown normalized event");
        }
        break;
      }
    } catch {
      // Transport failures may occur after a turn has started. Never assume
      // failure means it is safe to resend the message or switch engines.
      if (turn.status === "pending") turn.status = "unknown";
    } finally {
      if (turn.status === "pending") turn.status = "unknown";
      session.busy = false;
    }
    return terminalResult(session, turn);
  }

  // This method only inspects an existing turn. It never submits input again.
  async reconcile(ownerId: string, chatId: string, messageId: string): Promise<AgentTurnResult> {
    requireNonEmpty(ownerId, chatId, messageId);
    const session = this.ownedSession(ownerId, chatId);
    const turn = session?.turns.get(messageId);
    if (!session || !turn) throw new AdapterError("NOT_FOUND");
    if (session.busy) throw new AdapterError("BUSY");
    if (turn.status !== "unknown") return terminalResult(session, turn);
    if (!session.sessionId || !turn.turnId) throw new AdapterError("UNKNOWN_OUTCOME");
    session.busy = true;
    try {
      const inspected = await this.transport.inspect({
        sessionId: session.sessionId,
        turnId: turn.turnId,
      });
      if (inspected.status === "completed" && inspected.text?.trim()) {
        turn.status = "completed";
        turn.text = inspected.text;
      } else if (inspected.status === "failed" || inspected.status === "cancelled") {
        turn.status = inspected.status;
      }
    } catch {
      // Preserve the unknown outcome after a failed inspection.
    } finally {
      session.busy = false;
    }
    return terminalResult(session, turn);
  }
}
