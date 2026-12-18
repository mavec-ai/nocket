/**
 * A `NetBackend` that refuses everything.
 *
 * Ephemeral template snapshots are taken with a network device present; a
 * restore must provide that device again. When the caller asks for
 * `net: "off"` on such a machine, this backend keeps the device present while
 * refusing every connection, datagram and DNS lookup.
 */

import type { NetBackend, NetConnection } from "unkernel";

function refusal(message: string, code: string): Error {
	return Object.assign(new Error(message), { code });
}

export function blockedBackend(): NetBackend {
	const closed = (events: { onClose(error: Error | null): void }): void => {
		queueMicrotask(() => events.onClose(refusal("network is off", "ECONNREFUSED")));
	};
	return {
		connect(_addr, events): NetConnection {
			closed(events);
			return {
				write() {},
				end() {},
				destroy() {},
				pause() {},
				resume() {},
				get buffered(): number {
					return 0;
				},
			};
		},
		udp(_addr, events) {
			closed(events);
			return {
				send() {},
				close() {},
			};
		},
		lookup() {
			return Promise.reject(refusal("network is off", "ENOTFOUND"));
		},
	};
}
