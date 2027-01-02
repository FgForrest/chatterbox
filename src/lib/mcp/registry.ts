import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
    CallToolRequestSchema,
    type CallToolResult,
    ErrorCode,
    type ImageContent,
    ImageContentSchema,
    ListToolsRequestSchema,
    McpError,
    type Tool,
    type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type McpOutcome, recordMcpAccess } from "@/lib/mcp/audit";
import type { McpCaller } from "@/lib/mcp/caller";
import { McpToolError } from "@/lib/mcp/errors";
import type { McpRole } from "@/lib/mcp/roles";
import { MAX_SCREENSHOT_BYTES } from "@/lib/recording-sessions/screenshot-config";

/** What a tool's `run` gets besides its arguments. */
export interface ToolContext {
    caller: McpCaller;
    /** Ids this call read or changed, for the access log. */
    touched: string[];
    signal?: AbortSignal;
    image?: ImageContent;
}

/** One tool of the external MCP server. */
export interface McpToolDef {
    /** Snake-case name, unique in the registry. */
    name: string;
    /** The tool exists for a caller holding any of these roles. */
    anyOf: readonly McpRole[];
    /** And, when given, only for a caller it accepts (who they are now). */
    available?: (caller: McpCaller) => boolean;
    title: string;
    description: string;
    annotations: ToolAnnotations;
    /** Whether to reject undeclared arguments instead of dropping them. */
    strictInput?: true;
    /** The arguments this caller may pass. */
    input: (caller: McpCaller) => z.ZodRawShape;
    /** The structured result; undeclared fields are dropped. */
    output: z.ZodRawShape;
    image?: true;
    /**
     * Runs one call with validated arguments. Throw {@link McpToolError}
     * for a failure the caller may see; any other error reaches the caller
     * as "Internal error" only.
     */
    run: (
        context: ToolContext,
        args: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
}

/** A tool definition with typed arguments and result; see {@link defineTool}. */
export interface McpToolSpec<
    Input extends z.ZodRawShape,
    Output extends z.ZodRawShape,
> extends Omit<McpToolDef, "input" | "output" | "run"> {
    /** Every argument the tool knows. */
    input: Input;
    /**
     * Arguments this caller may not pass (they depend on roles). They are
     * left out of the caller's schema and dropped from a call, so they must
     * be optional in `input`.
     */
    hideInput?: (caller: McpCaller) => readonly (keyof Input & string)[];
    output: Output;
    run: (
        context: ToolContext,
        args: z.output<z.ZodObject<Input>>,
    ) => Promise<z.input<z.ZodObject<Output>>>;
}

/** An {@link McpToolDef} from a spec whose arguments and result are typed. */
export function defineTool<
    Input extends z.ZodRawShape,
    Output extends z.ZodRawShape,
>(spec: McpToolSpec<Input, Output>): McpToolDef {
    const { hideInput, input, run, ...rest } = spec;
    return {
        ...rest,
        input: (caller) => {
            const hidden = new Set<string>(hideInput?.(caller) ?? []);
            return Object.fromEntries(
                Object.entries(input).filter(([key]) => !hidden.has(key)),
            );
        },
        run: (context, args) =>
            run(context, args as z.output<z.ZodObject<Input>>),
    };
}

/** The tools a caller may see, in registry order. */
export function allowedTools(
    tools: readonly McpToolDef[],
    caller: McpCaller,
): McpToolDef[] {
    return tools.filter(
        (tool) =>
            tool.anyOf.some((role) => caller.roles.has(role)) &&
            (tool.available?.(caller) ?? true),
    );
}

const UNKNOWN_TOOL = "Unknown tool";
const INTERNAL_ERROR = "Internal error";

function success(
    value: Record<string, unknown>,
    image?: ImageContent,
): CallToolResult {
    return {
        content: [
            { type: "text", text: JSON.stringify(value) },
            ...(image ? [image] : []),
        ],
        structuredContent: value,
    };
}

function validImage(image: ImageContent) {
    if (
        !ImageContentSchema.safeParse(image).success ||
        (image.mimeType !== "image/jpeg" && image.mimeType !== "image/webp") ||
        image.data.length > Math.ceil(MAX_SCREENSHOT_BYTES / 3) * 4
    )
        return false;
    const bytes = Buffer.from(image.data, "base64");
    return (
        bytes.length > 0 &&
        bytes.length <= MAX_SCREENSHOT_BYTES &&
        bytes.toString("base64") === image.data
    );
}

function failure(error: McpToolError): CallToolResult {
    const body =
        error.details === undefined
            ? { error: error.message }
            : { error: error.message, details: error.details };
    return {
        content: [{ type: "text", text: JSON.stringify(body) }],
        isError: true,
    };
}

function issuesOf(error: z.ZodError): { path: string; message: string }[] {
    return error.issues.map((issue) => ({
        path: issue.path.map(String).join("."),
        message: issue.message,
    }));
}

function toolInputSchema(tool: McpToolDef, caller: McpCaller) {
    const input = tool.input(caller);
    return tool.strictInput ? z.strictObject(input) : z.object(input);
}

function listing(tool: McpToolDef, caller: McpCaller): Tool {
    return {
        name: tool.name,
        title: tool.title,
        description: tool.description,
        annotations: tool.annotations,
        inputSchema: z.toJSONSchema(toolInputSchema(tool, caller), {
            target: "draft-7",
            io: "input",
        }) as Tool["inputSchema"],
        outputSchema: z.toJSONSchema(z.object(tool.output), {
            target: "draft-7",
            io: "output",
        }) as Tool["outputSchema"],
    };
}

async function callTool(
    tool: McpToolDef,
    caller: McpCaller,
    ip: string | null,
    rawArgs: unknown,
    signal: AbortSignal,
): Promise<CallToolResult> {
    const context: ToolContext = { caller, touched: [], signal };
    const audit = (outcome: McpOutcome) =>
        recordMcpAccess({
            caller,
            tool: tool.name,
            outcome,
            targetIds: context.touched,
            ip,
        });
    const internal = async (error: unknown) => {
        await audit("error");
        console.error("[mcp] tool failed", {
            tool: tool.name,
            callerKind: caller.kind,
            clientId: caller.clientId,
            error: error instanceof Error ? error.message : String(error),
        });
        return failure(new McpToolError(INTERNAL_ERROR, "error"));
    };

    const args = toolInputSchema(tool, caller).safeParse(rawArgs ?? {});
    if (!args.success) {
        await audit("invalid");
        return failure(
            new McpToolError(
                "Invalid arguments",
                "invalid",
                tool.strictInput
                    ? args.error.issues.map((issue) => ({
                          path: issue.path.map(String).join("."),
                          code: issue.code,
                      }))
                    : issuesOf(args.error),
            ),
        );
    }
    let value: Record<string, unknown>;
    try {
        value = await tool.run(context, args.data);
    } catch (error) {
        if (!(error instanceof McpToolError)) return internal(error);
        await audit(error.outcome);
        return failure(error);
    }
    const output = z.object(tool.output).safeParse(value);
    if (!output.success) {
        return internal(
            new Error(
                `${tool.name} output outside its schema at ${issuesOf(
                    output.error,
                )
                    .map((issue) => issue.path || "(root)")
                    .join(", ")}`,
            ),
        );
    }
    const { image } = context;
    if (tool.image ? !image || !validImage(image) : image !== undefined)
        return internal(new Error("Tool returned an invalid image attachment"));
    await audit("ok");
    return success(
        output.data,
        image && { type: "image", data: image.data, mimeType: image.mimeType },
    );
}

/**
 * A fresh server for one request with only the caller's tools. Every
 * `tools/call` writes exactly one access-log row: a tool outside the
 * caller's roles answers like a name that does not exist ("Unknown tool").
 */
export function buildMcpServer(
    tools: readonly McpToolDef[],
    caller: McpCaller,
    ip: string | null,
    requestSignal?: AbortSignal,
): McpServer {
    const visible = allowedTools(tools, caller);
    const byName = new Map(visible.map((tool) => [tool.name, tool]));
    const known = new Set(tools.map((tool) => tool.name));
    const server = new McpServer(
        { name: "riffado", version: "1" },
        { capabilities: { tools: {} } },
    );
    server.server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: visible.map((tool) => listing(tool, caller)),
    }));
    server.server.setRequestHandler(
        CallToolRequestSchema,
        async (request, { signal }): Promise<CallToolResult> => {
            const { name, arguments: args, task } = request.params;
            const tool = byName.get(name);
            if (!tool) {
                await recordMcpAccess({
                    caller,
                    tool: known.has(name) ? name : null,
                    outcome: known.has(name) ? "denied" : "invalid",
                    ip,
                });
                return failure(new McpToolError(UNKNOWN_TOOL));
            }
            if (task) {
                await recordMcpAccess({
                    caller,
                    tool: name,
                    outcome: "invalid",
                    ip,
                });
                throw new McpError(
                    ErrorCode.InvalidParams,
                    "Task-augmented calls are not supported",
                );
            }
            return callTool(
                tool,
                caller,
                ip,
                args,
                requestSignal
                    ? AbortSignal.any([signal, requestSignal])
                    : signal,
            );
        },
    );
    return server;
}
