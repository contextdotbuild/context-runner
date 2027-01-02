#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
const acp = !process.argv.includes("app-server");
let threadId = randomUUID();
const turnId = randomUUID();
const send = (value) => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
const event = (method, params, id) => send({ method, id, params: { threadId, turnId, ...params } });
const finish = (text) => {
  event("item/completed", { item: { type: "agentMessage", text } });
  event("turn/completed", { turn: { id: turnId, status: "completed" } });
};
let prompt;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params: p, result } = JSON.parse(line);
  appendFileSync(
    "session.jsonl",
    JSON.stringify({ method, p, result, authority: JSON.parse(process.env.CONTEXT_EXECUTION_AUTHORITY ?? "{}") }) + "\n",
  );
  const reply = (result) => send({ id, result });
  switch (method) {
    case "initialize":
      reply(
        acp
          ? {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, sessionCapabilities: process.argv.includes("load") ? {} : { resume: {} } },
            }
          : {},
      );
      break;
    case "thread/start":
    case "thread/resume":
      threadId = p.threadId ?? threadId;
      reply({ thread: { id: threadId }, modelProvider: "openai", model: "observed", sandbox: { type: "workspaceWrite" } });
      break;
    case "turn/start": {
      reply({ turn: { id: turnId } });
      const text = p.input[0].text;
      if (text === "ask") {
        event("item/agentMessage/delta", { delta: "Working" });
        event(
          "item/tool/requestUserInput",
          { questions: [{ id: "one", header: "Choice", question: "Which?", isOther: true }] },
          501,
        );
      } else if (text === "permission") event("item/commandExecution/requestApproval", {}, 502);
      else if (text !== "hold") finish(text);
      break;
    }
    case "turn/steer":
      reply({ turnId: p.expectedTurnId });
      break;
    case "turn/interrupt":
      reply({});
      event("turn/completed", { turn: { id: turnId, status: "interrupted" } });
      break;
    case "session/new":
    case "session/resume":
    case "session/load":
      threadId = p.sessionId ?? threadId;
      reply({ sessionId: threadId, models: { currentModelId: "observed" } });
      break;
    case "session/prompt":
      prompt = id;
      if (p.prompt[0].text === "hold") break;
      send({
        id: 503,
        method: "session/request_permission",
        params: {
          sessionId: threadId,
          options: [
            { kind: "reject_once", optionId: "reject" },
            { kind: "allow_once", optionId: "permit" },
          ],
        },
      });
      break;
    case "session/cancel":
      send({ id: prompt, result: { stopReason: "cancelled" } });
      break;
    case undefined:
      if (id === 501) finish(result.answers.one.answers[0]);
      if (id === 502) finish(result.decision);
      if (id === 503) {
        send({
          method: "session/update",
          params: {
            sessionId: threadId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: result.outcome.optionId } },
          },
        });
        send({ id: prompt, result: { stopReason: "end_turn" } });
      }
  }
}
