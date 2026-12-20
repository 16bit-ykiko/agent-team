import { expect } from "vitest";
import { agentMessages, fixture, send, wait } from "../fixture.ts";

export default fixture({
  description:
    "agy search_web formats its query and shows the returned search summary instead of a bare done",
  steps: [
    send(
      'Call search_web once with query "RFC 9110 HTTP Semantics status code 418", then reply with the single word ok, nothing else.',
    ),
    wait("idle"),
  ],
  verify(r) {
    const [msg] = agentMessages(r);
    expect(msg.content.trim().toLowerCase()).toContain("ok");
    const call = msg.events!.find(
      (e) => e.kind === "tool_use" && (e.toolName === "WebSearch" || e.toolName === "search_web"),
    );
    expect(call).toBeDefined();
    expect(call!.toolResult).toBeDefined();
    expect(call!.toolResult).not.toBe("done");
    expect(call!.toolResult!.length).toBeGreaterThan(20);
  },
});
