import { expect } from "vitest";
import { agentMessages, fixture, send, wait } from "../fixture.ts";

export default fixture({
  description:
    "agy 1.5.26+ lazy MCP calls panel tools via call_mcp_tool (including background run with a card and wake-up) and edit_file supports multi-hunk Edits",
  options: { lazyMcp: true },
  tools: [
    {
      name: "report",
      description: "Report a line of text to the user.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      reply: "Reported.",
    },
  ],
  files: { "notes.txt": "alpha\nbeta\ngamma\n" },
  steps: [
    send(
      [
        "Do these three steps in order:",
        '1) Use edit_file with the Edits array on notes.txt in a single call to replace "alpha" with "ALPHA" and "gamma" with "GAMMA".',
        '2) Call the panel MCP server tool `report` with {"text": "lazy-ok"}.',
        '3) Call the panel MCP server tool `run` with {"command": "sleep 6 && echo lazy-bg-done", "description": "lazy wait", "wait_seconds": 2}.',
        "Then reply with the single word started and end your turn. When you are later told that background task finished, reply with the single word finished.",
      ].join("\n"),
    ),
    wait("result"),
    wait("idle"),
  ],
  verify(r) {
    expect(agentMessages(r)).toHaveLength(2);
    const [first, second] = agentMessages(r);
    expect(first.content.trim()).toBe("started");
    const calls = first.events!.filter((e) => e.kind === "tool_use");
    const edit = calls.find((c) => c.toolName === "Edit");
    expect(edit?.content).toContain("- alpha");
    expect(edit?.content).toContain("+ ALPHA");
    expect(edit?.content).toContain("- gamma");
    expect(edit?.content).toContain("+ GAMMA");
    const report = calls.find((c) => c.toolName === "mcp__panel__report");
    expect(report?.toolResult).toBe("Reported.");
    const bg = calls.find((c) => c.toolName === "Bash" && c.content.includes("lazy-bg-done"));
    expect(bg?.toolResult).toContain("goes on in the background as task");
    const card = first.events!.find((e) => e.kind === "subagent_start")!;
    expect(card.toolUseId).toBe(bg!.toolUseId);
    expect(card.subagent).toMatchObject({
      taskType: "local_bash",
      status: "completed",
      summary: "lazy-bg-done",
    });
    expect(second.content.trim()).toBe("finished");
    expect(second.events![0]).toMatchObject({
      kind: "notice",
      level: "wakeup",
      content: "`sleep 6 && echo lazy-bg-done` finished",
    });
    expect(r.sessions.at(-1)!.runState).toBe("idle");
    expect(r.sessions.at(-1)!.backgroundTaskList).toEqual([]);
  },
});
