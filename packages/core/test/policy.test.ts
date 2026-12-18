import assert from "node:assert/strict";
import { test } from "node:test";
import { type NetBackend, type NetConnection, policyBackend } from "unkernel";
import { blockedBackend, managedBackend } from "../src/backend.ts";
import { MachineError } from "../src/errors.ts";
import { compilePolicy, policyFor } from "../src/policy.ts";

type PolicyInfo = Parameters<ReturnType<typeof compilePolicy>>[0];
type ConnectionEvents = Parameters<NetBackend["connect"]>[1];
type DatagramEvents = Parameters<NonNullable<NetBackend["udp"]>>[1];
const tcp = (fields: Partial<PolicyInfo>) => ({
	transport: "tcp" as const,
	host: "203.0.113.10",
	port: 443,
	...fields,
});

test("allow list matches exact hostnames and wildcard subdomains, binding sniffed names", () => {
	const policy = compilePolicy({ allow: ["dl-cdn.alpinelinux.org", "*.example.com"] });
	assert.deepEqual(policy(tcp({ name: "dl-cdn.alpinelinux.org" })), {
		host: "dl-cdn.alpinelinux.org",
	});
	assert.equal(policy(tcp({ dnsName: "dl-cdn.alpinelinux.org" })), true);
	assert.deepEqual(policy(tcp({ name: "a.example.com" })), { host: "a.example.com" });
	assert.deepEqual(policy(tcp({ name: "a.b.example.com" })), { host: "a.b.example.com" });
	assert.equal(policy(tcp({ name: "example.com" })), false);
	assert.equal(policy(tcp({ name: "evil-example.com" })), false);
	assert.equal(policy(tcp({ name: "notexample.com" })), false);
	assert.equal(policy(tcp({ name: "example.org" })), false);
});

test("allow list falls back to DNS name and host IP, and refuses unnamed non-listed hosts", () => {
	const policy = compilePolicy({ allow: ["registry.npmjs.org", "198.51.100.7"] });
	assert.deepEqual(policy(tcp({ name: "registry.npmjs.org" })), { host: "registry.npmjs.org" });
	assert.equal(policy(tcp({ dnsName: "registry.npmjs.org" })), true);
	assert.equal(policy(tcp({ host: "198.51.100.7" })), true);
	assert.equal(policy(tcp({})), false);
	assert.equal(policy({ transport: "udp", host: "8.8.8.8", port: 53 }), false);
});

test("deny wins over allow and deny-only lists allow everything else", () => {
	const policy = compilePolicy({ allow: ["*.example.com"], deny: ["secret.example.com"] });
	assert.deepEqual(policy(tcp({ name: "www.example.com" })), { host: "www.example.com" });
	assert.equal(policy(tcp({ name: "secret.example.com" })), false);
	const denyOnly = compilePolicy({ deny: ["telemetry.example.com"] });
	assert.equal(denyOnly(tcp({ name: "telemetry.example.com" })), false);
	assert.equal(denyOnly(tcp({ name: "anything.else" })), true);
	assert.equal(denyOnly(tcp({ host: "192.0.2.1" })), true);
});

test("matching is case-insensitive and ignores a trailing dot", () => {
	const policy = compilePolicy({ allow: ["CDN.Example.COM."] });
	assert.deepEqual(policy(tcp({ name: "cdn.example.com." })), { host: "cdn.example.com" });
	assert.deepEqual(policy(tcp({ name: "CDN.EXAMPLE.COM" })), { host: "cdn.example.com" });
});

test("empty allow list refuses everything; empty rule allows everything", () => {
	const allowNone = compilePolicy({ allow: [] });
	assert.equal(allowNone(tcp({ name: "example.com" })), false);
	const empty = compilePolicy({});
	assert.equal(empty(tcp({ name: "example.com" })), true);
});

test("invalid patterns and rule shapes throw E_OPTION", () => {
	for (const pattern of ["", "*", "*example.com", "a*b.example.com", "*.", "exa mple.com"]) {
		assert.throws(
			() => compilePolicy({ allow: [pattern] }),
			(err: unknown) => err instanceof MachineError && err.code === "E_OPTION",
			`pattern ${JSON.stringify(pattern)} should be rejected`,
		);
	}
	assert.throws(
		() => compilePolicy({ allow: "example.com" as unknown as string[] }),
		(err: unknown) => err instanceof MachineError && err.code === "E_OPTION",
	);
	assert.throws(
		() => policyFor(null as never),
		(err: unknown) => err instanceof MachineError && err.code === "E_OPTION",
	);
	for (const typo of [{ allows: ["example.com"] }, { allow: ["example.com"], extra: true }]) {
		assert.throws(
			() => compilePolicy(typo as never),
			(err: unknown) =>
				err instanceof MachineError &&
				err.code === "E_OPTION" &&
				/unknown policy field/.test(err.message),
			`typo ${JSON.stringify(typo)} must not fail open`,
		);
	}
});

test("policyFor passes function policies through and compiles object rules", () => {
	const fn = () => true;
	assert.equal(policyFor(fn), fn);
	const compiled = policyFor({ allow: ["example.com"] });
	assert.deepEqual(compiled(tcp({ name: "example.com" })), { host: "example.com" });
	assert.equal(compiled(tcp({ name: "other.com" })), false);
});

