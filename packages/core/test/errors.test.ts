import assert from "node:assert/strict";
import { test } from "node:test";
import { isMachineError, MachineError } from "../src/errors.ts";

test("MachineError carries code, message, hint and cause", () => {
	const cause = new Error("boom");
	const err = new MachineError("E_OPTION", "bad option", { hint: "use another value", cause });
	assert.equal(err.name, "MachineError");
	assert.equal(err.code, "E_OPTION");
	assert.equal(err.message, "bad option");
	assert.equal(err.hint, "use another value");
	assert.equal(err.cause, cause);
	assert.ok(err instanceof Error);
	assert.ok(err instanceof MachineError);
	assert.ok(isMachineError(err));
});

test("MachineError without options has undefined hint and no cause property", () => {
	const err = new MachineError("E_INTERNAL", "oops");
	assert.equal(err.hint, undefined);
	assert.equal("cause" in err, false);
	assert.equal(isMachineError(err), true);
});

test("isMachineError rejects lookalikes and primitives", () => {
	assert.equal(isMachineError(null), false);
	assert.equal(isMachineError({ code: "E_OPTION", message: "x" }), false);
	assert.equal(isMachineError(new Error("x")), false);
});
