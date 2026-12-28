# Workspace npm 0.1.0 installation check

Local package check on Node 24.22.1 and npm 11.19.1, based on `5c6f2fe157854a65c5339cf45bdf13c6061ad7cd`.
The package targets public npm distribution. The commands below only build and test a local archive.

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
npm install --ignore-scripts --omit=dev --no-audit --no-fund ./dinkuskit-workspace-0.1.0.tgz
npm ls --omit=dev --all
node consumer.mjs
```

## Evidence

The [consumer](consumer.mjs) passed and npm reported a complete runtime dependency tree.
The tarball contained 9 files including the README, license and package metadata.
The [package test](../../test/package.test.js) checks the npm file list.
The 0.1.0 tarball's SHA-256 was `2e767e6692a69e82dee83f04b75af72fe1449cfcddbbceeb978305f9407c9c36`.

The consumer imported project membership, the picker and both optional history adapters. It resolved the picker CSS, accepted a same-store Design reference and rejected the same reference for another store. The install resolved `isomorphic-git` 1.46.0. History still requires host storage and authorization.

`npm test` passed 18 tests with zero skipped. TLC checked 12,288 distinct Workspace states and 3,984 history states. No hosted service or Registry installation was tested. Workflow linting passed with actionlint 1.7.12 and the models used the CI checksum for TLC 1.7.4.

The local `npm stage publish ./dinkuskit-workspace-0.1.0.tgz --access public --dry-run` check also passed. This verifies local package preparation only. It sends no archive to npm and gives no indication of account access or release status.
