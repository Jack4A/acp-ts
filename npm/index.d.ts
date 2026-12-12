/// <reference lib="esnext.disposable" />
export type AgentKind = 'codex' | 'claude' | 'opencode' | 'gemini' | 'qwen' | 'kimi' | 'copilot' | 'cursor';
export type MaybePromise<T> = T | Promise<T>;
export type JsonObject = Record<string, unknown>;
export type ContentBlock = { type: 'text'; text: string; _meta?: JsonObject } | { type: 'image'; data: string; mimeType: string; _meta?: JsonObject } | ({ type: string } & JsonObject);
export type Input = string | ContentBlock[];
/** true allows this request once; false rejects it. */
export type PermissionDecision = boolean | 'allow-once' | 'reject-once' | { optionId: string };
export interface PermissionRequest {
  sessionId: string;
  toolCall: { toolCallId: string; title?: string; kind?: string; status?: string; [key: string]: unknown };
  options: { optionId: string; name: string; kind: string; [key: string]: unknown }[];
  [key: string]: unknown;
}
export interface QuestionRequest {
  sessionId?: string;
  mode: 'form' | 'url';
  message: string;
  requestedSchema?: JsonObject;
  url?: string;
  [key: string]: unknown;
}
export interface QuestionResponse {
  action: 'accept' | 'decline' | 'cancel';
  content?: unknown;
  _meta?: JsonObject;
}
interface InteractionBase { id: string; sessionId: string | null; turnId: string | null; blocking: boolean }
export type Interaction = (InteractionBase & { type: 'permission'; request: PermissionRequest }) | (InteractionBase & { type: 'question'; request: QuestionRequest });
export interface ModelDefinition { id: string; name?: string; contextWindow?: number }
export interface ProviderOptions {
  protocol: 'responses' | 'messages' | 'chat-completions';
  baseUrl: string;
  apiKeyEnv?: string;
  apiKey?: string;
}
/** Decision hooks receive raw values even when redactTools is enabled. */
export interface ToolRequest {
  sessionId: string;
  turnId: string;
  toolCallId: string;
  name: string;
  input: JsonObject;
  output: unknown;
}
export type BeforeToolDecision = { action: 'continue' } | { action: 'deny'; reason: string } | { action: 'replace_input'; input: JsonObject };
export type AfterToolDecision = { action: 'continue' } | { action: 'replace_output'; output: unknown };
export interface ToolRecord {
  sessionId: string;
  turnId: string;
  toolCallId: string;
  name: string | null;
  title: string | null;
  kind: string | null;
  status: string | null;
  input: unknown;
  output: unknown;
  content: unknown[];
  durationMs: number | null;
  truncated: boolean;
}
export interface HookStats { skippedUpdates: number; dropped: number; timedOut: number; failed: number }
export type ToolHandler = (tool: ToolRecord) => MaybePromise<void>;
export function workerHook(moduleURL: string | { toString(): string }, options?: { timeoutMs?: number; concurrency?: number }): ToolHandler;
export class ToolHooks implements Hooks {
  beforeTool?: (request: ToolRequest) => MaybePromise<BeforeToolDecision>;
  afterTool?: (request: ToolRequest) => MaybePromise<AfterToolDecision>;
  beforePrompt?: (blocks: ContentBlock[]) => MaybePromise<Input | null>;
  on(phase: 'started' | 'finished', handler: ToolHandler, options?: { name?: string }): () => void;
  toolStarted(tool: ToolRecord): Promise<void>;
  toolFinished(tool: ToolRecord): Promise<void>;
}
export interface Hooks {
  beforeTool?: (request: ToolRequest) => MaybePromise<BeforeToolDecision>;
  afterTool?: (request: ToolRequest) => MaybePromise<AfterToolDecision>;
  beforePrompt?: (blocks: ContentBlock[]) => MaybePromise<Input | null>;
  toolStarted?: (tool: ToolRecord) => MaybePromise<void>;
  toolFinished?: (tool: ToolRecord) => MaybePromise<void>;
}
export interface SpawnOptions {
  hooks?: Hooks;
  hookTimeoutMs?: number;
  hookCapacity?: number;
  maxToolCalls?: number;
  maxToolBytes?: number;
  redactTools?: boolean;
  agent?: AgentKind;
  executable?: string;
  args?: string[];
  env?: Record<string, string>;
  offline?: boolean;
  model?: string;
  models?: ModelDefinition[];
  provider?: ProviderOptions;
  thinkingEffort?: string;
  mode?: string;
  approvalMode?: string;
  allowUrlElicitation?: boolean;
  onInteraction?: (request: Interaction) => MaybePromise<PermissionDecision | QuestionResponse>;
  onPermission?: (request: PermissionRequest, context: Extract<Interaction, { type: 'permission' }>) => MaybePromise<PermissionDecision>;
  onQuestion?: (request: QuestionRequest, context: Extract<Interaction, { type: 'question' }>) => MaybePromise<QuestionResponse>;
}
export type PresetOptions = Omit<SpawnOptions, 'agent'>;
export interface SessionOptions { cwd?: string; model?: string; queueCapacity?: number; mcpServers?: JsonObject[]; meta?: JsonObject }
export type LifecycleEvent =
  | { type: 'agent_ready' | 'agent_closed' }
  | { type: 'session_started'; sessionId: string; resumed: boolean }
  | { type: 'session_closed'; sessionId: string }
  | { type: 'turn_queued' | 'turn_started'; sessionId: string; turnId: string }
  | { type: 'usage_updated'; sessionId: string; turnId: string; usage: JsonObject }
  | { type: 'turn_finished'; sessionId: string; turnId: string; stopReason: string }
  | { type: 'turn_skipped'; sessionId: string; turnId: string; reason: string }
  | { type: 'turn_error'; sessionId: string; turnId: string; error: unknown };
