import { AsyncLocalStorage } from "async_hooks";
import { randomBytes } from "crypto";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import * as readline from "readline";
import { z } from "zod";
import type { PanelToolset } from "../project/tools";

export interface McpCallMeta {
  conversationId?: string;
  parentConversationId?: string;
  rootConversationId?: string;
}

const callMetaStore = new AsyncLocalStorage<McpCallMeta>();

export function currentMcpCallMeta(): McpCallMeta | undefined {
  return callMetaStore.getStore();
}

function parseCallMeta(params: Record<string, unknown>): McpCallMeta {
  const raw = params._meta;
  if (!raw || typeof raw !== "object") return {};
  const m = raw as Record<string, unknown>;
  const str = (k: string) => {
    const v = m[k];
    return typeof v === "string" && v ? v : undefined;
  };
  return {
    conversationId: str("antigravity.google/conversation_id"),
    parentConversationId: str("antigravity.google/parent_conversation_id"),
    rootConversationId: str("antigravity.google/root_conversation_id"),
  };
}

// The panel's tools as an MCP server on a Unix socket, for a backend that
// takes MCP servers only as commands it spawns (agy's ACP session/new:
// stdio servers alone). The command is this node piping its stdio to the
// socket, so the protocol is served here, in-process, like every other
// backend's panel tools. Newline-delimited JSON-RPC, the subset agy uses:
// server/discover, initialize, tools/list, tools/call, ping.
const PIPE =
  'const s=require("net").connect(process.argv[1]);process.stdin.pipe(s);s.pipe(process.stdout);' +
  's.on("error",()=>process.exit(1));s.on("close",()=>process.exit(0));';

export interface StdioServer {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

type Rpc = { id?: number | string; method?: string; params?: Record<string, unknown> };

// Gemini refuses a whole request whose tools hold an empty string in an
// enum ("INVALID_ARGUMENT ... enum[5]: cannot be empty"), and agy sends
// every tool with every request: such an enum becomes a string that names
// its values. The call is still checked against the tool's own schema.
export function forGemini(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(forGemini);
  if (!v || typeof v !== "object") return v;
  const o: Record<string, unknown> = Object.fromEntries(
    Object.entries(v).map(([k, x]) => [k, forGemini(x)]),
  );
  if (Array.isArray(o.enum) && o.enum.includes("")) {
    const values = o.enum.map((e) => JSON.stringify(e)).join(", ");
    delete o.enum;
    o.description = [o.description, `One of ${values}`].filter(Boolean).join(". ");
  }
  return o;
}

export class PanelMcpSocket {
  readonly path = path.join(
    os.tmpdir(),
    `agent-team-mcp-${process.pid}-${randomBytes(6).toString("hex")}.sock`,
  );
  private server = net.createServer((socket) => this.serve(socket));
  private sockets = new Set<net.Socket>();
  private closed = false;

  constructor(
    private tools: () => PanelToolset | null,
    // Each call's answer, which the backend may not pass on.
    private onAnswer?: (tool: string, args: unknown, text: string, isError: boolean) => void,
    // Identifies calls from a subagent conversation (agy 1.5.27+ sends
    // antigravity.google/conversation_id in tools/call _meta).
    private isSubagent?: (meta: McpCallMeta) => boolean,
    // Marks tools with _meta["antigravity/alwaysLoad"] so agy 1.5.26+ loads
    // them eagerly instead of behind call_mcp_tool.
    private alwaysLoad = true,
  ) {
    this.server.on("error", () => {});
  }

  listen(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("MCP socket is closed"));
    return new Promise((resolve, reject) => {
      const onError = (e: Error) => {
        this.server.off("close", onClose);
        reject(e);
      };
      const onClose = () => {
        this.server.off("error", onError);
        reject(new Error("MCP socket closed while starting"));
      };
      this.server.once("error", onError);
      this.server.once("close", onClose);
      this.server.listen(this.path, () => {
        this.server.off("error", onError);
        this.server.off("close", onClose);
        if (this.closed) {
          try {
            fs.rmSync(this.path, { force: true });
          } catch {
            // already removed
          }
          reject(new Error("MCP socket closed while starting"));
          return;
        }
        try {
          fs.chmodSync(this.path, 0o600);
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)));
          return;
        }
        resolve();
      });
    });
  }

  command(name: string): StdioServer {
    return { name, command: process.execPath, args: ["-e", PIPE, this.path], env: [] };
  }

  close(): void {
    this.closed = true;
    for (const s of this.sockets) s.destroy();
    this.server.close();
    try {
      fs.rmSync(this.path, { force: true });
    } catch {
      // not created yet or already removed
    }
  }

  private serve(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => {});
    const reply = (id: Rpc["id"], body: { result: unknown } | { error: unknown }) => {
      if (!socket.destroyed) socket.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n");
    };
    readline.createInterface({ input: socket }).on("line", (line) => {
      let msg: Rpc;
      try {
        msg = JSON.parse(line) as Rpc;
      } catch {
        return;
      }
      if (msg.id == null || !msg.method) return;
      void this.answer(msg.method, msg.params ?? {}).then(
        (result) => reply(msg.id, { result }),
        (e: Error & { code?: number }) =>
          reply(msg.id, { error: { code: e.code ?? -32603, message: e.message } }),
      );
    });
  }

  private async answer(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion:
            typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "agent-team", version: "1" },
        };
      // agy asks first and goes on to initialize when the answer is empty.
      case "server/discover":
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: (this.tools()?.tools ?? []).map((t) => {
            const { $schema: _, ...schema } = z.toJSONSchema(z.object(t.shape)) as Record<
              string,
              unknown
            >;
            return {
              name: t.name,
              description: t.description,
              inputSchema: forGemini(schema),
              ...(this.alwaysLoad && { _meta: { "antigravity/alwaysLoad": true } }),
            };
          }),
        };
      case "tools/call":
        return this.call(params);
      default:
        throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
    }
  }

  private async call(params: Record<string, unknown>) {
    const meta = parseCallMeta(params);
    const text = (t: string, isError = false) => {
      this.onAnswer?.(String(params.name), params.arguments, t, isError);
      return { content: [{ type: "text", text: t }], ...(isError && { isError: true }) };
    };
    const tool = this.tools()?.tools.find((t) => t.name === params.name);
    if (!tool) return text(`${String(params.name)} is not available to this session.`, true);
    if (tool.subagentRefusal && this.isSubagent?.(meta)) {
      return text(tool.subagentRefusal, true);
    }
    // Kept whole, a property the schema lacks too: the session matches
    // the call to agy's by its arguments.
    const args = z
      .object(tool.shape)
      .loose()
      .safeParse(params.arguments ?? {});
    if (!args.success) return text(z.prettifyError(args.error), true);
    try {
      return text(await callMetaStore.run(meta, () => tool.handler(args.data)));
    } catch (e) {
      return text(e instanceof Error ? e.message : String(e), true);
    }
  }
}
