import test from "node:test";
import assert from "node:assert/strict";
import { publicError } from "../src/http-errors.js";

test("intended application messages reach the client", () => {
  assert.deepEqual(publicError(new Error("Driver not found")), {
    status: 400,
    message: "Driver not found",
  });
  const priced = Object.assign(new Error("Prices changed"), {
    code: "ERRAND_PRICE_CHANGED",
  });
  assert.equal(publicError(priced).message, "Prices changed");
  const limited = Object.assign(new Error("Too many"), { status: 429 });
  assert.equal(publicError(limited).status, 429);
});

test("internal errors are replaced by a generic message", () => {
  const original = console.error;
  console.error = () => {};
  try {
    const sqlite = Object.assign(new Error("no such column: secret_table.x"), {
      code: "ERR_SQLITE_ERROR",
      errcode: 1,
    });
    for (const error of [
      sqlite,
      new TypeError("Cannot read properties of undefined (reading 'ownerId')"),
      Object.assign(new Error("ENOENT: C:\data\rides.sqlite"), { code: "ENOENT" }),
      "not an error",
    ]) {
      const visible = publicError(error);
      assert.equal(visible.status, 500);
      assert.doesNotMatch(visible.message, /sqlite|column|undefined|ENOENT/i);
    }
    assert.equal(publicError(new SyntaxError("Unexpected token")).status, 400);
  } finally {
    console.error = original;
  }
});
