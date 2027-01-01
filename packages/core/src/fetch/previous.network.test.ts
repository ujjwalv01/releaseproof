import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SIGSTORE_5 } from "../../test/fixtures.js";
import { verifyProvenance } from "../provenance/verify.js";
import { fetchPreviousRelease } from "./previous.js";

/**
 * The real npm registry. What comes before an old version does not change any more.
 * Opt in with RELEASEPROOF_NET_TESTS=1.
 */
describe.skipIf(!process.env.RELEASEPROOF_NET_TESTS)("fetchPreviousRelease (network)", () => {
  it("finds the release before sigstore@5.0.0, whose provenance names the same repository", async () => {
    const previous = await fetchPreviousRelease(
      { name: "sigstore", version: "5.0.0" },
      { env: {}, npmrcPaths: [] },
    );
    expect(previous?.version).toBe("4.1.1");
    const provenance = await verifyProvenance(
      {
        purl: previous?.purl ?? "",
        sha512Hex: previous?.sha512Hex ?? "",
        attestations: previous?.attestations ?? null,
      },
      { tufCachePath: mkdtempSync(path.join(tmpdir(), "releaseproof-tuf-")) },
    );
    expect(provenance).toMatchObject({
      status: "verified",
      source: { repository: SIGSTORE_5.repository },
    });
  }, 60_000);

  it("has nothing before the first release of releaseproof, only npm's placeholder", async () => {
    expect(
      await fetchPreviousRelease(
        { name: "releaseproof", version: "0.1.0" },
        { env: {}, npmrcPaths: [] },
      ),
    ).toBeNull();
  }, 60_000);
});
