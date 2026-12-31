# Contributing to Saguri

Thanks for helping improve Saguri. Bug reports, wrong or missing graph edges, documentation fixes and new framework knowledge are all welcome.

## Report a problem

Open an [issue](https://github.com/rtCamp/saguri/issues) and pick the form that fits. For a bug, give the exact `sgr` commands, what you expected and what you got. For a wrong or missing edge, a minimal source fixture that reproduces it is the most useful thing you can send. Include `sgr version` and your Node version.

Report security problems privately instead; see [SECURITY.md](SECURITY.md).

## Set up a checkout

You need Node 24 or newer and npm.

```sh
git clone https://github.com/rtCamp/saguri.git
cd saguri
npm ci
npm run sgr -- doctor
```

`npm run sgr -- <command>` runs the CLI straight from source. [Configuration](docs/configuration.md#install-from-a-git-checkout) shows how to build `dist/` and put that build on your PATH.

## Before you open a pull request

Run the same checks as CI:

```sh
npm run typecheck
npm run lint
npm run format:check
npm test
node scripts/check-pack-isolation.ts
node scripts/score-labels.ts packages/resolve/ground-truth/fixtures packages/resolve/ground-truth/labels.json
npm run build
```

`npm run format` fixes the formatting for you.

Keep these rules in mind:

- **Framework knowledge lives in packs.** Anything specific to a language or framework (WordPress, Frappe, PHP, Python and so on) goes under `packs/`. `check-pack-isolation.ts` fails if framework vocabulary leaks into `packages/`.
- **Resolution changes need fixtures.** A change to how references resolve should come with a source fixture and, where it applies, labels in `packages/resolve/ground-truth/`. Labels describe what the source means; never copy them from resolver output.
- **Schema changes are append-only.** Add a new migration in `packages/core` instead of editing an old one, and say in the pull request whether existing indexes must be rebuilt.
- **Update the docs** in `docs/` when CLI output, flags or behavior change.

[ARCHITECTURE.md](ARCHITECTURE.md) explains the package boundaries, storage and engine API; [How Saguri works](docs/how-saguri-works.md) explains the pipeline, resolution and the accuracy gates.

## Pull requests

- Keep each pull request to one change, and fill in the template.
- Titles follow [Conventional Commits](https://www.conventionalcommits.org/), for example `fix(resolve): keep static calls on the declared class`. A check enforces this.
- A maintainer reviews every pull request before it merges.

## License

Saguri is licensed under [GPL-2.0-or-later](LICENSE). By contributing, you agree that your contribution is licensed under the same terms.
