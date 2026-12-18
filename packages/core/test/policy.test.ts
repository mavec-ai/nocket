import assert from "node:assert/strict";
import { test } from "node:test";
import type { NetBackend } from "unkernel";
import { blockedBackend } from "../src/backend.ts";
import { MachineError } from "../src/errors.ts";
import { compilePolicy, type NetworkPolicyRule, policyFor } from "../src/policy.ts";

type PolicyInfo = Parameters<ReturnType<typeof compilePolicy>>[0];
type ConnectionEvents = Parameters<NetBackend["connect"]>[1];
type DatagramEvents = Parameters<NonNullable<NetBackend["udp"]>>[1];
const tcp = (fields: Partial<PolicyInfo>) => ({
	transport: "tcp" as const,
	host: "203.0.113.10",
	port: 443,
	...fields,
});

test("allow list matches exact hostnames and wildcard subdomains", () => {
	const policy = compilePolicy({ allow: ["dl-cdn.alpinelinux.org", "*.example.com"] });
	assert.equal(policy(tcp({ name: "dl-cdn.alpinelinux.org" })), true);
	assert.equal(policy(tcp({ dnsName: "dl-cdn.alpinelinux.org" })), true);
	assert.equal(policy(tcp({ name: "a.example.com" })), true);
	assert.equal(policy(tcp({ name: "a.b.example.com" })), true);
	assert.equal(policy(tcp({ name: "example.com" })), false);
	assert.equal(policy(tcp({ name: "evil-example.com" })), false);
	assert.equal(policy(tcp({ name: "notexample.com" })), false);
	assert.equal(policy(tcp({ name: "example.org" })), false);
});

test("allow list falls back to DNS name and host IP, and refuses unnamed non-listed hosts", () => {
	const policy = compilePolicy({ allow: ["registry.npmjs.org", "198.51.100.7"] });
	assert.equal(policy(tcp({ name: "registry.npmjs.org" })), true);
	assert.equal(policy(tcp({ dnsName: "registry.npmjs.org" })), true);
	assert.equal(policy(tcp({ host: "198.51.100.7" })), true);
	assert.equal(policy(tcp({})), false);
	assert.equal(policy({ transport: "udp", host: "8.8.8.8", port: 53 }), false);
});

test("deny wins over allow and deny-only lists allow everything else", () => {
	const policy = compilePolicy({ allow: ["*.example.com"], deny: ["secret.example.com"] });
	assert.equal(policy(tcp({ name: "www.example.com" })), true);
	assert.equal(policy(tcp({ name: "secret.example.com" })), false);
	const denyOnly = compilePolicy({ deny: ["telemetry.example.com"] });
	assert.equal(denyOnly(tcp({ name: "telemetry.example.com" })), false);
	assert.equal(denyOnly(tcp({ name: "anything.else" })), true);
	assert.equal(denyOnly(tcp({ host: "192.0.2.1" })), true);
});

test("matching is case-insensitive and ignores a trailing dot", () => {
	const policy = compilePolicy({ allow: ["CDN.Example.COM."] });
	assert.equal(policy(tcp({ name: "cdn.example.com." })), true);
	assert.equal(policy(tcp({ name: "CDN.EXAMPLE.COM" })), true);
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
});

test("policyFor passes function policies through and compiles object rules", () => {
	const fn = () => true;
	assert.equal(policyFor(fn), fn);
	const compiled = policyFor({ allow: ["example.com"] });
	assert.equal(compiled(tcp({ name: "example.com" })), true);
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
