import { useState, useRef, useEffect, useCallback, useReducer } from "react";
import type {
  AgentPreset,
  ModelOption,
  CommandInfo,
  HostInfo,
  HostConfig,
  SystemStatus,
  SearchHit,
  QuotaEntry,
  StreamEvent,
} from "./types";
import type { PendingEvent } from "./stream";
import { workspaceReducer, type DetailRequests } from "./workspaceReducer";
import { projectReducer } from "./projectReducer";
import { useServerActions } from "./serverActions";
import { useStreamScheduler } from "./streamScheduler";
import { AUTO_RELOAD, useConnection } from "./connection";
export { AUTO_RELOAD, HEARTBEAT_MS, PROBE_TIMEOUT_MS } from "./connection";
export { HIDDEN_FLUSH_MS } from "./streamScheduler";
export type * from "./types";

export type Server = ReturnType<typeof useServer>;
export function useServer() {
  const [{ workspaces, refetch }, dispatch] = useReducer(workspaceReducer, {
    workspaces: [],
    refetch: new Map(),
  });
  const [{ projects, issues }, dispatchProject] = useReducer(projectReducer, {
    projects: [],
    issues: {},
  });
  const latest = useRef<{ query?: string; prefix?: string }>({});
  const apply = useCallback((batch: PendingEvent[]) => dispatch({ type: "batch", batch }), []);
  const scheduler = useStreamScheduler(apply);
  const markLoading = useCallback((wsId: string) => dispatch({ type: "loading", wsId }), []);
  const [presets, setPresets] = useState<AgentPreset[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [commands, setCommands] = useState<CommandInfo[]>([]);
  const [accounts, setAccounts] = useState<string[]>([]);
  const [defaultAccount, setDefaultAccountState] = useState<string | null>(null);
  const [hosts, setHosts] = useState<HostInfo[]>([]);
  const [hostConfigs, setHostConfigs] = useState<Record<string, HostConfig>>({});
  const [systemStatus, setSystemStatus] = useState<SystemStatus | null>(null);
  const [archiveAfterDays, setArchiveAfterDays] = useState<number>(0);
  const [voiceEnabled, setVoiceEnabled] = useState<boolean>(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const [searchResults, setSearchResults] = useState<{ query: string; hits: SearchHit[] }>({
    query: "",
    hits: [],
  });
  const [dirSuggestions, setDirSuggestions] = useState<{ prefix: string; dirs: string[] }>({
    prefix: "",
    dirs: [],
  });
  const pendingWork = useRef<() => "busy" | "draft" | null>(() => null);
  const [build, setBuild] = useState(() => {
    const id =
      !import.meta.env.DEV &&
      document.querySelector<HTMLMetaElement>('meta[name="agent-team-build"]')?.content;
    return id ? { loaded: id, current: id } : undefined;
  });
  const loaded = useRef(build?.loaded);
  const reloading = useRef(false);
  const handleServerMessage = useCallback(
    (msg: Record<string, unknown>) => {
      switch (msg.type) {
        case "init": {
          const buildId = msg.buildId as string | undefined;
          if (buildId && !import.meta.env.DEV) {
            loaded.current ||= buildId;
            setBuild({ loaded: loaded.current, current: buildId });
            if (loaded.current !== buildId && !pendingWork.current() && !reloading.current) {
              reloading.current = true;
              try {
                sessionStorage.setItem(AUTO_RELOAD, "1");
              } catch {}
              window.location.reload();
              return;
            }
          }

          scheduler.flush();
          dispatch({ type: "frame", frame: msg });
          dispatchProject(msg);
          const config = msg.config as {
            presets: AgentPreset[];
            models: ModelOption[];
            commands: CommandInfo[];
            hosts: Record<string, HostConfig>;
            accounts?: string[];
            defaultAccount?: string | null;
            archiveAfterDays?: number;
            voiceEnabled?: boolean;
          };
          setPresets(config.presets);
          setModels(config.models);
          setAccounts(config.accounts ?? []);
          setDefaultAccountState(config.defaultAccount ?? null);
          setArchiveAfterDays(config.archiveAfterDays ?? 0);
          setVoiceEnabled(Boolean(config.voiceEnabled));
          if (config.commands) setCommands(config.commands);
          if (config.hosts) setHostConfigs(config.hosts);
          if (msg.hosts) setHosts(msg.hosts as HostInfo[]);
          break;
        }

        case "project_deleted":
        case "project_issues":
        case "project_updated":
          dispatchProject(msg);
          break;
        case "hosts_update":
          setHosts(msg.hosts as HostInfo[]);
          break;

        case "commands_update":
          setCommands(msg.commands as CommandInfo[]);
          break;

        case "stream_event": {
          if (!msg.event) break;
          scheduler.enqueue({
            wsId: msg.workspaceId as string,
            messageId: msg.messageId as string,
            event: msg.event as StreamEvent,
          });
          break;
        }
        case "config_update":
          setAccounts((msg.accounts as string[]) ?? []);
          setDefaultAccountState((msg.defaultAccount as string | null) ?? null);
          if (typeof msg.voiceEnabled === "boolean") setVoiceEnabled(msg.voiceEnabled);
          break;

        case "default_account":
          setDefaultAccountState((msg.account as string | null) ?? null);
          break;

        case "search_results":
          if (latest.current.query !== undefined && latest.current.query !== msg.query) break;
          setSearchResults({ query: msg.query as string, hits: msg.hits as SearchHit[] });
          break;

        case "dirs":
          if (latest.current.prefix !== undefined && latest.current.prefix !== msg.prefix) break;
          setDirSuggestions({ prefix: msg.prefix as string, dirs: msg.dirs as string[] });
          break;

        case "system_status":
          setSystemStatus({
            osName: msg.osName as string,
            osArch: msg.osArch as string,
            cpuModel: msg.cpuModel as string,
            cpuCores: msg.cpuCores as number,
            cpuUsage: msg.cpuUsage as number,
            memTotal: msg.memTotal as number,
            memUsed: msg.memUsed as number,
            uptime: msg.uptime as number,
            hostname: msg.hostname as string,
            quota: (msg.quota as QuotaEntry[]) ?? [],
          });
          break;

        case "pong":
          // Answer to a liveness probe; receipt alone clears the timer.
          break;

        case "error":
          console.error("[server]", msg.message);
          setLastError(String(msg.message));
          break;

        default:
          if (
            msg.type === "message_done" ||
            msg.type === "workspace_messages" ||
            msg.type === "message_details" ||
            msg.type === "subagent_events"
          )
            scheduler.flush();
          dispatch({ type: "frame", frame: msg });
      }
    },
    [scheduler],
  );
  const useMock = import.meta.env.DEV && new URLSearchParams(window.location.search).has("mock");
  const useReplay =
    import.meta.env.DEV && new URLSearchParams(window.location.search).has("replay");

  const connection = useConnection(!useMock && !useReplay, handleServerMessage);
  const actions = useServerActions(
    connection,
    handleServerMessage,
    markLoading,
    setLastError,
    latest,
  );
  const { loadMessageDetails } = actions;
  const [demoConnected, setDemoConnected] = useState(false);
  const connected = connection.connected || demoConnected;

  const { generation } = connection;
  const requested = useRef<{ generation: typeof generation; ids: DetailRequests }>({
    generation,
    ids: new Map(),
  });
  useEffect(() => {
    if (!connected) return;
    const last = requested.current;
    for (const [wsId, ids] of refetch) {
      const sent = last.generation === generation ? last.ids.get(wsId) : undefined;
      for (const [id, token] of ids)
        if (sent?.get(id) !== token && !loadMessageDetails(wsId, id)) return;
    }
    requested.current = { generation, ids: refetch };
  }, [connected, generation, refetch, loadMessageDetails]);

  useEffect(() => {
    let disposed = false;
    if (import.meta.env.DEV && useMock) {
      void import("../dev/mockData").then(
        ({
          MOCK_WORKSPACES,
          MOCK_PROJECT_WORKSPACES,
          MOCK_PROJECTS,
          MOCK_PRESETS,
          MOCK_MODELS,
          MOCK_SYSTEM_STATUS,
        }) => {
          if (disposed) return;
          dispatch({
            type: "frame",
            frame: { type: "init", workspaces: [...MOCK_WORKSPACES, ...MOCK_PROJECT_WORKSPACES] },
          });
          dispatchProject({ type: "init", projects: MOCK_PROJECTS });
          setPresets(MOCK_PRESETS);
          setModels(MOCK_MODELS);
          setSystemStatus(MOCK_SYSTEM_STATUS);

          setDemoConnected(true);
        },
      );
    } else if (import.meta.env.DEV && useReplay) {
      setDemoConnected(true);
      void import("../dev/replay").then(({ startReplay }) => {
        if (!disposed)
          void startReplay((frame) => {
            if (!disposed) handleServerMessage(frame);
          }).catch((e) => console.error("[replay]", e));
      });
    }
    return () => {
      disposed = true;
    };
  }, [useMock, useReplay, handleServerMessage]);

  return {
    build,
    pendingWork,
    workspaces,
    projects,
    issues,
    connected,
    generation,
    presets,
    models,
    commands,
    hosts,
    hostConfigs,
    systemStatus,
    archiveAfterDays,
    voiceEnabled,
    lastError,

    accounts,
    defaultAccount,
    searchResults,
    dirSuggestions,
    ...actions,
  };
}
