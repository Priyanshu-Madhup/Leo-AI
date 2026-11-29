import { invoke } from "@tauri-apps/api/core";

export interface HermesConfig {
  base: string;
  key: string;
  model: string;
  provider: string;
  hasModelKey: boolean;
}

export interface SessionInfo {
  id: string;
  title: string | null;
  preview: string | null;
  last_active: number;
  started_at: number;
  message_count: number;
  source: string;
}

export interface StoredMessage {
  role: string;
  content: string | null;
  tool_name?: string | null;
}

/**
 * ChatEvent types emitted during SSE streaming. Maps closely to Leo's
 * existing UI code structure (tool rows, approval cards, deltas, etc.).
 */
export type ChatEvent =
  | { type: "run"; runId: string }
  | { type: "reasoning" }
  | { type: "delta"; text: string }
  | { type: "tool_start"; id: string; name: string; label: string; brand?: { keys?: string[]; icon?: string } }
  | { type: "tool_done"; id: string; name: string; ok: boolean; error?: string | null }
  | { type: "approval_request"; runId: string; requestId: string; command: string; description: string; label: string; args: Record<string, unknown> }
  | { type: "completed"; content: string }
  | { type: "failed"; message: string };

/** Event emitted when a subagent reports status progress. */
export interface SubagentStatusEvent {
  id: string;
  description: string;
  status: string;
}

/** Event emitted when a subagent finishes (success or failure). */
export interface SubagentResultEvent {
  id: string;
  result: string;
  duration_seconds: number;
}

let cfg: HermesConfig | null = null;

/** Load /api/server info from the Rust backend via hermes_config(). */
export async function loadConfig(force = false): Promise<HermesConfig> {
  if (!cfg || force) cfg = await invoke<HermesConfig>("hermes_config");
  return cfg;
}

export async function ensureEngine(): Promise<void> {
  await invoke("ensure_gateway");
}

export async function restartEngine(): Promise<void> {
  await invoke("restart_gateway");
}

export async function setConfig(key: string, value: string): Promise<void> {
  await invoke("hermes_set", { key, value });
  cfg = null;
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const c = await loadConfig();
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${c.key}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const res = await fetch(`${c.base}${path}`, { ...init, headers });
  return res;
}

async function json<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await api(path, init);
  if (!res.ok) throw new Error(`${res.status} ${await res.text().catch(() => "")}`.trim());
  return (await res.json()) as T;
}

export async function listSessions(): Promise<SessionInfo[]> {
  const r = await json<{ data: (SessionInfo & { hidden?: boolean; archived?: boolean; is_internal_child?: boolean })[] }>("/api/sessions?limit=100");
  return r.data.filter((s) => !s.hidden && !s.archived && !s.is_internal_child && s.message_count > 0).sort((a, b) => b.last_active - a.last_active);
}

/** Leo's identity — used so the model knows who it is (answers "who are you" correctly). */
const LEO_PERSONA = JSON.stringify({
  name: "Leo",
  description: "An AI assistant with a living 3D orb for Windows",
});

export async function createSession(): Promise<string> {
  const r = await json<{ session: { id: string } }>("/api/sessions", { method: "POST", body: LEO_PERSONA });
  return r.session.id;
}

export async function deleteSession(id: string): Promise<void> {
  await api(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {});
}

export async function sessionMessages(id: string): Promise<StoredMessage[]> {
  const r = await json<{ data: StoredMessage[] }>(`/api/sessions/${encodeURIComponent(id)}/messages`);
  return r.data.filter((m) => (m.role === "user" || m.role === "assistant") && (m.content ?? "").trim() !== "");
}

export async function stopRun(runId: string): Promise<void> {
  await api(`/v1/runs/${encodeURIComponent(runId)}/stop`, { method: "POST", body: "{}" }).catch(() => {});
}

