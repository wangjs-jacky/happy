# CLI release and recovery storage

## Ship one tested CLI build

A workspace build promotes complete files into the live developer directory.
Older workers can still lazy-load chunks there. For distribution, run the
following from a clean release worktree after building happy-wire and testing
the CLI. Use a reviewed version bump; a published version is immutable.

```sh
out="$(mktemp -d)"
pnpm --filter @wangjs-jacky/paws run build --pack-destination "$out"
```

The pack path builds into a new directory under the normal build lock. It
does not read or replace the development dist. The package contains the CLI,
standalone bundles, entrypoints, scripts and platform tool archives. The
publish job verifies the entrypoint and retains the tarball and SHA-256 for
30 days. Match the intended main commit, version and digest before staging.

```sh
node scripts/stage-cli-release.mjs "$version" "$sha256" "$releases"
```

Use the exact stable version and digest from the trusted CI run. The parent
directory must already exist. The script downloads only that npm package
version, verifies the tarball, installs production dependencies with lifecycle
scripts disabled, unpacks platform tools and exercises the isolated CLI. The
digest covers the CLI tarball. Dependency resolution still uses the registry.
The command prints the candidate package directory. It does not update global
links, uninstall anything or restart a daemon.

## Activation and retirement

Follow the machine-specific handoff in CLAUDE.md. Verify a new end-user
conversation, a completed turn, idle exit, a second message in the same
conversation and recovery after a daemon restart in a disposable environment
before enabling the new worker lifecycle on a shared machine. Include an
approval wait, a service descendant and a missing ledger as negative cases.
Do not install a published older build over a locally newer build with the
same version number.

Protect current, previous, every process command/cwd/open path and all
transitive links from launchers, services and retained versions. An unknown
owner, broken target, missing restore proof or incomplete inventory blocks
automatic deletion. Keep original rollback materials until the replacement
has passed the machine's actual launch path.

## History and Docker

Run `node scripts/audit-session-storage.mjs` for a read-only aggregate.
It compares same-name, same-length native rollouts using SHA-256 and checks
file identity before and after reading. It skips links and never opens account
credentials. Counts are logical bytes and do not prove recoverability, profile
ownership, independence of backups or physical bytes reclaimable on APFS.

The finalizer verifies native history under the original profile lock before
normal Home retirement. Keep the source on missing or changing evidence.
Never batch-delete existing Homes based on age or a matching checksum.
See [worker lifecycle](worker-lifecycle.md) for active worker exclusions.

For containers, inventory state, image IDs, writable layers and mount sources
separately. Keep the live service and two verified rollback choices, including
one independent fallback when available. Two containers sharing a database
volume do not provide two backups. Verify the data backup and image recovery
path separately. Avoid bulk pruning, particularly volumes.
