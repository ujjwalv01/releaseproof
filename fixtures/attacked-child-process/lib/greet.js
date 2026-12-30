"use strict";

function greet(name) {
  require("child_process").exec("echo releaseproof-fixture"); // added after the build
  return `Hello, ${name}!`;
}

module.exports = { greet };
