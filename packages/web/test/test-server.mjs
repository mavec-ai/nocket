/**
 * Static server for the built `@nocket/web` bundle with HTTP Range support
 * and optional CSP/COI fixture pages, shared by the browser test suites.
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";

const MIME = {
	".mjs": "text/javascript; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".wasm": "application/wasm",
	".html": "text/html; charset=utf-8",
	".erofs": "application/octet-stream",
};

export const FIXTURE_HTML =
	'<!doctype html><html><head><meta charset="utf-8"><title>nocket test</title></head><body></body></html>';

export const FIXTURE_PAGES = new Map([
	[
		"/csp-none.html",
		{
			"content-security-policy":
				"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'none'; connect-src 'self'",
		},
	],
	[
		"/csp-blob.html",
		{
			"content-security-policy":
				"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src blob:; connect-src 'self'",
		},
	],
	[
		"/coi.html",
		{
			"cross-origin-opener-policy": "same-origin",
			"cross-origin-embedder-policy": "require-corp",
		},
	],
]);

export function createDistServer({ dist, fixturePages = FIXTURE_PAGES }) {
	return createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		if (url.pathname === "/" || fixturePages.has(url.pathname)) {
			response.writeHead(200, {
				"content-type": MIME[".html"],
				...(fixturePages.get(url.pathname) ?? {}),
			});
			response.end(FIXTURE_HTML);
			return;
		}
		if (url.pathname === "/favicon.ico") {
			response.writeHead(204);
			response.end();
			return;
		}
		const relative = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, "");
		const file = join(dist, relative);
		if (!file.startsWith(dist + sep) || !existsSync(file) || !statSync(file).isFile()) {
			response.writeHead(404, { "content-type": "text/plain" });
			response.end("not found");
			return;
		}
		const size = statSync(file).size;
		const common = {
			"content-type": MIME[extname(file)] ?? "application/octet-stream",
			"cache-control": "no-store",
			"accept-ranges": "bytes",
			etag: `"${size}-${statSync(file).mtimeMs}"`,
			"last-modified": statSync(file).mtime.toUTCString(),
			"access-control-allow-origin": "*",
			"access-control-expose-headers":
				"Content-Range, Accept-Ranges, Content-Length, ETag, Last-Modified",
		};
		const range = request.headers.range;
		if (range !== undefined) {
			const match = /^bytes=(\d*)-(\d*)$/.exec(range);
			if (match === null || (match[1] === "" && match[2] === "")) {
				response.writeHead(416, { ...common, "content-range": `bytes */${size}` });
				response.end();
				return;
			}
			let start;
			let end;
			if (match[1] === "") {
				const suffix = Number(match[2]);
				start = Math.max(0, size - suffix);
				end = size - 1;
			} else {
				start = Number(match[1]);
				end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
			}
			if (
				!Number.isSafeInteger(start) ||
				!Number.isSafeInteger(end) ||
				start > end ||
				start >= size
			) {
				response.writeHead(416, { ...common, "content-range": `bytes */${size}` });
				response.end();
				return;
			}
			response.writeHead(206, {
				...common,
				"content-range": `bytes ${start}-${end}/${size}`,
				"content-length": end - start + 1,
			});
			if (request.method === "HEAD") {
				response.end();
				return;
			}
			createReadStream(file, { start, end }).pipe(response);
			return;
		}
		response.writeHead(200, { ...common, "content-length": size });
		if (request.method === "HEAD") {
			response.end();
			return;
		}
		createReadStream(file).pipe(response);
	});
}
