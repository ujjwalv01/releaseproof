import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { handleOutputPipeError } from "./output-pipe.js";

describe("handleOutputPipeError", () => {
  it("ignores EPIPE without changing the exit code", () => {
    const stream = new EventEmitter();
    stream.on("error", handleOutputPipeError);
    const previous = process.exitCode;
    expect(() =>
      stream.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" })),
    ).not.toThrow();
    expect(process.exitCode).toBe(previous);
  });

  it("throws other stream errors", () => {
    const stream = new EventEmitter();
    stream.on("error", handleOutputPipeError);
    const error = Object.assign(new Error("disk full"), { code: "ENOSPC" });
    expect(() => stream.emit("error", error)).toThrow(error);
  });
});
