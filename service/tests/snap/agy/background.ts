import { expect } from "vitest";
import { agentMessages, fixture, send, wait } from "../fixture.ts";

export default fixture({
  description:
    "agy holds a prompt open while a command it sent to the background itself runs: the panel's turn ends with the reply, a message sent meanwhile goes in with no load, and the command's end streams in as a wake-up turn",
  steps: [
    send(
      "Start the shell command `sleep 15 && echo bg-finished` with your own run_command tool, not the panel's run tool, and WaitMsBeforeAsync 500, so that it goes to the background; do not wait for it and do not check on it. Reply with the single word started and end your turn. When you are later told that command finished, reply with the single word done.",
    ),
    wait("result"),
    send("Reply with the single word here."),
    wait("result"),
    wait("idle"),
  ],
  verify(r) {
    expect(agentMessages(r)).toHaveLength(3);
    const [first, here, done] = agentMessages(r);
    expect(first.content.trim()).toBe("started");
    const card = first.events!.find((e) => e.kind === "subagent_start");
    expect(card?.subagent?.taskType).toBe("local_bash");
    expect(card?.subagent?.status).toBe("completed");
    expect(here.content.trim()).toBe("here");
    expect(here.events!.some((e) => e.kind === "notice")).toBe(false);
    // The command's end and agy's reply to it, live from the prompt agy held.
    expect(done.content.trim()).toBe("done");
    expect(done.events![0]).toMatchObject({
      kind: "notice",
      level: "wakeup",
      content: "`sleep 15 && echo bg-finished` finished",
    });
    // A load cancels the prompt agy holds, and the command with it: none.
    expect(r.sent.some((m) => m.method === "session/load")).toBe(false);
    expect(r.sessions.at(-1)!.runState).toBe("idle");
    expect(r.sessions.at(-1)!.backgroundTaskList).toEqual([]);
  },
});
