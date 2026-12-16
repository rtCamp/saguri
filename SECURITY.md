# Security policy

## Supported versions

Security fixes are released for the latest minor version of Saguri. Upgrade with `npm install -g @rtcamp/saguri@latest`.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately through [GitHub's private vulnerability reporting](https://github.com/rtCamp/saguri/security/advisories/new) instead.

Include the affected version (`sgr version`), the steps or input that trigger the problem, and the impact you expect. We will acknowledge the report, keep you informed as we investigate, and credit you in the advisory unless you prefer otherwise.

## Scope

Saguri runs locally. It reads source files, writes an index under `<repo>/.saguri/`, and makes no network calls at index or query time. Issues that matter most include:

- reading or writing files outside the indexed repository or its `.saguri/` directory,
- running code from the indexed repository during indexing,
- changes `sgr install` makes to agent settings or hooks beyond what it documents.
