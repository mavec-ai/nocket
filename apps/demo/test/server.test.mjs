import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createStaticServer, parseByteRange } from "../serve.mjs";

const DATA = Buffer.from(Array.from({ length: 256 }, (_, index) => index));

let tempRoot;
let servedRoot;
let port;
let server;
const requests = [];

before(async () => {
	tempRoot = await mkdtemp(join(tmpdir(), "nocket-demo-server-"));
	servedRoot = join(tempRoot, "site");
	await mkdir(join(servedRoot, "nested"), { recursive: true });
	await writeFile(join(servedRoot, "index.html"), "<!doctype html><title>demo</title>\n");
	await writeFile(join(servedRoot, "app.mjs"), "export const answer = 42;\n");
	await writeFile(join(servedRoot, "image.wasm"), new Uint8Array([0, 97, 115, 109]));
	await writeFile(join(servedRoot, "unknown.erofs"), Buffer.from("erofs"));
	await writeFile(join(servedRoot, "data.bin"), DATA);
	await writeFile(join(servedRoot, "empty.txt"), "");
	await writeFile(join(servedRoot, "nested", "file.txt"), "nested\n");
	await writeFile(join(servedRoot, "secret.txt"), "inside\n");
	await writeFile(join(tempRoot, "outside.txt"), "outside-secret\n");
	await symlink(join(tempRoot, "outside.txt"), join(servedRoot, "linked.txt"));
	server = createStaticServer({ root: servedRoot, onRequest: (entry) => requests.push(entry) });
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	port = server.address().port;
});

after(async () => {
	await new Promise((resolve) => server.close(resolve));
	await rm(tempRoot, { recursive: true, force: true });
});

function request(path, { method = "GET", headers = {} } = {}) {
	return new Promise((resolve, reject) => {
		const req = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (response) => {
			const chunks = [];
			response.on("data", (chunk) => chunks.push(chunk));
			response.on("end", () => {
				resolve({
					status: response.statusCode,
					headers: response.headers,
					body: Buffer.concat(chunks),
				});
			});
		});
		req.on("error", reject);
		req.end();
	});
}

test("parseByteRange covers open, closed, suffix and invalid ranges", () => {
	assert.deepEqual(parseByteRange(undefined, 10), { kind: "none" });
	assert.deepEqual(parseByteRange("bytes=0-3", 10), { kind: "range", start: 0, end: 3 });
	assert.deepEqual(parseByteRange("bytes=5-", 10), { kind: "range", start: 5, end: 9 });
	assert.deepEqual(parseByteRange("bytes=-4", 10), { kind: "range", start: 6, end: 9 });
	assert.deepEqual(parseByteRange("bytes=-40", 10), { kind: "range", start: 0, end: 9 });
	assert.deepEqual(parseByteRange("bytes=2-999", 10), { kind: "range", start: 2, end: 9 });
	assert.deepEqual(parseByteRange("bytes=0-0", 10), { kind: "range", start: 0, end: 0 });
	for (const invalid of [
		"bytes=",
		"bytes=-",
		"bytes=-0",
		"bytes=10-",
		"bytes=5-4",
		"bytes=abc",
		"bytes=0-1,3-4",
		"items=0-1",
	]) {
		assert.deepEqual(parseByteRange(invalid, 10), { kind: "invalid" }, invalid);
	}
	assert.deepEqual(parseByteRange("bytes=0-", 0), { kind: "invalid" });
	assert.deepEqual(parseByteRange("bytes=-1", 0), { kind: "invalid" });
});

test("serves index, nested files, MIME types and validators", async () => {
	const index = await request("/");
	assert.equal(index.status, 200);
	assert.equal(index.headers["content-type"], "text/html; charset=utf-8");
	assert.equal(index.headers["accept-ranges"], "bytes");
	assert.equal(index.headers["content-length"], "35");
	assert.equal(index.body.toString(), "<!doctype html><title>demo</title>\n");
	assert.match(index.headers.etag, /^"[0-9a-f]+-[0-9a-f]+"$/);
	assert.ok(Date.parse(index.headers["last-modified"]) > 0);

	const again = await request("/");
	assert.equal(again.headers.etag, index.headers.etag);
	assert.equal(again.headers["last-modified"], index.headers["last-modified"]);

	const mjs = await request("/app.mjs");
	assert.equal(mjs.headers["content-type"], "text/javascript; charset=utf-8");
	const wasm = await request("/image.wasm");
	assert.equal(wasm.headers["content-type"], "application/wasm");
	const erofs = await request("/unknown.erofs");
	assert.equal(erofs.headers["content-type"], "application/octet-stream");
	const nested = await request("/nested/file.txt");
	assert.equal(nested.status, 200);
	assert.equal(nested.body.toString(), "nested\n");
});

