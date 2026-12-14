# Fork native auto-updates

Fork releases are built and published from a local Apple silicon Mac. GitHub
Actions are not used. The publisher builds an ad-hoc signed app, signs the DMG,
update archives, and feed with the fork's Minisign key, uploads versioned assets
to `oskar-albers/monocode`, then updates the `native-fork-latest` feed asset.
It also builds Intel packages when Rosetta can run an Intel binary. Each
architecture uses its own staging directory.

## Set up the signing key

Generate a Minisign-compatible keypair outside the repository:

```sh
npm run tauri -- signer generate -w ~/.monocode-fork.key
```

The private key is `~/.monocode-fork.key`; the public key is
`~/.monocode-fork.key.pub`. Keep the private key and its passphrase private.
The public key goes in the local environment as `TAURI_UPDATER_PUBKEY`; it does
not need to be committed. No Apple Developer account or Apple secrets are used.

## Publish a release

Update the fork's `main` branch, choose a preview version newer than the version
in the current signed feed, then set the local signing environment and publish:

```sh
git fetch oskar-albers main
git switch main
git pull --ff-only oskar-albers main
export MONOCODE_NATIVE_VERSION=0.16.0-preview.1
export MONOCODE_NATIVE_SIGNING_KEY_FILE="$HOME/.monocode-fork.key"
export TAURI_UPDATER_PUBKEY="$(cat ~/.monocode-fork.key.pub)"
npm run native:publish
unset MONOCODE_NATIVE_SIGNING_KEY_FILE TAURI_UPDATER_PUBKEY
```

The publisher reads the private key from the path and prompts for its
passphrase in the terminal (press Enter for an unencrypted key). Do not export
the private key or passphrase in the environment: npm can log child
environments when `NODE_DEBUG=child_process` is enabled.

The script rejects a version equal to or older than the currently signed feed.
It uploads all versioned release assets first. The signed feed is staged under
a unique asset name, then swapped into `latest.json` only after upload and a
fresh version check. Existing versioned package assets require explicit
replacement:

```sh
npm run native:publish -- --replace-assets
```

The flag permits replacing colliding package assets; the signed-feed version
guard still applies. The script does not print or store the signing values.

The DMG and app are ad-hoc signed, not notarized. On first install, download the
DMG from the `native-fork-v...` release, control-click `Monocode Native.app`,
choose **Open**, and confirm. The app clears quarantine from a downloaded update
bundle only after the Minisign package verification succeeds. The existing
upstream channel continues to require its code signature and Gatekeeper checks.

An already installed fork build cannot switch from the old app ID, channel, and
verification key by updating itself. Install the first fork release manually;
that build then polls the fork's
`https://github.com/oskar-albers/monocode/releases/download/native-fork-latest/latest.json`
feed.
