#!/usr/bin/env node
/**
 * `nocket-mcp`: stdio MCP server entry point.
 */
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import {
	HELP_TEXT,
	MCP_VERSION,
	McpUsageError,
	type ParsedMcpArgs,
	parseMcpArgs,
} from "./config.ts";
import { createNocketMcpServer } from "./server.ts";

async function main(argv: string[]): Promise<number> {
	let parsed: ParsedMcpArgs;
	try {
		parsed = parseMcpArgs(argv);
	} catch (error) {
		if (error instanceof McpUsageError) {
			process.stderr.write(`error: ${error.message}\n`);
			if (error.hint !== undefined) {
				process.stderr.write(`hint: ${error.hint}\n`);
			}
			return 2;
		}
		throw error;
	}
	if (parsed.kind === "help") {
		process.stdout.write(HELP_TEXT);
		return 0;
	}
	if (parsed.kind === "version") {
		process.stdout.write(`${MCP_VERSION}\n`);
		return 0;
	}

	const runtime = createNocketMcpServer(parsed.config);
	let exiting = false;
	const finish = (code: number) => {
		if (exiting) {
			return;
		}
		exiting = true;
		void runtime.close().finally(() => {
			process.exit(code);
		});
	};
	process.on("SIGINT", () => finish(130));
	process.on("SIGTERM", () => finish(143));
	process.on("uncaughtException", (error) => {
		process.stderr.write(`fatal: ${error.stack ?? error.message}\n`);
		finish(1);
	});
	process.on("unhandledRejection", (error) => {
		process.stderr.write(
			`fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
		);
		finish(1);
	});

	const transport = new StdioServerTransport();
	// The transport/connection closing (stdin EOF) triggers runtime shutdown
	// through server.server.onclose inside createNocketMcpServer.
	await runtime.server.connect(transport);
	return await new Promise<number>((resolve) => {
		process.once("beforeExit", () => resolve(0));
	});
}

main(process.argv.slice(2)).then(
	(code) => {
		if (code !== 0) {
			process.exitCode = code;
		}
	},
	(error: unknown) => {
		process.stderr.write(
			`fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
		);
		process.exitCode = 1;
	},
);
