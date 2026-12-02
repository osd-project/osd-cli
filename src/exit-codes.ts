/**
 * Process exit codes used by the OSD CLI.
 *
 * Kept small and stable on purpose: scripts and CI jobs depend on these
 * values, not on stderr text.
 */
export const ExitCode = {
  /** The command completed and produced a result (including zero results). */
  Success: 0,
  /** The registry/resolver returned a structured error that isn't one of the mapped codes below, or a fetched brand catalog was malformed (bad JSON, schema-invalid, duplicate array members). */
  GeneralError: 1,
  /** The request was rejected as invalid (`INVALID_ARGUMENT`, HTTP 400), or a verify candidate was itself invalid (unparseable, schema-invalid, bad brandDomain). */
  InvalidArgument: 2,
  /** The target does not support the requested contract version (`UNSUPPORTED_CONTRACT_VERSION`, HTTP 406). */
  UnsupportedContractVersion: 3,
  /** The CLI could not reach the target at all (DNS, connection refused, timeout, 3xx, non-2xx, over-size or non-JSON body, private-address refusal). Inconclusive: safe to retry. */
  Unreachable: 4,
  /** Verify verdict: no entry in the brand domain's catalog shares the candidate's identifier. Definitive: the brand does not endorse this candidate. */
  NoMatch: 5,
  /** Verify verdict: the brand's catalog has an entry with the candidate's identifier, but the fields differ structurally. Definitive conflict. */
  Mismatch: 6,
  /** The command-line arguments themselves were invalid. */
  Usage: 64,
} as const;


export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

/**
 * Maps a contract `errorCode` (see `contracts/schemas/error-response`) to an exit code.
 *
 * Unrecognized error codes fall back to `GeneralError` rather than throwing,
 * so the CLI never crashes on an error shape it doesn't specifically know about.
 */
export function exitCodeForErrorCode(errorCode: string): ExitCode {
  switch (errorCode) {
    case "INVALID_ARGUMENT":
      return ExitCode.InvalidArgument;
    case "UNSUPPORTED_CONTRACT_VERSION":
      return ExitCode.UnsupportedContractVersion;
    default:
      return ExitCode.GeneralError;
  }
}
