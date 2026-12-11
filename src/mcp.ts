// A small stdio MCP server, newline-delimited JSON-RPC 2.0, in place of the MCP SDK. See docs/specs/voice-turn.md.
import { z } from "zod";
import type { Json } from "./json.js";
import { errorMessage } from "./proc.js";

/** Newest first. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];

export interface TextContent {
  type: "text";
  text: string;
}
export interface CallToolResult {
  content: TextContent[];
  isError?: boolean;
}
export interface GetPromptResult {
  messages: { role: "user" | "assistant"; content: TextContent }[];
}

export interface ToolContext {
  signal: AbortSignal;
  /** Only there when the client sent a progressToken. */
  progress?: (message: string) => void;
}

interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

type RequestId = string | number;
interface ServerInfo {
  name: string;
  title?: string;
  version: string;
}

interface ToolListing {
  name: string;
  title?: string;
  description: string;
  inputSchema: z.core.JSONSchema.JSONSchema;
  annotations?: ToolAnnotations;
}
interface PromptListing {
  name: string;
  title?: string;
  description: string;
  arguments?: { name: string; description?: string; required: boolean }[];
}

interface Tool {
  listing: ToolListing;
  schema: z.ZodObject;
  run: (args: never, ctx: ToolContext) => Promise<CallToolResult>;
}

interface Prompt {
  listing: PromptListing;
  schema: z.ZodObject;
  get: (args: never) => GetPromptResult;
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;

const Id = z.union([z.string(), z.number()]);
const optional = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
// Lenient: a field of the wrong type counts as missing, and params that aren't an object as none (a missing name reads "undefined").
const Message = z.object({
  id: optional(Id),
  method: z.string(),
  params: z
    .object({
      protocolVersion: optional(z.string()),
      name: z.json().optional().transform(String),
      arguments: z.json().optional(),
      requestId: optional(Id),
      _meta: optional(z.object({ progressToken: optional(Id) })),
    })
    .catch({ name: "undefined" }),
});
type Params = z.infer<typeof Message>["params"];

type Result =
  | { protocolVersion: string; capabilities: { tools: Record<string, never>; prompts: Record<string, never> }; serverInfo: ServerInfo; instructions?: string }
  | { tools: ToolListing[] }
  | { prompts: PromptListing[] }
  | CallToolResult
  | GetPromptResult
  | Record<string, never>;
type Outgoing =
  | { id: RequestId | null; result: Result }
  | { id: RequestId | null; error: { code: number; message: string } }
  | { method: "notifications/progress"; params: { progressToken: RequestId; progress: number; message: string } };

function describeIssues(error: z.ZodError): string {
  return error.issues.map((i) => (i.path.length ? `${i.message} at ${i.path.join(".")}` : i.message)).join("; ");
}

export class StdioMcpServer {
  private readonly tools = new Map<string, Tool>();
  private readonly prompts = new Map<string, Prompt>();
  private readonly inFlight = new Map<RequestId, AbortController>();
  private output: NodeJS.WritableStream | null = null;

  constructor(
    private readonly info: ServerInfo,
    private readonly instructions?: string,
  ) {}

  registerTool<S extends z.ZodRawShape>(
    name: string,
    def: { title?: string; description: string; inputSchema: S; annotations?: ToolAnnotations },
    run: (args: z.infer<z.ZodObject<S>>, ctx: ToolContext) => Promise<CallToolResult>,
  ): void {
    const schema = z.object(def.inputSchema);
    this.tools.set(name, {
      listing: {
        name,
        title: def.title,
        description: def.description,
        inputSchema: z.toJSONSchema(schema, { target: "draft-7", io: "input" }),
        annotations: def.annotations,
      },
      schema,
      run: run as Tool["run"],
    });
  }

