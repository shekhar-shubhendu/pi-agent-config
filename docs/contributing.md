# Contributing

- [Open an issue](https://github.com/shekhar-shubhendu/pi-agent-config/issues) for a bug or feature proposal. For bugs, include your Pi and Node.js versions and a minimal reproduction with secrets removed.
- For a pull request, add or update tests for behavior changes and run `npm test`.

## Testing

Run from the repository root with Node.js 24+ and `pi` on `PATH`. [CI](../.github/workflows/test.yml) tests Pi 1.10.0 and the latest release on Node 24, including offline discovery of the full package:

```sh
npm test
```

- Tests cover installer settings, context operations, secret-guard behavior, attachments, model discovery and routing, reviewer and advisor behavior, and project memory.
- The LiteLLM router and Memory integration tests use a local mock gateway; no live LiteLLM account is required. Memory tests use temporary databases. Install Gitleaks to run the real leak-detection check.

## Project structure

| Path | Purpose |
| --- | --- |
| [`extensions/`](../extensions/) | Pi extension entry points and prompt files |
| [`extensions/lib/`](../extensions/lib/) | Shared settings, model selection, routing, and UI helpers |
| [`bin/`](../bin/) | CLI for installing selected extensions |
| [`tests/`](../tests/) | Unit and Pi CLI integration tests |

## Release checklist

- [ ] Verify both Pi versions pass CI. Investigate skipped checks.
- [ ] Test a fresh install, an upgrade and a restore from a disposable backup.
- [ ] Document changes to defaults, permissions, compatibility and migrations in the release notes.
- [ ] Match the package version, release notes and Git tag before publishing.
