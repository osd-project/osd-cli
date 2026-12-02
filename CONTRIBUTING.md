# Contributing

Thank you for your interest in the OSD CLI. Bug reports, documentation fixes and code contributions are welcome.

To report a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Questions, bugs and feature requests

Open an issue. Use the bug report or feature request template, or a plain issue for a question. For a bug, include the output of `osd --version`, your Node.js version and operating system, and the command you ran. Remove tokens and other secrets from anything you paste.

For a larger change, open an issue to discuss it before you write the code.

## Set up

You need Node.js 22.19.0 or later (see `.nvmrc`) and [pnpm](https://pnpm.io/). The pnpm version is pinned in `package.json`.

```bash
pnpm install
pnpm build       # compile TypeScript to dist/
pnpm typecheck   # type-check without emitting
pnpm test        # unit tests
pnpm e2e         # pack and install the CLI, then run it against a local OSD stack
```

`pnpm e2e` runs against a local stack and needs no credentials. See `e2e/README.md` for details.

## Making a change

1. Fork the repository and create a branch from `main`.
2. Make the change and add or update tests under `test/`.
3. Run `pnpm typecheck` and `pnpm test` locally. Run `pnpm e2e` when the change affects packaging, authentication or the connection path.
4. Update `README.md` for user-visible behavior and add a line for the next release at the top of `CHANGELOG.md`.
5. Open a pull request and fill in the template. Describe behavior changes, such as flags, defaults and exit codes, explicitly.

Keep a pull request to one change. Maintainers review contributions as capacity allows and may decline a change that is outside the scope of the project.

## Contract files

The files under `contracts/` are a vendored copy of the OSD contract sets. Do not edit them here. See `contracts/VENDORED.md` for how they are updated. To propose a change to a contract, open an issue here and a maintainer will route it to the OSD specification.

## Generated files

`src/generated/` and `skill/` are generated at build time and are not committed. Edit the agent skill in `skill-src/osd/`.

## License

Contributions are licensed under the terms in [LICENSE](LICENSE).
