/**
 * `@nocket/mcp` — a stdio MCP server that gives AI agents a portable Linux
 * sandbox (Nocket). Use the `nocket-mcp` binary, or build a server in-process:
 *
 * ```ts
 * import { createNocketMcpServer } from "@nocket/mcp";
 * import { parseMcpArgs } from "@nocket/mcp";
 * ```
 */

export {
	HELP_TEXT,
	MCP_VERSION,
	type McpConfig,
	type McpMount,
	McpUsageError,
	type ParsedMcpArgs,
	parseMcpArgs,
} from "./config.ts";
export {
	createNocketMcpServer,
	type McpToolTextResult,
	type NocketMcpServer,
} from "./server.ts";