test("blockedBackend refuses connects and UDP flows and fails DNS", async () => {
	const backend = blockedBackend();
	const lookupErr = await backend.lookup("example.com").then(
		() => null,
		(err: unknown) => err as { code?: string },
	);
	assert.equal(lookupErr?.code, "ENOTFOUND");

	let connected = false;
	let closed: Error | null | undefined;
	const events: ConnectionEvents = {
		onConnect: () => {
			connected = true;
		},
		onData: () => {},
		onEnd: () => {},
		onDrain: () => {},
		onClose: (err) => {
			closed = err;
		},
	};
	const conn = backend.connect({ host: "203.0.113.10", port: 80 }, events);
	assert.equal(conn.buffered, 0);
	conn.write(new Uint8Array(1));
	conn.end();
	conn.pause();
	conn.resume();
	await Promise.resolve();
	assert.equal(connected, false);
	assert.equal((closed as { code?: string } | null)?.code, "ECONNREFUSED");
	conn.destroy();

	assert.equal(typeof backend.udp, "function");
	let udpError: { code?: string } | null | undefined;
	const udpEvents: DatagramEvents = {
		onMessage: () => {},
		onClose: (err) => {
			udpError = err as { code?: string } | null;
		},
	};
	const sock = backend.udp?.({ host: "203.0.113.10", port: 53 }, udpEvents);
	sock?.send(new Uint8Array(1));
	await Promise.resolve();
	assert.equal(udpError?.code, "ECONNREFUSED");
	sock?.close();
});

test("allow list binds sniffed names to the authorized host (no SNI/IP spoofing)", async () => {
	const encoder = new TextEncoder();
	const connects: { host: string; port: number | undefined }[] = [];
	const dummy: NetConnection = {
		write() {},
		end() {},
		destroy() {},
		pause() {},
		resume() {},
		get buffered() {
			return 0;
		},
	};
	const inner: NetBackend = {
		connect(addr) {
			connects.push({ host: addr.host, port: addr.port });
			return dummy;
		},
		lookup: () => Promise.resolve(["203.0.113.5"]),
	};
	const wrapped = policyBackend(inner, compilePolicy({ allow: ["allowed.example", "*.example"] }));
	const state: { closed: unknown } = { closed: null };
	const events: ConnectionEvents = {
		onConnect() {},
		onData() {},
		onEnd() {},
		onDrain() {},
		onClose(error: Error | null) {
			state.closed = error;
		},
	};

	// Guest connects to an arbitrary IP but forges the allowed Host header.
	const first = wrapped.connect({ host: "203.0.113.99", port: 80 }, events);
	first.write(encoder.encode("GET / HTTP/1.1\r\nHost: allowed.example\r\n\r\n"));
	await new Promise((resolve) => setTimeout(resolve, 40));
	assert.deepEqual(
		connects,
		[{ host: "allowed.example", port: 80 }],
		"backend must connect to the authorized name, not the spoofed IP",
	);
	assert.equal(state.closed, null);
	first.destroy();

	// A subdomain matched by the wildcard is bound to that exact subdomain.
	const second = wrapped.connect({ host: "203.0.113.77", port: 80 }, events);
	second.write(encoder.encode("GET / HTTP/1.1\r\nHost: sub.example\r\n\r\n"));
	await new Promise((resolve) => setTimeout(resolve, 40));
	assert.deepEqual(connects[1], { host: "sub.example", port: 80 });
	second.destroy();

	// A forged name outside the allow list is refused and nothing is dialed.
	const third = wrapped.connect({ host: "203.0.113.99", port: 80 }, events);
	third.write(encoder.encode("GET / HTTP/1.1\r\nHost: evil.example.org\r\n\r\n"));
	await new Promise((resolve) => setTimeout(resolve, 40));
	assert.equal(connects.length, 2);
	assert.ok((state.closed as { code?: string } | null)?.code === "ECONNREFUSED");
	wrapped.close?.();
});

test("managedBackend keeps the user's backend open across kernel lifecycles", async () => {
	let innerClosed = 0;
	let destroyed = 0;
	const lookups: string[] = [];
	let connects = 0;
	const inner: NetBackend = {
		connect() {
			connects++;
			return {
				write() {},
				end() {},
				destroy() {
					destroyed++;
				},
				pause() {},
				resume() {},
				get buffered() {
					return 0;
				},
			};
		},
		lookup(name) {
			lookups.push(name);
			return Promise.resolve(["203.0.113.5"]);
		},
		close() {
			innerClosed++;
		},
	};
	const events: ConnectionEvents = {
		onConnect() {},
		onData() {},
		onEnd() {},
		onDrain() {},
		onClose() {},
	};
	const first = managedBackend(inner);
	first.connect({ host: "203.0.113.10", port: 80 }, events);
	assert.equal(connects, 1);
	first.close?.();
	assert.equal(destroyed, 1, "closing the facade tears down connections opened through it");
	assert.equal(innerClosed, 0, "the user's backend must not be closed");

	// After the first facade is closed it refuses new connections...
	const refusal: { error: Error | null } = { error: null };
	first.connect(
		{ host: "203.0.113.10", port: 80 },
		{
			...events,
			onClose(error: Error | null) {
				refusal.error = error;
			},
		},
	);
	await Promise.resolve();
	assert.equal((refusal.error as { code?: string } | null)?.code, "ECONNREFUSED");
	assert.equal(connects, 1);

	// ...but a fresh facade (a new kernel) works against the same backend.
	const second = managedBackend(inner);
	second.connect({ host: "203.0.113.11", port: 443 }, events);
	assert.equal(connects, 2);
	assert.deepEqual(await second.lookup("example.com"), ["203.0.113.5"]);
	assert.deepEqual(lookups, ["example.com"]);
	second.close?.();
	assert.equal(destroyed, 2);
	assert.equal(innerClosed, 0);
});
