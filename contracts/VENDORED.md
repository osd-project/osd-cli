# Vendored OSD contracts

These files are a copy of the OSD contract sets (`contracts/schemas/`,
`contracts/fixtures/` and `contracts/releases/`), taken from the OSD contracts
source repository. Do not edit them here.

To update: `scripts/sync-contracts.sh <source-dir> [git-ref]`

- Source commit: f4129456e86063d31fc775213f265d99e8fbbe26
- Synced: 2026-10-06
- `schemas/osd-directories/0.1.0.schema.json` is imported separately from
  `osd-project/open-service-directory` commit
  `3def7fe5a57d02bc65fb659ab3646ec9ca7e10a9`. The directory format is
  independent of the OSD search contract version.
