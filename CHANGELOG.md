# Changelog

## [1.0.0-alpha.0]

This is an alpha prerelease, not a stable 1.0 release.

### Breaking changes and migration

- Node.js 26 or later is required. Upgrade Node before installing or updating, including in CI and automation; Node 18 through 25 are no longer supported by this kit.
- The legacy Graph device-code client now requests `SecurityIncident.Read.All` by default instead of `SecurityEvents.ReadWrite.All`. Code using that client for other tasks must pass the delegated `scopes` it needs to `createClient`; an administrator may need to grant consent.

### Added

- Delegated Graph incident connection using a tenant-specific secure MSAL cache, with read-only incident diagnostics and pagination.
- Supported ESLint configuration and a Node 26 baseline for project workflows.

### Known limitations

- Delegated sign-in and the incident API have not been verified against a live Microsoft tenant for this release. Conditional Access challenges may require administrator investigation.
- Cache persistence has been exercised across processes on Windows, but not validated on macOS Keychain or Linux Secret Service in this release.
- Ten existing tests are skipped.
