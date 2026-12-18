/**
 * Static file server for the Nocket browser demo.
 *
 * Serves `demo/dist` with byte-range support (206 / 416 + Content-Range) so
 * `@nocket/alpine` can read `nocket/alpine.erofs` the same way it does on a
 * production static host. Also usable as a module:
 *
 *   import { createStaticServer } from "./serve.mjs";
 *   const server = createStaticServer({ root: "demo/dist" });
 *
 * CLI: `node demo/serve.mjs` (PORT/HOST overridable; defaults 4173 / 127.0.0.1).
 */
import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

/** MIME types for the files served by the demo. */
export const MIME_TYPES = Object.freeze({
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".wasm": "application/wasm",
	".erofs": "application/octet-stream",
	".txt": "text/plain; charset=utf-8",
	".ico": "image/x-icon",
});

/**
 * @typedef {object} StaticRequest
 * @property {string | undefined} method
 * @property {string} path
 * @property {string | undefined} range
 * @property {number} status
 */

/**
 * @typedef {object} StaticServerOptions
 * @property {string} root directory to serve (resolved through symlinks)
 * @property {(entry: StaticRequest) => void} [onRequest] diagnostic hook
 * @property {string} [cacheControl]
 */

/**
 * Parse a single `bytes=` range header.
 * @param {string | undefined} header
 * @param {number} size
 * @returns {{ kind: "none" } | { kind: "invalid" } | { kind: "range", start: number, end: number }}
 */
export function parseByteRange(header, size) {
	if (header === undefined) {
		return { kind: "none" };
	}
	const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
	if (match === null) {
		return { kind: "invalid" };
	}
	const [, rawStart, rawEnd] = match;
	if (rawStart === "" && rawEnd === "") {
		return { kind: "invalid" };
	}
	if (rawStart === "") {
		const suffix = Number(rawEnd);
		if (!Number.isSafeInteger(suffix) || suffix <= 0 || size === 0) {
			return { kind: "invalid" };
		}
		return { kind: "range", start: Math.max(0, size - suffix), end: size - 1 };
	}
	const start = Number(rawStart);
	if (!Number.isSafeInteger(start) || start >= size) {
		return { kind: "invalid" };
	}
	if (rawEnd === "") {
		return { kind: "range", start, end: size - 1 };
	}
	const parsedEnd = Number(rawEnd);
	if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) {
		return { kind: "invalid" };
	}
	return { kind: "range", start, end: Math.min(parsedEnd, size - 1) };
}

/** @param {string | string[] | undefined} value */
function headerValue(value) {
	return Array.isArray(value) ? value[0] : value;
}

/**
 * Create an HTTP server that serves `root` with Range support.
 * @param {StaticServerOptions} options
 */
