import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RELEASEPROOF_011, RELEASEPROOF_021 } from "../../test/fixtures.js";
import { findRekorAttestations, findRekorProvenance } from "./rekor.js";

/**
 * The real Rekor lookup, for two versions of releaseproof whose provenance npm wrote to the
 * log when they were staged. Needs the network (Rekor, Sigstore TUF root).
 * Opt in with RELEASEPROOF_NET_TESTS=1.
 *
 * Rekor is append-only, so what these versions have in the log today they will always have.
 * New entries for the same tarballs can still appear; the assertions allow for that.
 */
describe.skipIf(!process.env.RELEASEPROOF_NET_TESTS)("findRekorProvenance (network)", () => {
  const tufCachePath = mkdtempSync(path.join(tmpdir(), "releaseproof-tuf-"));

  describe("a version staged once (releaseproof@0.2.1)", () => {
    const subject = { purl: RELEASEPROOF_021.purl, sha512Hex: RELEASEPROOF_021.sha512Hex };

    it("finds the provenance entry by the tarball's SHA-512", async () => {
      const found = await findRekorAttestations(subject);
      expect(found.attestations.map((a) => a.logIndex)).toContain(RELEASEPROOF_021.logIndex);
      // npm's publish attestation is in the log too. It is signed with a registry key, so it
      // is never offered as provenance.
      expect(found.attestations.map((a) => a.logIndex)).not.toContain(
        RELEASEPROOF_021.publishLogIndex,
      );
      expect(found.skipped).toContain(
        `Rekor entry ${RELEASEPROOF_021.publishLogIndex} is not signed with a certificate`,
      );
    }, 60_000);

    it("verifies it with sigstore-js and certifies the source", async () => {
      const result = await findRekorProvenance(subject, {
        expectedRepository: RELEASEPROOF_021.repository,
        tufCachePath,
      });
      expect(result.provenance).toMatchObject({
        status: "verified",
        attestationSource: "rekor",
        problems: [],
        mismatches: [],
        source: {
          repository: RELEASEPROOF_021.repository,
          commit: RELEASEPROOF_021.commit,
          ref: "refs/heads/main",
          workflowPath: ".github/workflows/release.yml",
        },
        transparencyLog: { logIndex: String(RELEASEPROOF_021.logIndex) },
      });
      // With a certified source, what did not count is carried as warnings, not as notes.
      expect(result.notes).toEqual([]);
      // Every approved version has the publish attestation in the log. Other entries may be
      // added by anyone; each of them can only ever be a warning of one of these kinds.
      for (const warning of result.provenance?.warnings ?? []) {
        expect(warning).toMatch(
          /^Rekor entry \d+ (?:is not signed with a certificate|is (?:invalid|unsupported|missing): .+|was built from .+; ignored)$/,
        );
      }
      expect(result.provenance?.warnings).toContain(
        `Rekor entry ${RELEASEPROOF_021.publishLogIndex} is not signed with a certificate`,
      );
    }, 60_000);

    it("certifies nothing for another repository", async () => {
      const result = await findRekorProvenance(subject, {
        expectedRepository: "https://github.com/someone-else/releaseproof",
        tufCachePath,
      });
      expect(result.provenance).toBeUndefined();
      expect(result.notes).toContain(
        `Rekor entry ${RELEASEPROOF_021.logIndex} was built from ${RELEASEPROOF_021.repository}, not https://github.com/someone-else/releaseproof; ignored`,
      );
    }, 60_000);
  });

  // The regression case for #107: the same bytes staged from two commits.
  describe("a version staged twice from two commits (releaseproof@0.1.1)", () => {
    const subject = { purl: RELEASEPROOF_011.purl, sha512Hex: RELEASEPROOF_011.sha512Hex };

    it("finds more than one provenance entry for the tarball", async () => {
      const found = await findRekorAttestations(subject);
      const indexes = found.attestations.map((a) => a.logIndex);
      expect(indexes).toContain(RELEASEPROOF_011.logIndex);
      expect(indexes.length).toBeGreaterThanOrEqual(2);
    }, 60_000);

    it("refuses to choose between the two commits, and certifies neither", async () => {
      const result = await findRekorProvenance(subject, {
        expectedRepository: RELEASEPROOF_011.repository,
        tufCachePath,
      });
      expect(result.provenance).toBeUndefined();
      expect(result.notes).toContain(
        `Rekor has provenance for this tarball from 2 different commits of ${RELEASEPROOF_011.repository}; none is used`,
      );
    }, 60_000);
  });
});
