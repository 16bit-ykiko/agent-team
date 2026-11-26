import { expect } from "vitest";
import { agentMessages, fixture, send, wait } from "../fixture.ts";

export default fixture({
  description:
    "a long command agy runs with the panel's run tool: within its wait it answers in the foreground, past it it goes on as a panel task with a card, and its end wakes agy with a prompt of the panel's",
  steps: [
    send(
      "Use the panel's run tool for both commands, one call each. First run `sleep 35 && echo fg-done` with wait_seconds 45. Then run `sleep 15 && echo bg-finished` with wait_seconds 3. Then reply with the single word started and end your turn. When you are later told that the second command finished, reply with the single word done.",
    ),
    wait("result"),
    wait("idle"),
  ],
  verify(r) {
    expect(agentMessages(r)).toHaveLength(2);
    const [first, done] = agentMessages(r);
    expect(first.content.trim()).toBe("started");
    const [fg, bg] = first.events!.filter((e) => e.kind === "tool_use");
    expect(fg).toMatchObject({ toolName: "Bash" });
    // Past 30 s within one MCP call: agy waits on it.
    expect(fg.toolResult).toContain("fg-done");
    expect(bg.content).toContain("sleep 15");
    expect(bg.toolResult).toContain("goes on in the background as task");
    const card = first.events!.find((e) => e.kind === "subagent_start")!;
    expect(card.toolUseId).toBe(bg.toolUseId);
    expect(card.subagent).toMatchObject({
      taskType: "local_bash",
      status: "completed",
      summary: "bg-finished",
    });
    // Its end, sent by the panel as a prompt of its own.
    const prompts = r.sent.filter((s) => s.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    const text = (prompts[1].params as { prompt: Array<{ text: string }> }).prompt[0].text;
    expect(text).toMatch(
      /^\[agent-team panel\] Background task \S+ \(`sleep 15 && echo bg-finished`\) exited with code 0/,
    );
    expect(done.content.trim()).toBe("done");
    expect(done.events![0]).toMatchObject({
      kind: "notice",
      level: "wakeup",
      content: "`sleep 15 && echo bg-finished` finished",
    });
    expect(r.sent.some((s) => s.method === "session/load")).toBe(false);
    expect(r.sessions.at(-1)!.runState).toBe("idle");
    expect(r.sessions.at(-1)!.backgroundTaskList).toEqual([]);
  },
});
