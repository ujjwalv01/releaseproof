import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { AbortedError } from "../errors.js";
import { catchInterrupts, type InterruptTarget, orAborted } from "./interrupt.js";

function fakeProcess() {
  const exit = vi.fn();
  const target = Object.assign(new EventEmitter(), { exit });
  return { target: target as typeof target & InterruptTarget, exit };
}

describe("catchInterrupts", () => {
  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)("aborts on the first %s and leaves the exit to the caller", (name, code) => {
    const { target, exit } = fakeProcess();
    const seen: string[] = [];
    const interrupts = catchInterrupts((signal) => seen.push(signal), target);
    expect(interrupts.signal.aborted).toBe(false);
    expect(interrupts.exitCode()).toBeUndefined();

    target.emit(name);
    expect(interrupts.signal.aborted).toBe(true);
    expect(interrupts.signal.reason).toBeInstanceOf(AbortedError);
    expect(interrupts.exitCode()).toBe(code);
    expect(seen).toEqual([name]);
    expect(exit).not.toHaveBeenCalled();
  });

  it.each([
    ["SIGINT", "SIGINT", 130],
    ["SIGTERM", "SIGTERM", 143],
    ["SIGTERM", "SIGINT", 130],
  ] as const)("exits at once on %s and then %s", (one, two, code) => {
    const { target, exit } = fakeProcess();
    let time = 0;
    catchInterrupts(
      () => {},
      target,
      () => time,
    );
    target.emit(one);
    time = 1_500;
    target.emit(two);
    expect(exit).toHaveBeenCalledExactlyOnceWith(code);
  });

  it("goes on cleaning up when GitHub's runner sends SIGTERM after its SIGINT", () => {
    const { target, exit } = fakeProcess();
    let time = 0;
    const interrupts = catchInterrupts(
      () => {},
      target,
      () => time,
    );
    target.emit("SIGINT");
    time = 7_500;
    target.emit("SIGTERM");
    expect(exit).not.toHaveBeenCalled();
    expect(interrupts.exitCode()).toBe(130);
  });

  it("takes a signal that npx passes on as the same key press", () => {
    const { target, exit } = fakeProcess();
    let time = 0;
    const seen: string[] = [];
    catchInterrupts(
      (signal) => seen.push(signal),
      target,
      () => time,
    );
    target.emit("SIGINT");
    time = 20;
    target.emit("SIGINT");
    expect(exit).not.toHaveBeenCalled();
    expect(seen).toEqual(["SIGINT"]);
  });

  it("stops listening when it is released", () => {
    const { target } = fakeProcess();
    const interrupts = catchInterrupts(() => {}, target);
    expect(target.listenerCount("SIGINT")).toBe(1);
    interrupts.release();
    expect(target.listenerCount("SIGINT")).toBe(0);
    expect(target.listenerCount("SIGTERM")).toBe(0);
    expect(interrupts.signal.aborted).toBe(false);
  });
});

describe("orAborted", () => {
  it("gives the result, or the error, of the work", async () => {
    const { signal } = new AbortController();
    await expect(orAborted(Promise.resolve(5), signal)).resolves.toBe(5);
    await expect(orAborted(Promise.resolve(5), undefined)).resolves.toBe(5);
    await expect(orAborted(Promise.reject(new Error("no")), signal)).rejects.toThrow("no");
  });

  it("does not wait for the work once the signal aborts", async () => {
    const controller = new AbortController();
    const waiting = orAborted(new Promise(() => {}), controller.signal);
    controller.abort();
    await expect(waiting).rejects.toThrow(AbortedError);
    await expect(orAborted(new Promise(() => {}), controller.signal)).rejects.toThrow(AbortedError);
  });
});