export function createStaticServer({ root, onRequest, cacheControl = "no-cache" } = {}) {
	if (typeof root !== "string" || root.length === 0) {
		throw new TypeError("createStaticServer: root directory is required");
	}
	const rootPath = realpathSync(resolve(root));

	/**
	 * @param {import("node:http").IncomingMessage} request
	 * @param {import("node:http").ServerResponse} response
	 */
	const handle = async (request, response) => {
		const rangeHeader = headerValue(request.headers.range);
		/** @type {string} */
		let pathname = "/";
		/** @param {number} status */
		const record = (status) => {
			if (onRequest === undefined) {
				return;
			}
			try {
				onRequest({ method: request.method, path: pathname, range: rangeHeader, status });
			} catch {
				// A diagnostic callback must never break request handling.
			}
		};
		/**
		 * @param {number} status
		 * @param {Record<string, string>} headers
		 * @param {string} [body]
		 */
		const reply = (status, headers, body = "") => {
			const payload = Buffer.from(body);
			record(status);
			response.writeHead(status, {
				"content-length": String(payload.byteLength),
				...headers,
			});
			if (request.method === "HEAD" || payload.byteLength === 0) {
				response.end();
				return;
			}
			response.end(payload);
		};

		const textHeaders = { "content-type": "text/plain; charset=utf-8" };
		if (request.method !== "GET" && request.method !== "HEAD") {
			reply(405, { ...textHeaders, allow: "GET, HEAD" }, "method not allowed\n");
			return;
		}
		let url;
		try {
			url = new URL(request.url ?? "/", "http://localhost");
		} catch {
			reply(400, textHeaders, "bad request\n");
			return;
		}
		try {
			pathname = decodeURIComponent(url.pathname);
		} catch {
			reply(400, textHeaders, "bad request\n");
			return;
		}
		if (pathname.includes("\0")) {
			reply(400, textHeaders, "bad request\n");
			return;
		}
		const requestPath = pathname.endsWith("/") ? `${pathname}index.html` : pathname;
		const relative = requestPath.replace(/^([/\\])+/, "");
		if (relative.split(/[\\/]/).includes("..")) {
			reply(403, textHeaders, "forbidden\n");
			return;
		}
		const file = resolve(rootPath, relative);
		if (file !== rootPath && !file.startsWith(`${rootPath}${sep}`)) {
			reply(403, textHeaders, "forbidden\n");
			return;
		}
		let stats;
		try {
			stats = statSync(file);
		} catch {
			reply(404, textHeaders, "not found\n");
			return;
		}
		if (!stats.isFile()) {
			reply(404, textHeaders, "not found\n");
			return;
		}
		let realFile;
		try {
			realFile = realpathSync(file);
		} catch {
			reply(404, textHeaders, "not found\n");
			return;
		}
		if (realFile !== rootPath && !realFile.startsWith(`${rootPath}${sep}`)) {
			reply(403, textHeaders, "forbidden\n");
			return;
		}

		const size = stats.size;
		const parsedRange =
			rangeHeader === undefined ? { kind: "none" } : parseByteRange(rangeHeader, size);
		if (parsedRange.kind === "invalid") {
			reply(416, { ...textHeaders, "content-range": `bytes */${size}` });
			return;
		}
		const baseHeaders = {
			"accept-ranges": "bytes",
			"cache-control": cacheControl,
			"content-type": MIME_TYPES[extname(realFile).toLowerCase()] ?? "application/octet-stream",
			etag: `"${size.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`,
			"last-modified": stats.mtime.toUTCString(),
		};
		if (parsedRange.kind === "range") {
			const { start, end } = parsedRange;
			record(206);
			response.writeHead(206, {
				...baseHeaders,
				"content-range": `bytes ${start}-${end}/${size}`,
				"content-length": String(end - start + 1),
			});
			if (request.method === "HEAD") {
				response.end();
				return;
			}
			try {
				await pipeline(createReadStream(realFile, { start, end }), response);
			} catch (error) {
				if (!response.destroyed && error?.code !== "ERR_STREAM_PREMATURE_CLOSE") {
					response.destroy(error);
				}
			}
			return;
		}
		record(200);
		response.writeHead(200, { ...baseHeaders, "content-length": String(size) });
		if (request.method === "HEAD" || size === 0) {
			response.end();
			return;
		}
		try {
			await pipeline(createReadStream(realFile), response);
		} catch (error) {
			if (!response.destroyed && error?.code !== "ERR_STREAM_PREMATURE_CLOSE") {
				response.destroy(error);
			}
		}
	};

	return createServer((request, response) => {
		handle(request, response).catch((error) => {
			if (!response.headersSent) {
				response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
				response.end("internal server error\n");
			} else if (!response.destroyed) {
				response.destroy(error);
			}
		});
	});
}

const isMain = (() => {
	const entry = process.argv[1];
	if (entry === undefined) {
		return false;
	}
	try {
		return import.meta.url === pathToFileURL(realpathSync(entry)).href;
	} catch {
		return false;
	}
})();

if (isMain) {
	const dist = fileURLToPath(new URL("./dist", import.meta.url));
	if (!existsSync(join(dist, "index.html"))) {
		console.error("demo/dist/index.html not found. Run `bun run build:demo` first.");
		process.exit(1);
	}
	const host = process.env.HOST ?? "127.0.0.1";
	const port = Number(process.env.PORT ?? "4173");
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		console.error(`invalid PORT: ${process.env.PORT}`);
		process.exit(1);
	}
	const server = createStaticServer({ root: dist });
	server.on("error", (error) => {
		console.error(`demo server error: ${error.message}`);
		process.exit(1);
	});
	server.listen(port, host, () => {
		const address = server.address();
		const actualPort = typeof address === "object" && address !== null ? address.port : port;
		console.log(`Nocket demo serving ${dist}\n  http://${host}:${actualPort}/`);
	});
	const close = () => {
		server.close(() => process.exit(0));
		setTimeout(() => process.exit(0), 1000).unref();
	};
	process.on("SIGINT", close);
	process.on("SIGTERM", close);
}