test("serves byte ranges with 206 and correct Content-Range", async () => {
	const closed = await request("/data.bin", { headers: { range: "bytes=0-15" } });
	assert.equal(closed.status, 206);
	assert.equal(closed.headers["content-range"], "bytes 0-15/256");
	assert.equal(closed.headers["content-length"], "16");
	assert.equal(closed.headers["accept-ranges"], "bytes");
	assert.deepEqual(closed.body, DATA.subarray(0, 16));

	const open = await request("/data.bin", { headers: { range: "bytes=240-" } });
	assert.equal(open.status, 206);
	assert.equal(open.headers["content-range"], "bytes 240-255/256");
	assert.equal(open.headers["content-length"], "16");
	assert.deepEqual(open.body, DATA.subarray(240));

	const suffix = await request("/data.bin", { headers: { range: "bytes=-10" } });
	assert.equal(suffix.status, 206);
	assert.equal(suffix.headers["content-range"], "bytes 246-255/256");
	assert.deepEqual(suffix.body, DATA.subarray(246));

	const clamped = await request("/data.bin", { headers: { range: "bytes=250-999" } });
	assert.equal(clamped.status, 206);
	assert.equal(clamped.headers["content-range"], "bytes 250-255/256");
	assert.deepEqual(clamped.body, DATA.subarray(250));

	const whole = await request("/empty.txt", { headers: { range: "bytes=0-" } });
	assert.equal(whole.status, 416);
	assert.equal(whole.headers["content-range"], "bytes */0");
	assert.equal(whole.headers["content-length"], "0");
});

test("rejects unsatisfiable and malformed ranges with 416", async () => {
	for (const range of ["bytes=256-", "bytes=20-10", "bytes=-0", "bytes=abc", "bytes=0-1,2-3"]) {
		const response = await request("/data.bin", { headers: { range } });
		assert.equal(response.status, 416, range);
		assert.equal(response.headers["content-range"], "bytes */256", range);
		assert.equal(response.headers["content-length"], "0", range);
		assert.equal(response.body.length, 0, range);
	}
});

test("answers HEAD with headers only, including ranged HEAD", async () => {
	const head = await request("/data.bin", { method: "HEAD" });
	assert.equal(head.status, 200);
	assert.equal(head.headers["content-length"], "256");
	assert.equal(head.body.length, 0);

	const rangedHead = await request("/data.bin", {
		method: "HEAD",
		headers: { range: "bytes=0-9" },
	});
	assert.equal(rangedHead.status, 206);
	assert.equal(rangedHead.headers["content-range"], "bytes 0-9/256");
	assert.equal(rangedHead.headers["content-length"], "10");
	assert.equal(rangedHead.body.length, 0);

	const missingHead = await request("/missing", { method: "HEAD" });
	assert.equal(missingHead.status, 404);
	assert.equal(missingHead.body.length, 0);
});

test("rejects unsupported methods, traversal, symlink escapes and malformed paths", async () => {
	const post = await request("/", { method: "POST" });
	assert.equal(post.status, 405);
	assert.equal(post.headers.allow, "GET, HEAD");

	for (const path of [
		"/../outside.txt",
		"/%2e%2e/outside.txt",
		"/..%2foutside.txt",
		"/%2e%2e%2foutside.txt",
		"/linked.txt",
	]) {
		const response = await request(path);
		assert.notEqual(response.body.toString(), "outside-secret\n", path);
		assert.ok(
			response.status === 403 || response.status === 404,
			`${path} returned ${response.status}`,
		);
	}

	const malformed = await request("/%E0%A4%A");
	assert.equal(malformed.status, 400);
	const nul = await request("/%00");
	assert.equal(nul.status, 400);
	const missing = await request("/nope.txt");
	assert.equal(missing.status, 404);
	const directory = await request("/nested");
	assert.equal(directory.status, 404);
});

test("reports request diagnostics through onRequest", async () => {
	requests.length = 0;
	await request("/data.bin", { headers: { range: "bytes=0-3" } });
	await request("/app.mjs");
	await request("/nope.txt");
	assert.deepEqual(requests, [
		{ method: "GET", path: "/data.bin", range: "bytes=0-3", status: 206 },
		{ method: "GET", path: "/app.mjs", range: undefined, status: 200 },
		{ method: "GET", path: "/nope.txt", range: undefined, status: 404 },
	]);
});
