# Fork native auto-updates

The fork's native app uses its own Minisign key, app ID, channel, and GitHub
release feed. The fork workflow runs only for `oskar-albers/monocode` on `main`.
It publishes an arm64 macOS preview release after each push and refreshes the
`native-fork-latest` release's signed `latest.json` asset.

## Configure update signing

Generate a Minisign-compatible keypair with the installed Tauri CLI on your own
machine:

```sh
npm run tauri -- signer generate -w "$PWD/monocode-fork.key"
```

This creates `monocode-fork.key` and `monocode-fork.key.pub`. Keep the `.key`
file private. `monocode-fork.key.pub` is the public key file; its complete
contents go in `TAURI_UPDATER_PUBKEY`. You can commit the `.pub` file for
reference, but the workflow uses the repository secret. Add these values to
the `oskar-albers/monocode` repository secrets:

```sh
gh secret set TAURI_SIGNING_PRIVATE_KEY < monocode-fork.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD
gh secret set TAURI_UPDATER_PUBKEY < monocode-fork.key.pub
```

Enter the key's passphrase when prompted for `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.
`TAURI_UPDATER_PUBKEY` is the public key's complete `.pub` file contents.

The existing macOS package flow also requires Apple distribution credentials
for signing and notarization. Add these repository secrets if you want downloads
to pass Gatekeeper without manual approval:

```sh
gh secret set APPLE_SIGNING_IDENTITY
base64 < developer-id-certificate.p12 | tr -d '\n' > developer-id-certificate.p12.base64
gh secret set APPLE_CERTIFICATE < developer-id-certificate.p12.base64
gh secret set APPLE_CERTIFICATE_PASSWORD
gh secret set APPLE_API_KEY_P8 < AuthKey_XXXXXXXXXX.p8
gh secret set APPLE_API_KEY
gh secret set APPLE_API_ISSUER
```

`APPLE_CERTIFICATE` is the base64 encoding of a Developer ID Application
certificate exported as PKCS#12. The other Apple values come from the Apple
Developer account used for notarization. Do not commit any private key,
certificate, or password.

## Install the first fork release

An already installed fork build cannot switch itself from the upstream app ID,
channel, and verification key. After the first successful workflow run, download
the arm64 `.dmg` from its `native-fork-v...` GitHub Release, install
`Monocode Native.app` once, and launch it. That build then polls the fork's
`native-fork-latest/latest.json` feed for signed updates.

Without Apple signing and notarization credentials, the existing packager cannot
produce the public macOS release. A locally signed or ad hoc signed app is not
notarized and macOS Gatekeeper may block it; users would need to approve or
remove quarantine manually. This workflow intentionally uses the existing
Developer ID signing and notarization path.
