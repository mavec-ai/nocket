/**
 * Capability probe for blob module workers.
 *
 * The engine starts its kernel worker from an inline blob URL. Probing once
 * before boot distinguishes contexts where Workers (or blob workers under the
 * page's CSP) are missing so the runtime can fall back to inline mode or give
 * an actionable error without paying for a failed kernel boot.
 */

export type WorkerProbeResult =
	{ readonly ok: true } | { readonly ok: false; readonly reason: string };

const PROBE_TIMEOUT_MS = 5000;
const PROBE_SOURCE = 'self.postMessage("ok");';

function errorSummary(error: unknown): string {
	if (error instanceof Error) {
		return error.message.length > 0 ? error.message : error.name || String(error);
	}
	return String(error);
}

/** Try to start a tiny module worker from a blob URL and receive one message. */
export function probeBlobWorker(timeoutMs = PROBE_TIMEOUT_MS): Promise<WorkerProbeResult> {
	if (typeof Worker !== "function") {
		return Promise.resolve({
			ok: false,
			reason: "this browser has no Web Worker support",
		});
	}
	if (typeof Blob !== "function" || typeof URL?.createObjectURL !== "function") {
		return Promise.resolve({
			ok: false,
			reason:
				"this browser cannot create blob workers (Blob or URL.createObjectURL is unavailable)",
		});
	}
	return new Promise<WorkerProbeResult>((resolve) => {
		let worker: Worker | undefined;
		let url: string | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let settled = false;
		const finish = (result: WorkerProbeResult): void => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer !== undefined) {
				clearTimeout(timer);
			}
			if (worker !== undefined) {
				worker.onmessage = null;
				worker.onerror = null;
				worker.onmessageerror = null;
				try {
					worker.terminate();
				} catch {
					// Best-effort cleanup of the probe worker.
				}
			}
			if (url !== undefined) {
				try {
					URL.revokeObjectURL(url);
				} catch {
					// Best-effort cleanup of the blob URL.
				}
			}
			resolve(result);
		};
		timer = setTimeout(() => {
			finish({
				ok: false,
				reason: `blob worker did not start within ${timeoutMs} ms`,
			});
		}, timeoutMs);
		try {
			url = URL.createObjectURL(new Blob([PROBE_SOURCE], { type: "text/javascript" }));
			worker = new Worker(url, { type: "module", name: "nocket-probe" });
			worker.onmessage = (event) => {
				if (event.data === "ok") {
					finish({ ok: true });
				}
			};
			worker.onerror = (event) => {
				if (typeof event.preventDefault === "function") {
					event.preventDefault();
				}
				const detail =
					typeof event.message === "string" && event.message.length > 0
						? event.message
						: "the worker script did not load (check CSP worker-src)";
				finish({ ok: false, reason: detail });
			};
			worker.onmessageerror = () => {
				finish({ ok: false, reason: "cannot read the probe worker response" });
			};
		} catch (error) {
			finish({ ok: false, reason: errorSummary(error) });
		}
	});
}
