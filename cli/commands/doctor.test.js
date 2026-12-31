"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { checkNodeVersion } = require("./doctor");

test("doctor requires Node 26 or newer", () => {
  assert.equal(checkNodeVersion("v24.21.0").status, "fail");
  assert.equal(checkNodeVersion("v26.0.0").status, "pass");
});
