// Run from the repository root after building the packages:
//   bun run build && node examples/node.mjs
import { Machine } from "../packages/node/dist/index.mjs";

// Zero-config default: the @nocket/base template (busybox shell), ephemeral.
const vm = await Machine.boot();
try {
	console.log(
		`nocket ${vm.info.version} · template ${vm.info.template} · engine ${vm.info.engine}`,
	);
	const uname = await vm.exec("uname -a");
	process.stdout.write(uname.stdout);

	await vm.fs.write("/work/hello.txt", "hello from the host\n");
	// Guest file caches are refreshed explicitly, so the host write is visible
	// to the next command without waiting for the 9p attribute-cache timeout.
	await vm.syncMounts();
	const cat = await vm.exec("cat /work/hello.txt");
	console.log(cat.stdout.trim());

	const snap = await vm.snapshot();
	console.log(`snapshot: ${(snap.bytes.byteLength / 1048576).toFixed(1)} MiB (state: ${vm.state})`);

	await vm.restore(snap);
	const back = await vm.exec("echo back in the machine");
	console.log(`${back.stdout.trim()} (state: ${vm.state})`);
} finally {
	await vm.stop();
}
