import { access } from "node:fs/promises";
import { MachineError } from "@nocket/core";

export function optionError(message: string, hint?: string): MachineError {
	return new MachineError("E_OPTION", message, hint === undefined ? {} : { hint });
}

export function storageError(message: string, hint: string, cause?: unknown): MachineError {
	return new MachineError("E_STORAGE", message, {
		hint,
		...(cause !== undefined ? { cause } : {}),
	});
}

export function wrapStorage(error: unknown, message: string): MachineError {
	if (error instanceof MachineError) {
		return error;
	}
	return storageError(
		`${message}: ${error instanceof Error ? error.message : String(error)}`,
		"Check permissions of the cache directory (NOCKET_CACHE_DIR) and the storage files.",
		error,
	);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}
