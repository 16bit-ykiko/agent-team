import { act } from "@testing-library/react";
// Minimal WebSocket stand-in: the test opens it, feeds frames, and watches
// what the hook sends. Never closes on its own, like a socket whose peer
// vanished without a FIN.
export class FakeSocket {
  static instances: FakeSocket[] = [];
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  receive(frame: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify(frame) }));
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeSocket.CLOSED;
  }
  // The peer went away and the browser noticed.
  drop() {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
  frames(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

export function openWorkspaces() {
  const socket = FakeSocket.instances.at(-1)!;
  const agents = ["Alice", "Bob"].map((name, i) => ({
    id: name,
    name,
    model: "m",
    avatar: name[0],
    color: "#888",
    isDefault: !i,
  }));
  act(() => socket.open());
  socket.receive({
    type: "init",
    workspaces: ["alpha", "beta"].map((id, i) => ({
      id,
      name: id,
      project: "repo",
      hostId: "local",
      cwd: "/repo",
      agents,
      messages: [],
      createdAt: 100 - i,
    })),
    config: {
      presets: [],
      models: [],
      commands: [{ name: "model" }, { name: "effort" }],
      hosts: {},
    },
    hosts: [],
  });
  socket.receive({
    type: "workspace_messages",
    workspaceId: "alpha",
    hasMore: true,
    messages: [message(20), message(21)],
  });
  return socket;
}

export function message(timestamp: number) {
  return {
    id: "m" + timestamp,
    kind: "agent",
    status: "done",
    content: "text " + timestamp,
    agentId: "Alice",
    timestamp,
  };
}
