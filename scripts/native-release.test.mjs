import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { nativeManifest, nativeTargets } from "./native-release.mjs";
import { previewVersion } from "./package-native.mjs";

const artifacts = nativeTargets.map((target) => ({
  target,
  filename: `${target} with spaces.bin`,
  signature: "signed-package",
}));
function manifest(changes = {}) {
  return nativeManifest({
    version: "0.16.0-preview.2",
    baseUrl: "https://dl.example.test/",
    artifacts,
    ...changes,
  });
}

test("all native architectures and installation types have isolated versioned URLs", () => {
  const result = manifest();
  assert.equal(result.app_id, "dev.usemono.gpui");
  assert.equal(result.channel, "native-preview");
  assert.deepEqual(
    Object.keys(result.platforms).sort(),
    [...nativeTargets].sort(),
  );
  for (const artifact of Object.values(result.platforms)) {
    assert.match(
      artifact.url,
      /^https:\/\/dl\.example\.test\/native-preview\/0\.16\.0-preview\.2\//,
    );
    assert.ok(artifact.url.includes("%20"));
  }
});
test("fork builds can select their own app, channel, targets and release URLs", () => {
  const result = nativeManifest({
    version: "0.16.0-preview.3",
    assetBaseUrl:
      "https://github.com/oskar-albers/monocode/releases/download/native-fork-v0.16.0-preview.3",
    artifacts: artifacts.filter((a) => a.target.startsWith("darwin-")),
    targets: ["darwin-aarch64-app", "darwin-x86_64-app"],
    appId: "dev.oskaralbers.monocode.gpui",
    channel: "native-preview-fork",
  });
  assert.equal(result.app_id, "dev.oskaralbers.monocode.gpui");
  assert.equal(result.channel, "native-preview-fork");
  assert.deepEqual(Object.keys(result.platforms).sort(), [
    "darwin-aarch64-app",
    "darwin-x86_64-app",
  ]);
  assert.equal(
    result.platforms["darwin-aarch64-app"].url,
    "https://github.com/oskar-albers/monocode/releases/download/native-fork-v0.16.0-preview.3/darwin-aarch64-app%20with%20spaces.bin",
  );
});
test("a missing Intel Mac or Linux package prevents publishing the feed", () => {
  for (const target of nativeTargets) {
    assert.throws(
      () =>
        manifest({ artifacts: artifacts.filter((a) => a.target !== target) }),
      /Missing native package/,
    );
  }
});
test("duplicate targets, unsigned packages and path traversal are refused", () => {
  assert.throws(
    () => manifest({ artifacts: [...artifacts, artifacts[0]] }),
    /Duplicate/,
  );
  assert.throws(
    () =>
      manifest({
        artifacts: artifacts.map((a, i) => (i ? a : { ...a, signature: "" })),
      }),
    /Missing signature/,
  );
  for (const filename of ["../latest.json", "directory\\latest.json"]) {
    assert.throws(
      () =>
        manifest({
          artifacts: artifacts.map((a, i) => (i ? a : { ...a, filename })),
        }),
      /plain filename/,
    );
  }
});
test("production tags and insecure download bases cannot create native releases", () => {
  for (const version of [
    "0.16.0",
    "v0.16.0",
    "native-v0.16.0-preview.1",
    "0.16.0-beta.1",
    "0.16.0-preview.1/../latest.json",
  ]) {
    assert.throws(() => manifest({ version }), /native preview version/);
  }
  for (const baseUrl of [
    "http://dl.example.test",
    "https://user:secret@dl.example.test",
    "https://dl.example.test?channel=stable",
  ]) {
    assert.throws(() => manifest({ baseUrl }), /HTTPS URL/);
  }
});
test("preview sequence fits native Windows version resources", () => {
  assert.equal(previewVersion("0.16.0-preview.12").windows, "0.16.0.12");
  assert.throws(() => previewVersion("0.16.0-preview.65536"));
});

test("the signer receives keys without NODE_DEBUG logging them", () => {
  const moduleUrl = new URL("./native-release.mjs", import.meta.url).href;
  const script = `
    import { runSigningCommand } from ${JSON.stringify(moduleUrl)};
    const result = await runSigningCommand(
      process.execPath,
      [
        "-e",
        "if (!process.env.TAURI_SIGNING_PRIVATE_KEY || !process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD) process.exit(1)",
      ],
      {
        ...process.env,
        NODE_DEBUG: "child_process",
        TAURI_SIGNING_PRIVATE_KEY: "PRIVATE_KEY_SENTINEL",
        TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "PRIVATE_PASSWORD_SENTINEL",
      },
    );
    if (result.status !== 0) process.exit(result.status ?? 1);
    process.stdout.write("signer-ok");
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      encoding: "utf8",
      env: { ...process.env, NODE_DEBUG: "child_process" },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "signer-ok");
  assert.doesNotMatch(result.stderr, /PRIVATE_(?:KEY|PASSWORD)_SENTINEL/);
});