  registerPrompt<S extends Record<string, z.ZodString | z.ZodOptional<z.ZodString>>>(
    name: string,
    def: { title?: string; description: string; argsSchema?: S },
    get: (args: z.infer<z.ZodObject<S>>) => GetPromptResult,
  ): void {
    const shape = def.argsSchema ?? ({} as S);
    const args = Object.entries(shape).map(([argName, s]) => ({
      name: argName,
      description: s.description,
      required: !s.safeParse(undefined).success,
    }));
    this.prompts.set(name, {
      listing: { name, title: def.title, description: def.description, ...(args.length ? { arguments: args } : {}) },
      schema: z.object(shape),
      get: get as Prompt["get"],
    });
  }

  connect(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): void {
    this.output = output;
    output.on("error", () => {}); // stdin's close handles shutdown
    let buffer = "";
    input.setEncoding("utf8");
    input.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) this.receive(line);
      }
    });
  }

  close(): void {
    for (const controller of this.inFlight.values()) controller.abort();
    this.inFlight.clear();
  }

  private send(message: Outgoing): void {
    this.output?.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  private receive(line: string): void {
    let message: Json;
    try {
      message = JSON.parse(line);
    } catch {
      this.send({ id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    for (const m of Array.isArray(message) ? message : [message]) this.dispatch(m);
  }

  private dispatch(message: Json): void {
    const parsed = Message.safeParse(message);
    if (!parsed.success) return; // a response (this server never sends requests), or not a message
    const { id, method, params: p } = parsed.data;

    if (id === undefined) {
      if (method === "notifications/cancelled" && p.requestId !== undefined) this.inFlight.get(p.requestId)?.abort();
      return;
    }

    const controller = new AbortController();
    this.inFlight.set(id, controller);
    this.handle(method, p, controller.signal)
      .then(
        (result) => {
          if (!controller.signal.aborted) this.send({ id, result });
        },
        (err: unknown) => {
          if (controller.signal.aborted) return;
          const code = err instanceof RpcError ? err.code : -32603;
          this.send({ id, error: { code, message: errorMessage(err) } });
        },
      )
      .finally(() => this.inFlight.delete(id));
  }

  private async handle(method: string, params: Params, signal: AbortSignal): Promise<Result> {
    switch (method) {
      case "initialize": {
        const asked = params.protocolVersion;
        const protocolVersion = asked !== undefined && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
        return {
          protocolVersion,
          capabilities: { tools: {}, prompts: {} },
          serverInfo: this.info,
          ...(this.instructions ? { instructions: this.instructions } : {}),
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: [...this.tools.values()].map((t) => t.listing) };
      case "tools/call":
        return this.callTool(params, signal);
      case "prompts/list":
        return { prompts: [...this.prompts.values()].map((p) => p.listing) };
      case "prompts/get": {
        const prompt = this.prompts.get(params.name);
        if (!prompt) throw new RpcError(INVALID_PARAMS, `Prompt ${params.name} not found`);
        const parsed = prompt.schema.safeParse(params.arguments ?? {});
        if (!parsed.success) throw new RpcError(INVALID_PARAMS, `Invalid arguments for prompt ${params.name}: ${describeIssues(parsed.error)}`);
        return prompt.get(parsed.data as never);
      }
      default:
        throw new RpcError(METHOD_NOT_FOUND, "Method not found");
    }
  }

  private async callTool(params: Params, signal: AbortSignal): Promise<CallToolResult> {
    const name = params.name;
    const tool = this.tools.get(name);
    if (!tool) return { content: [{ type: "text", text: `Tool ${name} not found` }], isError: true };
    const parsed = tool.schema.safeParse(params.arguments ?? {});
    if (!parsed.success) {
      // a tool error, not a protocol error, so the model sees what to fix
      return { content: [{ type: "text", text: `Invalid arguments for tool ${name}: ${describeIssues(parsed.error)}` }], isError: true };
    }
    const token = params._meta?.progressToken;
    let count = 0;
    const progress =
      token !== undefined
        ? (message: string) => {
            if (!signal.aborted) this.send({ method: "notifications/progress", params: { progressToken: token, progress: ++count, message } });
          }
        : undefined;
    return tool.run(parsed.data as never, { signal, progress });
  }
}
