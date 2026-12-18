/**
 * Network policy for the guest's user-mode network stack.
 *
 * A rule `{ allow, deny }` compiles to an unkernel `NetPolicy` that is applied
 * through `policyBackend()`. Matching uses the sniffed TLS SNI / HTTP Host
 * (`name`), the last DNS name resolved for the destination (`dnsName`), then
 * the destination IP (`host`). Deny wins over allow; when `allow` is present
 * anything that does not match it is refused (fail closed).
 */

import type { NetPolicy, NetPolicyInfo, NetPolicyVerdict } from "unkernel";
import { MachineError } from "./errors.ts";

export interface NetworkPolicyRule {
	/** Allowed hostnames or IPs; `*.example.com` matches any subdomain. */
	allow?: readonly string[];
	/** Refused hostnames or IPs (wins over `allow`). */
	deny?: readonly string[];
}

export type NetworkPolicy = NetworkPolicyRule | NetPolicy;

interface Pattern {
	/** Normalized pattern, without a trailing dot. */
	raw: string;
	/** For `*.suffix` patterns: the suffix including the leading dot. */
	suffix?: string;
}

const HOSTNAME = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*$/i;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function compilePatterns(list: readonly string[], field: "allow" | "deny"): Pattern[] {
	if (!Array.isArray(list)) {
		throw new MachineError("E_OPTION", `policy.${field} must be an array of host patterns`, {
			hint: `Pass policy: { ${field}: ["example.com"] }.`,
		});
	}
	return list.map((entry) => {
		if (typeof entry !== "string") {
			throw invalidPattern(field, entry);
		}
		const raw = entry.trim().toLowerCase().replace(/\.$/, "");
		if (raw.startsWith("*.")) {
			const rest = raw.slice(2);
			if (rest.length === 0 || rest.includes("*") || !(HOSTNAME.test(rest) || IPV4.test(rest))) {
				throw invalidPattern(field, entry);
			}
			return { raw, suffix: `.${rest}` };
		}
		if (raw.length === 0 || raw.includes("*") || !(HOSTNAME.test(raw) || IPV4.test(raw))) {
			throw invalidPattern(field, entry);
		}
		return { raw };
	});
}

function invalidPattern(field: "allow" | "deny", entry: unknown): MachineError {
	return new MachineError("E_OPTION", `invalid policy.${field} pattern: ${JSON.stringify(entry)}`, {
		hint: 'Use hostnames like "example.com", wildcard subdomains like "*.example.com", or IP addresses.',
	});
}

function matches(candidate: string, pattern: Pattern): boolean {
	if (pattern.suffix !== undefined) {
		return candidate.length > pattern.suffix.length && candidate.endsWith(pattern.suffix);
	}
	return candidate === pattern.raw;
}

function normalizeCandidate(value: string | undefined): string | undefined {
	if (typeof value !== "string" || value.length === 0) {
		return undefined;
	}
	const normalized = value.toLowerCase().replace(/\.$/, "");
	return normalized.length > 0 ? normalized : undefined;
}

/**
 * Compile `{ allow, deny }` to an unkernel `NetPolicy`.
 *
 * Security: when an allow rule is satisfied by the sniffed name (TLS SNI or
 * HTTP Host), the verdict redirects the connection to that name, so the inner
 * backend connects to the authorized host instead of a guest-chosen IP. A
 * guest cannot reach an arbitrary IP by forging an allowed SNI/Host. Matches
 * on the last resolved DNS name or on an explicit IP are already bound to the
 * destination the backend resolved or was given. Deny-only rules are a filter
 * on visible names/DNS, not a complete egress boundary (use `allow` for that).
 *
 * Invalid input (including unknown fields) throws `E_OPTION`.
 */
export function compilePolicy(rule: NetworkPolicyRule): NetPolicy {
	if (rule === null || typeof rule !== "object" || Array.isArray(rule)) {
		throw new MachineError("E_OPTION", "network policy must be an object or a function", {
			hint: 'Pass policy: { allow: ["example.com"] } or a (info) => boolean function.',
		});
	}
	const unknownFields = Object.keys(rule).filter((key) => key !== "allow" && key !== "deny");
	if (unknownFields.length > 0) {
		throw new MachineError("E_OPTION", `unknown policy field(s): ${unknownFields.join(", ")}`, {
			hint: 'A policy rule only accepts "allow" and "deny" arrays.',
		});
	}
	const allow = rule.allow === undefined ? undefined : compilePatterns(rule.allow, "allow");
	const deny = rule.deny === undefined ? undefined : compilePatterns(rule.deny, "deny");
	return (info: NetPolicyInfo): NetPolicyVerdict => {
		const name = normalizeCandidate(info.name);
		const dnsName = normalizeCandidate(info.dnsName);
		const host = normalizeCandidate(info.host);
		const denied =
			deny !== undefined &&
			((name !== undefined && deny.some((p) => matches(name, p))) ||
				(dnsName !== undefined && deny.some((p) => matches(dnsName, p))) ||
				(host !== undefined && deny.some((p) => matches(host, p))));
		if (denied) {
			return false;
		}
		if (allow === undefined) {
			return true;
		}
		if (name !== undefined && allow.some((p) => matches(name, p))) {
			// Bind the connection to the authorized name, not the guest's IP.
			return { host: name };
		}
		if (dnsName !== undefined && allow.some((p) => matches(dnsName, p))) {
			return true;
		}
		if (host !== undefined && allow.some((p) => matches(host, p))) {
			return true;
		}
		return false;
	};
}

/** Accept either a rule object (compiled) or an unkernel `NetPolicy` function. */
export function policyFor(policy: NetworkPolicy): NetPolicy {
	if (typeof policy === "function") {
		return policy;
	}
	if (policy === null || typeof policy !== "object") {
		throw new MachineError("E_OPTION", "network policy must be an object or a function", {
			hint: 'Pass policy: { allow: ["example.com"] } or a (info) => boolean function.',
		});
	}
	return compilePolicy(policy);
}
