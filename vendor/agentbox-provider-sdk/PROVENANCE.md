# Vendored AgentBox provider SDK

This bundle uses the public SDK 4.6.0 and the native Claude and Codex
cloud modules from [madarco/agentbox at 8cd408dc0a2a949d9578718da0ca40e80f1336a5](https://github.com/madarco/agentbox/tree/8cd408dc0a2a949d9578718da0ca40e80f1336a5).
The release commit comes from the published SDK's npm `gitHead` metadata.

The generated entry registers those two modules in the same bundled registry
used by `createCloudProvider`, then reexports the public SDK. No upstream
source is patched. This restores native credential staging and agent-specific
configuration handling; it does not implement a new login flow. Other agent
cloud modules are not registered by this bundle.

The published SDK supplies TypeScript declarations. Runtime imports must use
this bundle so registration and cloud lifecycle share one module instance.

## Rebuild and verify

From this repository, install the checked-in dependencies with `npm ci`.
Use a clean upstream checkout at the commit above, then run:

```sh
node scripts/build-provider-sdk.mjs /path/to/agentbox
node scripts/build-provider-sdk.mjs --check /path/to/agentbox
```

The script rejects a different revision, dirty sources, unexpected imports,
or mismatched build dependencies. It performs no package installation and
does not modify the upstream checkout. `--check` rebuilds in memory and
compares every generated artifact byte for byte. No postinstall patching is
required. `integrity.json` records versions, input and artifact hashes;
`SOURCE.sha256` records each compiled input. No source maps are shipped.

## Licenses and runtime dependencies

AgentBox source is MIT licensed; its notice is in `LICENSE.agentbox`.
Bundled Drizzle ORM 0.45.2 retains its Apache-2.0
notice in `LICENSE.drizzle-orm`, copied from its npm provenance's
[source commit](https://github.com/drizzle-team/drizzle-orm/blob/273c78071d4841b497f5144734b38294df7ec64b/LICENSE) because the npm package omits it.
Only its redundant trailing blank line was removed; the legal text is unchanged.
smol-toml 1.7.0
retains its BSD-3-Clause notice in `LICENSE.smol-toml`. These notices apply to their
respective code and do not change this provider's license.

`execa` and `yaml` remain external runtime dependencies. `pg` stays external
and optional, matching upstream: only the relay's lazy Postgres path needs
it, and the Kubernetes provider does not run that path.
