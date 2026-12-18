/**
 * Wrap a user-supplied backend so the kernel can close its network without
 * permanently closing the user's backend. Each kernel start gets a fresh
 * facade; `close()` tears down the connections opened through that facade
 * (the engine calls it when a kernel exits) while the underlying backend
 * stays usable for `restore()` / `reset()`.
 */

import type { NetBackend, NetConnection, NetConnectionEvents } from "unkernel";

function refusal(message: string, code: string): Error {
	return Object.assign(new Error(message), { code });
}

export function managedBackend(inner: NetBackend): NetBackend {
	const connections = new Set<NetConnection>();
	const datagrams = new Set<{ close(): void }>();
	let closed = false;
	const refuse = (events: NetConnectionEvents): NetConnection => {
		queueMicrotask(() => events.onClose(refusal("network backend is closed", "ECONNREFUSED")));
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
	};
	const facade: NetBackend = {
		connect(addr, events) {
			if (closed) {
				return refuse(events);
			}
			const connection = inner.connect(addr, events);
			connections.add(connection);
			return {
				write(data) {
					connection.write(data);
				},
				end() {
					connection.end();
				},
				destroy() {
					connections.delete(connection);
					connection.destroy();
				},
				pause() {
					connection.pause();
				},
				resume() {
					connection.resume();
				},
				get buffered(): number {
					return connection.buffered;
				},
			};
		},
		lookup(name) {
			return inner.lookup(name);
		},
		close() {
			if (closed) {
				return;
			}
			closed = true;
			for (const connection of [...connections]) {
				connection.destroy();
			}
			connections.clear();
			for (const datagram of [...datagrams]) {
				datagram.close();
			}
			datagrams.clear();
		},
	};
	if (typeof inner.udp === "function") {
		const innerUdp = inner.udp.bind(inner);
		facade.udp = (addr, events) => {
			const socket = innerUdp(addr, events);
			datagrams.add(socket);
			return {
				send(data) {
					socket.send(data);
				},
				close() {
					datagrams.delete(socket);
					socket.close();
				},
			};
		};
	}
	if (typeof inner.ping === "function") {
		const innerPing = inner.ping.bind(inner);
		facade.ping = (host, timeoutMs) => innerPing(host, timeoutMs);
	}
	return facade;
}
