import { expect } from "vitest";
import { agentMessages, fixture, interrupt, send, wait } from "../fixture.ts";

export default fixture({
  description:
    "Stop cancels the running turn and the command the panel's run waits on; the next turn runs on",
  steps: [
    send(
      "Run the shell command `sleep 30 && echo late` with the panel's run tool and wait_seconds 45, then reply with the single word done.",
    ),
    wait({ frame: `"name":"mcp_panel_run"` }),
    wait(2000),
    interrupt(),
    wait("result"),
    send("Reply with the single word ok."),
    wait("idle"),
  ],
  verify(r) {
    expect(agentMessages(r)).toHaveLength(2);
    const [stopped, next] = agentMessages(r);
    expect(stopped.content).toContain("interrupted");
    // The command never ran on: the panel ended it, its call closed with
    // the turn.
    const call = stopped.events!.find((e) => e.kind === "tool_use");
    expect(call?.content).toContain("sleep 30");
    expect(call?.toolResult).toBe("Interrupted");
    expect(r.sent.some((s) => s.method === "session/cancel")).toBe(true);
    expect(next.content.trim()).toBe("ok");
  },
});