export interface Capabilities { toolEvents: boolean | null; toolResults: boolean | null; usage: boolean | null; toolInterception: boolean; toolOutputReplacement: boolean; resume: boolean; history: boolean; steer: boolean; close: boolean; list: boolean }
export interface InitializeInfo { protocolVersion: number; agentInfo?: { name: string; version?: string }; agentCapabilities: JsonObject; [key: string]: unknown }
export interface AuthMethod { id: string; name: string; description?: string; type?: string; [key: string]: unknown }
export interface AuthenticationState { status: 'unverified' | 'required' | 'authenticating' | 'authenticated' | 'failed' | 'closed'; methodId?: string; error?: unknown }
export type SessionStatus = 'idle' | 'running' | 'waiting' | 'compacting' | 'cancelling' | 'updating' | 'closing' | 'closed';
export type TurnStatus = 'queued' | 'submitted' | 'waiting' | 'compacting' | 'cancelling' | 'disconnected' | 'finished';
export interface State { status: string; turnId?: string; interactions?: number }
export interface SessionState extends State { status: SessionStatus }
export interface TurnState extends State { status: TurnStatus }
export interface Setting { id: string; current: string; options: { id: string; name: string; description?: string | null }[] }
export interface SessionSettings { model: Setting | null; thinkingEffort: Setting | null; mode: Setting | null; approvalMode: Setting | null }
export interface ModelList { current: string; models: { id: string; name: string; description?: string | null; group?: string | null }[] }
export interface PromptResponse { stopReason: string; [key: string]: unknown }
export interface Reply { hookStats: HookStats; toolCalls: ToolRecord[]; text: string; stopReason: string; response: PromptResponse }
export type TurnOutcome = { status: 'completed' | 'cancelled'; stopReason: string; response: PromptResponse } | { status: 'not_started'; reason: string };
export interface InteractionEvent { type: 'requested' | 'resolved' | 'complete'; interaction?: Interaction; resolution?: unknown; data?: unknown }
export interface Event {
  sessionId: string;
  turnId: string;
  sequence: number;
  type: 'text' | 'thought' | 'update' | 'interaction' | 'queued' | 'submitted' | 'steer' | 'finished';
  text?: string;
  thought?: string;
  update?: { sessionUpdate: string; [key: string]: unknown };
  interaction?: InteractionEvent;
  data?: unknown;
  outcome?: TurnOutcome;
  error?: { message: string; native: unknown };
}
export class SdkError extends Error {
  constructor(message: string, code: string, details?: unknown, cause?: unknown);
  readonly code: string;
  readonly details?: unknown;
}
export class Agent implements AsyncDisposable {
  private constructor();
  static spawn(options: SpawnOptions): Promise<Agent>;
  static codex(options?: PresetOptions): Promise<Agent>;
  static claude(options?: PresetOptions): Promise<Agent>;
  static opencode(options?: PresetOptions): Promise<Agent>;
  static gemini(options?: PresetOptions): Promise<Agent>;
  static qwen(options?: PresetOptions): Promise<Agent>;
  static kimi(options?: PresetOptions): Promise<Agent>;
  static copilot(options?: PresetOptions): Promise<Agent>;
  static cursor(options?: PresetOptions): Promise<Agent>;
  static command(executable: string, options?: PresetOptions): Promise<Agent>;
  static available(): { id: AgentKind; name: string }[];
  static install(agent: AgentKind, options?: { offline?: boolean }): Promise<{ agent: AgentKind; version: string; launcher: string; cached: boolean }>;
  readonly info: InitializeInfo;
  lifecycle(): AsyncIterableIterator<LifecycleEvent>;
  readonly capabilities: Capabilities;
  readonly authentication: AuthenticationState;
  readonly authMethods: AuthMethod[];
  readonly pendingInteractions: Interaction[];
  readonly closed: boolean;
  readonly stderr: string;
  session(options?: string | SessionOptions): Promise<Session>;
  resume(id: string, options?: string | SessionOptions): Promise<Session>;
  listSessions(options?: { cwd?: string; cursor?: string }): Promise<{ sessions: { sessionId: string; cwd: string; [key: string]: unknown }[]; nextCursor?: string }>;
  authenticate(methodId: string): Promise<JsonObject>;
  shutdown(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
export class Session implements AsyncDisposable {
  private constructor();
  readonly id: string;
  readonly state: SessionState;
  readonly settings: SessionSettings;
  readonly models: ModelList;
  readonly usage: JsonObject | null;
  readonly plan: JsonObject | null;
  readonly commands: { name: string; description: string; [key: string]: unknown }[];
  readonly queue: string[];
  readonly pendingInteractions: Interaction[];
  prompt(input: Input, options?: { collectTools?: boolean }): Promise<Reply>;
  start(input: Input, options?: { collectTools?: boolean }): Promise<Turn>;
  enqueue(input: Input, options?: { collectTools?: boolean }): Promise<Turn>;
  compact(): Promise<Turn>;
  command(name: string, args?: string): Promise<Turn>;
  setModel(id: string): Promise<void>;
  setMode(id: string): Promise<unknown>;
  setThinkingEffort(effort: string): Promise<void>;
  setApprovalMode(mode: string): Promise<void>;
  setConfig(id: string, value: string): Promise<unknown>;
  cancel(): Promise<void>;
  cancelAll(): Promise<void>;
  clearQueue(): Promise<void>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
export class Turn implements AsyncIterableIterator<Event> {
  private constructor();
  readonly id: string;
  readonly state: TurnState;
  readonly toolCalls: ToolRecord[];
  readonly hookStats: HookStats;
  result(): Promise<TurnOutcome>;
  steer(input: string): Promise<JsonObject>;
  cancel(): Promise<void>;
  nextEvent(): Promise<Event | null>;
  [Symbol.asyncIterator](): AsyncIterableIterator<Event>;
  next(): Promise<IteratorResult<Event>>;
  /** Breaking a for-await loop cancels this turn and aborts its queued follow-ups. */
  return(): Promise<IteratorResult<Event>>;
}
