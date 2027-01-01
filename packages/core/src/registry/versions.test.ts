import { describe, expect, it } from "vitest";
import { previousVersion } from "./versions.js";

describe("previousVersion", () => {
  it("picks the highest lower version, whatever the order of the list", () => {
    const versions = ["1.10.0", "1.2.0", "2.0.0", "1.9.9", "1.10.1"];
    expect(previousVersion(versions, "1.10.1")).toBe("1.10.0");
    expect(previousVersion([...versions].reverse(), "1.10.1")).toBe("1.10.0");
    expect(previousVersion(versions, "2.0.0")).toBe("1.10.1");
  });

  it("compares a backport with its own line, not with the latest release", () => {
    expect(previousVersion(["1.4.0", "1.4.1", "2.0.0", "2.1.0"], "1.4.2")).toBe("1.4.1");
  });

  it("does not need the target to be in the list: a staged version is not", () => {
    expect(previousVersion(["1.0.0", "1.1.0"], "1.2.0")).toBe("1.1.0");
  });

  it("skips prereleases for a stable target and uses them for a prerelease", () => {
    const versions = ["1.0.0", "2.0.0-beta.1", "2.0.0-beta.2", "2.0.0-beta.10"];
    expect(previousVersion(versions, "2.0.0")).toBe("1.0.0");
    expect(previousVersion(versions, "2.0.0-beta.10")).toBe("2.0.0-beta.2");
    expect(previousVersion(versions, "2.0.0-beta.1")).toBe("1.0.0");
  });

  it("orders prereleases as semver.org does", () => {
    const ordered = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
    ];
    for (let index = 1; index < ordered.length; index += 1) {
      expect(previousVersion(ordered, ordered[index] as string)).toBe(ordered[index - 1]);
    }
    expect(previousVersion(ordered, "1.0.0-rc.2")).toBe("1.0.0-rc.1");
  });

  it("skips the placeholder npm creates when a first version is staged", () => {
    expect(previousVersion(["0.0.0-stage"], "0.1.0")).toBeUndefined();
    expect(previousVersion(["0.0.0-stage"], "0.1.0-beta.1")).toBeUndefined();
  });

  it("has no answer for a first release, or for a target that is no exact version", () => {
    expect(previousVersion([], "1.0.0")).toBeUndefined();
    expect(previousVersion(["1.0.0", "1.1.0"], "1.0.0")).toBeUndefined();
    expect(previousVersion(["1.0.0"], "latest")).toBeUndefined();
  });

  it("never returns something from the list that is not an exact version", () => {
    const hostile = [
      "1.0.0/../../evil",
      "1.0.0?x=1",
      "1.0.0 ",
      "1.0.0\n",
      "1.0.0+build",
      "v1.0.0",
      "1.0",
      "1.0.0-",
      "1.0.0-a..b",
      "__proto__",
      `1.0.0-${"a".repeat(300)}`,
    ];
    expect(previousVersion(hostile, "9.0.0-z")).toBeUndefined();
  });

  it("compares numbers that do not fit in a double", () => {
    const versions = ["1.0.90071992547409931", "1.0.90071992547409930"];
    expect(previousVersion(versions, "1.0.90071992547409932")).toBe("1.0.90071992547409931");
  });
});
