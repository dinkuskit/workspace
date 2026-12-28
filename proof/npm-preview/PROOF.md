# Workspace npm preview

Local package check on Node 24.22.1 and npm 11.19.1, based on `a6bb58fd269f7fd7222158f59a4436090c0745be`.
The package version is `0.0.0` and the publish guard remains enabled.

## Replay

Use a fresh checkout with Node from `.nvmrc`. Run the following from the repository root.
The install uses a new consumer directory outside the checkout and no development dependencies.

```sh
set -eu
preview=$(mktemp -d)
npm pack --pack-destination "$preview"
cp proof/npm-preview/consumer.mjs "$preview/"
cd "$preview"
printf '%s\n' '{"name":"local-consumer","type":"module","private":true}' > package.json
npm install --ignore-scripts --omit=dev --no-audit --no-fund ./dinkuskit-workspace-0.0.0.tgz
npm ls --omit=dev --all
node consumer.mjs
```

## Evidence

The [consumer](consumer.mjs) passed and npm reported a complete runtime dependency tree.
The tarball contained 9 files including the README, license and package metadata.
The [package test](../../test/package.test.js) checks the npm file list.
The preview tarball's SHA-256 was `b568d380e4c1f0592908fb526230e5964fdde11737c2a59b7c813d1daf5fa70b`.

The consumer imported project membership, the picker and both optional history adapters. It resolved the picker CSS, accepted a same-store Design reference and rejected the same reference for another store. The install resolved `isomorphic-git` 1.46.0. History still requires host storage and authorization.

`npm test` passed 18 tests with zero skipped. TLC checked 12,288 distinct Workspace states and 3,984 history states. No hosted service or Registry installation was tested. Workflow linting passed with actionlint 1.7.12 and the models used the CI checksum for TLC 1.7.4.

This check covers the local tarball. It does not publish to npm or reserve a package name.
