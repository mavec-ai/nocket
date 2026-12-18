/**
 * Error model for nocket.
 *
 * Every failure surfaced by the public API is a `MachineError` with a stable
 * `code`, a human-readable `message`, an optional actionable `hint`, and the
 * original `cause`. Non-zero guest exit codes are results, not errors.
 */

export type MachineErrorCode =
	| "E_UNSUPPORTED"
	| "E_OPTION"
	| "E_TEMPLATE"
	| "E_BOOT"
	| "E_TIMEOUT"
	| "E_ABORTED"
	| "E_NOT_FOUND"
	| "E_IO"
	| "E_NETWORK"
	| "E_SNAPSHOT"
	| "E_STORAGE"
	| "E_PATH"
	| "E_INTERNAL";

export interface MachineErrorOptions {
	/** Actionable suggestion for fixing the problem. */
	hint?: string;
	/** Original error, kept for debugging. */
	cause?: unknown;
}

export class MachineError extends Error {
	readonly code: MachineErrorCode;
	readonly hint: string | undefined;

	constructor(code: MachineErrorCode, message: string, options: MachineErrorOptions = {}) {
		super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "MachineError";
		this.code = code;
		if (options.hint !== undefined) {
			this.hint = options.hint;
		}
	}
}

export function isMachineError(error: unknown): error is MachineError {
	return error instanceof MachineError;
}
