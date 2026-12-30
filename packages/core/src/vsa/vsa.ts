import type { CheckReport } from "../check/run.js";
import { toPurl } from "../registry/spec.js";
import type { Severity } from "../rules/types.js";
import type { VerdictStatus } from "../verdict/verdict.js";

/**
 * A SLSA Verification Summary Attestation (VSA) for a check: an in-toto statement saying
 * that this verifier checked this tarball, and what came out. It is written unsigned. Whoever
 * runs the check signs it with their own identity (for example with `actions/attest`); the
 * signature is what makes it worth anything to someone else.
 *
 * https://slsa.dev/spec/v1.1/verification_summary
 */
export const IN_TOTO_STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
export const VSA_PREDICATE_TYPE = "https://slsa.dev/verification_summary/v1";
export const VSA_VERIFIER_ID = "https://github.com/ujjwalv01/releaseproof";
/** The release is byte-identical to a clean rebuild of the source the statement names. */
export const VSA_LEVEL_MATCHES_SOURCE = "RELEASEPROOF_MATCHES_SOURCE";
/** That source is the one verified provenance certifies, not one the verifier named. */
export const VSA_LEVEL_PROVENANCE_VERIFIED = "RELEASEPROOF_PROVENANCE_VERIFIED";

const DEFAULT_REGISTRY = "https://registry.npmjs.org/";
const RULES_PATH = "docs/rules.md";

export interface VerificationSummaryPredicate {
  verifier: { id: string; version?: { releaseproof: string } };
  /** RFC 3339, UTC, to the second. The only field that differs between two equal checks. */
  timeVerified: string;
  resourceUri: string;
  policy: { uri: string };
  inputAttestations: Array<{ uri?: string; digest: { sha256: string } }>;
  verificationResult: "PASSED" | "FAILED";
  verifiedLevels: string[];
  releaseproof_verdict: VerdictStatus;
  releaseproof_reportVersion: number;
  releaseproof_findings: Record<Severity, number>;
  /**
   * Differences that the policy file of the source acknowledged. They did not count against
   * the verdict, so a PASSED summary with a number above zero is not byte for byte.
   */
  releaseproof_acknowledged: number;
  releaseproof_source?: { repository: string; commit: string; certifiedByProvenance: boolean };
}

export interface VerificationSummaryStatement {
  _type: typeof IN_TOTO_STATEMENT_TYPE;
  subject: Array<{ name: string; digest: { sha256: string; sha512: string } }>;
  predicateType: typeof VSA_PREDICATE_TYPE;
  predicate: VerificationSummaryPredicate;
}

function sameRegistry(a: string, b: string): boolean {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

/** The rules of the version that ran: its tag when the version is known, else `main`. */
function policyUri(version: string | undefined): string {
  const ref =
    version && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) ? `v${version}` : "main";
  return `${VSA_VERIFIER_ID}/blob/${ref}/${RULES_PATH}`;
}

/**
 * Builds the statement for a finished check.
 *
 * - `PASSED` only for `matches-source`. `differs-from-source` and `could-not-verify` are both
 *   `FAILED`: "could not verify" is never a pass.
 * - No `SLSA_…` level is claimed. The levels say what releaseproof itself established.
 * - Everything comes from the report; nothing here looks at the clock except `timeVerified`,
 *   which the caller passes in.
 */
export function buildVerificationSummary(
  report: CheckReport,
  options: { timeVerified: Date },
): VerificationSummaryStatement {
  const { package: pkg, provenance, source, verdict } = report;
  const purl = toPurl(pkg.name, pkg.version);
  const passed = verdict.status === "matches-source";
  const certified = provenance.status === "verified" && source?.verified === true;

  const inputAttestations: VerificationSummaryPredicate["inputAttestations"] = [];
  if (provenance.status === "verified" && provenance.statementSha256) {
    const logIndex = provenance.transparencyLog?.logIndex;
    inputAttestations.push({
      ...(logIndex && /^\d+$/.test(logIndex)
        ? { uri: `https://rekor.sigstore.dev/api/v1/log/entries?logIndex=${logIndex}` }
        : {}),
      digest: { sha256: provenance.statementSha256 },
    });
  }

  return {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: purl, digest: { sha256: pkg.sha256, sha512: pkg.sha512 } }],
    predicateType: VSA_PREDICATE_TYPE,
    predicate: {
      verifier: {
        id: VSA_VERIFIER_ID,
        ...(report.releaseproof ? { version: { releaseproof: report.releaseproof } } : {}),
      },
      timeVerified: options.timeVerified.toISOString().replace(/\.\d{3}Z$/, "Z"),
      // A tarball read from disk has no registry; its resource is the package URL alone.
      resourceUri:
        pkg.registry === undefined || sameRegistry(pkg.registry, DEFAULT_REGISTRY)
          ? purl
          : `${purl}?repository_url=${pkg.registry}`,
      policy: { uri: policyUri(report.releaseproof) },
      inputAttestations,
      verificationResult: passed ? "PASSED" : "FAILED",
      verifiedLevels: passed
        ? [VSA_LEVEL_MATCHES_SOURCE, ...(certified ? [VSA_LEVEL_PROVENANCE_VERIFIED] : [])]
        : ["FAILED"],
      releaseproof_verdict: verdict.status,
      releaseproof_reportVersion: report.reportVersion,
      releaseproof_findings: verdict.counts,
      releaseproof_acknowledged: verdict.acknowledged ?? 0,
      ...(source
        ? {
            releaseproof_source: {
              repository: source.repository,
              commit: source.commit,
              certifiedByProvenance: certified,
            },
          }
        : {}),
    },
  };
}

/** The statement as it is written to a file: two-space JSON with a final newline. */
export function formatVerificationSummary(statement: VerificationSummaryStatement): string {
  return `${JSON.stringify(statement, null, 2)}\n`;
}
