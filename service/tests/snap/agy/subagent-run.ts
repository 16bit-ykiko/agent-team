import { expect } from "vitest";
import { agentMessages, fixture, send, wait } from "../fixture.ts";

export default fixture({
  description:
    "a subagent runs a long command with the panel's run tool: agy's main stream never shows that call",
  steps: [
    send(
      "Use the invoke_subagent tool to start one subagent (inherit your model) with this task: use the panel's run tool, not run_command, to run the shell command `sleep 20 && echo sub-done` with wait_seconds 3, find out its output, and report that output back to you. Do not run it yourself. When the subagent has reported back, reply with the single word it reported.",
    ),
    wait("result"),
    wait("idle"),
  ],
  verify(r) {
    const [first, report] = agentMessages(r);
    // No call of the main conversation's to card: the subagent's run waits
    // for its command's end (its wait was not 0).
    expect(first.events!.filter((e) => e.kind === "subagent_start")).toHaveLength(1);
    const card = first.events!.find((e) => e.kind === "subagent_start")!.subagent!;
    expect(card.taskType).toBe("local_agent");
    const run = (card.events ?? []).find((e) => e.kind === "tool_use" && e.toolName === "Bash");
    expect(run?.content).toContain("sleep 20");
    // Its result is the panel's answer, which agy's update leaves out.
    expect(run?.toolResult).toContain("sub-done");
    expect(report.content).toContain("sub-done");
    expect(r.sessions.at(-1)!.runState).toBe("idle");
    expect(r.sessions.at(-1)!.backgroundTaskList).toEqual([]);
  },
});