export async function answerApproval(runId: string, requestId: string, choice: "once" | "session" | "always" | "deny") {
  await api(`/v1/runs/${encodeURIComponent(runId)}/approval`, {
    method: "POST",
    body: JSON.stringify({ choice, request_id: requestId || undefined }),
  });
}

/** Streams one turn of a Hermes session; calls `onEvent` for each step. */
export async function streamChat(
  sessionId: string,
  message: string,
  onEvent: (e: ChatEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  let attempt = 0;
  for (;;) {
    const res = await api(`/api/sessions/${encodeURIComponent(sessionId)}/chat/stream`, {
      method: "POST",
      body: JSON.stringify({ message }),
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`Hermes returned ${res.status}`);
    const retry = await readStream(res.body, onEvent, attempt < 4);
    if (!retry) return;
    attempt++;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** Returns true when the engine was still starting and the turn should be retried. */
async function readStream(body: ReadableStream<Uint8Array>, onEvent: (e: ChatEvent) => void, canRetry: boolean): Promise<boolean> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let completed = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx).replace(/^\r?\n\r?\n/, "");
      let name = "message";
      const data: string[] = [];
      for (const line of raw.split(/\r?\n/)) {
        if (line.startsWith("event:")) name = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      if (!data.length) continue;
      let d: any;
      try { d = JSON.parse(data.join("\n")); } catch { continue; }
      const err = d?.error?.message ?? d?.error;
      if (name === "run.failed" || name === "error") {
        const msg = typeof err === "string" ? err : d?.message ?? "The run failed.";
        if (canRetry && /draining|starting/i.test(msg)) return true;
        onEvent({ type: "failed", message: msg });
        completed = true;
        continue;
      }
      switch (name) {
        case "run.started":
          onEvent({ type: "run", runId: d.run_id });
          break;
        case "reasoning.available":
        case "reasoning.delta":
          onEvent({ type: "reasoning" });
          break;
        case "assistant.delta":
        case "message.delta":
          if (d.delta) onEvent({ type: "delta", text: String(d.delta) });
          break;
        case "tool.started":
          onEvent({ type: "tool_start", id: d.tool_call_id ?? d.tool, name: d.tool ?? d.tool_name ?? "tool", label: d.preview ?? "", brand: d.brand ? { keys: d.brand.keys, icon: d.brand.icon } : undefined });
          break;
        case "tool.completed":
          onEvent({ type: "tool_done", id: d.tool_call_id ?? d.tool, name: d.tool ?? "tool", ok: !d.error, error: d.error ?? null });
          break;
        case "tool.failed":
          onEvent({ type: "tool_done", id: d.tool_call_id ?? d.tool, name: d.tool ?? "tool", ok: false, error: d.error ?? "Unknown failure" });
          break;
        case "approval.request":
          onEvent({ type: "approval_request", runId: d.run_id, requestId: d.request_id ?? "", command: d.command ?? d.preview ?? "", description: d.description ?? d.reason ?? "", label: d.label ?? "", args: d.args ?? {} });
          break;
        case "assistant.completed":
          completed = true;
          onEvent({ type: "completed", content: d.content ?? "" });
          break;
      }
    }
  }
  if (!completed) onEvent({ type: "completed", content: "" });
  return false;
}

// ---------- Subagent RPCs ----------

/** Launch a background worker process. Returns the worker ID. */
export async function spawnSubagent(
  description: string,
  goal: string,
  timeoutMinutes = 10,
): Promise<string> {
  return invoke<string>("spawn_subagent", {
    description,
    goal,
    timeoutMinutes,
  });
}

/** Stop a running subagent by ID. */
export async function stopSubagent(id: string): Promise<boolean> {
  return invoke<boolean>("stop_subagent", { id });
}

/** List all tracked subagents (active + recently completed). */
export async function listSubagents(): Promise<
  Array<{ id: string; description: string; duration_seconds: number }>
> {
  return invoke<Array<{ id: string; description: string; duration_seconds: number }>>(
    "list_subagents",
  );
}
