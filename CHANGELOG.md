# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

<!-- release-please writes each release below from the Conventional Commit subjects merged to main, so don't add entries here by hand. -->

## 1.0.0 - 2026-12-16

The first public release. Earlier 0.x versions were internal builds.

### Changed

- **Saguri is public.** The repository moved to [rtCamp/saguri](https://github.com/rtCamp/saguri), and the package is published to the public npm registry: `npm install -g @rtcamp/saguri` needs no GitHub token or registry setup.
- Releases are cut by release-please from Conventional Commit subjects. They are published to npm with trusted publishing and provenance, and each GitHub release carries a prebuilt archive.
- The documentation is consolidated into [Getting started](docs/getting-started.md), [How Saguri works](docs/how-saguri-works.md), the [demo walkthrough](docs/demo.md) and the [comparison](docs/comparison.md).
- Built and type-checked with TypeScript 7.

### Added

- `CONTRIBUTING.md`, `SECURITY.md` with private vulnerability reporting, and issue forms.

### Removed

- The `sgr consumer` commands (`export`, `ack`, `grep`) and `sgr flow --export`, which served an internal integration. Indexes built by 0.2.x still open; the table those commands used is kept but unused.
