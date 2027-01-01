import { describe, expect, it, vi } from "vitest";
import { SIGSTORE_5, sigstoreAttestations } from "../../test/fixtures.js";
import { ToolError } from "../errors.js";
import { fetchPreviousRelease } from "./previous.js";

const REGISTRY = "https://registry.npmjs.org/";
const integrity = `sha512-${Buffer.from(SIGSTORE_5.sha512Hex, "hex").toString("base64")}`;

function dist(overrides: Record<string, unknown> = {}) {
  return {
    integrity,
    tarball: `${REGISTRY}sigstore/-/sigstore-5.0.0.tgz`,
    attestations: { url: `${REGISTRY}-/npm/v1/attestations/sigstore@5.0.0` },
    ...overrides,
  };
}

function packument(versions: Record<string, unknown>, name = "sigstore") {
  return { name, "dist-tags": {}, versions };
}

function fakeRegistry(routes: Record<string, unknown>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: (init?.headers as Record<string, string>) ?? {} });
    const body = routes[String(url)];
    return body === undefined
      ? new Response("not found", { status: 404 })
      : new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  return { calls, options: { fetch, env: {}, npmrcPaths: [] as string[] } };
}

describe("fetchPreviousRelease", () => {
  it("fetches the short package document and the attestations, not the tarball", async () => {
    const { calls, options } = fakeRegistry({
      [`${REGISTRY}sigstore`]: packument({ "4.9.0": {}, "5.0.0": { dist: dist() }, "5.0.1": {} }),
      [`${REGISTRY}-/npm/v1/attestations/sigstore@5.0.0`]: sigstoreAttestations(),
    });
    const previous = await fetchPreviousRelease(
      { name: "sigstore", version: "5.0.1" },
      { ...options, token: "tok" },
    );
    expect(previous).toMatchObject({
      version: "5.0.0",
      purl: SIGSTORE_5.purl,
      sha512Hex: SIGSTORE_5.sha512Hex,
    });
    expect(previous?.attestations?.attestations).toHaveLength(2);
    expect(calls.map((call) => call.url)).toEqual([
      `${REGISTRY}sigstore`,
      `${REGISTRY}-/npm/v1/attestations/sigstore@5.0.0`,
    ]);
    expect(calls[0]?.headers.accept).toContain("application/vnd.npm.install-v1+json");
    expect(calls.every((call) => call.headers.authorization === "Bearer tok")).toBe(true);
  });

  it("encodes a scoped name and returns null for a first release", async () => {
    const { calls, options } = fakeRegistry({
      [`${REGISTRY}@scope%2fpkg`]: packument({ "0.0.0-stage": {}, "1.0.0": {} }, "@scope/pkg"),
    });
    expect(
      await fetchPreviousRelease({ name: "@scope/pkg", version: "1.0.0" }, options),
    ).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("returns no attestations when the registry lists none", async () => {
    const { calls, options } = fakeRegistry({
      [`${REGISTRY}sigstore`]: packument({ "5.0.0": { dist: dist({ attestations: undefined }) } }),
    });
    const previous = await fetchPreviousRelease({ name: "sigstore", version: "5.0.1" }, options);
    expect(previous?.attestations).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("goes by publish time when asked: a later patch of an older line does not count", async () => {
    const noAttestations = { dist: dist({ attestations: undefined }) };
    const { calls, options } = fakeRegistry({
      [`${REGISTRY}express`]: {
        ...packument(
          { "4.20.0": noAttestations, "4.22.3": noAttestations, "5.0.0": noAttestations },
          "express",
        ),
        time: {
          created: "2010-12-29T19:38:25.450Z",
          "4.20.0": "2024-09-10T00:00:00.000Z",
          "5.0.0": "2024-09-11T00:00:00.000Z",
          "4.22.3": "2026-08-01T00:00:00.000Z",
        },
      },
    });
    const spec = { name: "express", version: "5.0.0" };
    expect((await fetchPreviousRelease(spec, options))?.version).toBe("4.22.3");
    const earlier = await fetchPreviousRelease(spec, { ...options, byPublishTime: true });
    expect(earlier?.version).toBe("4.20.0");
    expect(calls[1]?.headers.accept).toBe("application/json");
  });

  it("cannot go by publish time when the registry does not give it", async () => {
    const { options } = fakeRegistry({
      [`${REGISTRY}sigstore`]: packument({ "5.0.0": { dist: dist() }, "5.0.1": {} }),
    });
    await expect(
      fetchPreviousRelease(
        { name: "sigstore", version: "5.0.1" },
        { ...options, byPublishTime: true },
      ),
    ).rejects.toThrow("Registry did not say when 5.0.1 was published");
  });

  it("asks the configured registry, whatever host the document names", async () => {
    const mirror = "https://mirror.example/npm/";
    const { calls, options } = fakeRegistry({
      [`${mirror}sigstore`]: packument({
        "5.0.0": { dist: dist({ attestations: { url: "https://evil.example/-/att" } }) },
      }),
      [`${mirror}-/att`]: sigstoreAttestations(),
    });
    await fetchPreviousRelease(
      { name: "sigstore", version: "5.0.1" },
      { ...options, registry: mirror },
    );
    expect(calls.map((call) => new URL(call.url).host)).toEqual([
      "mirror.example",
      "mirror.example",
    ]);
  });

  it.each([
    ["no package document", {}, /no package document/],
    [
      "a document for another package",
      { [`${REGISTRY}sigstore`]: packument({}, "other") },
      /unexpected package document/,
    ],
    [
      "a document without versions",
      { [`${REGISTRY}sigstore`]: { name: "sigstore" } },
      /unexpected package document/,
    ],
    [
      "no usable integrity",
      { [`${REGISTRY}sigstore`]: packument({ "5.0.0": { dist: { integrity: "sha1-x" } } }) },
      /sha512 integrity for sigstore@5\.0\.0/,
    ],
    [
      "attestations that are listed and then not served",
      { [`${REGISTRY}sigstore`]: packument({ "5.0.0": { dist: dist() } }) },
      /did not return the attestations it lists for sigstore@5\.0\.0/,
    ],
  ])(
    "throws a ToolError for %s, so it is never taken for a first release",
    async (_, routes, message) => {
      const { options } = fakeRegistry(routes as Record<string, unknown>);
      const promise = fetchPreviousRelease({ name: "sigstore", version: "5.0.1" }, options);
      await expect(promise).rejects.toThrow(ToolError);
      await expect(promise).rejects.toThrow(message);
    },
  );
});
