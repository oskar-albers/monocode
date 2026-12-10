import assert from "node:assert/strict";
import { test } from "node:test";
import { publishNativeAssets } from "./publish-native-fork.mjs";

test("uploads all release assets before replacing the mutable feed", async () => {
  const calls = [];
  await publishNativeAssets({
    version: "0.16.0-preview.4",
    currentVersion: "0.16.0-preview.3",
    replaceAssets: true,
    assetCollisions: ["native-package.tar.gz"],
    existingFeedAsset: true,
    uploadPackages: async ({ clobber }) => calls.push(["packages", clobber]),
    uploadFeed: async ({ clobber }) => calls.push(["feed", clobber]),
  });
  assert.deepEqual(calls, [
    ["packages", true],
    ["feed", true],
  ]);
});

test("does not publish an equal or older version", async () => {
  for (const version of ["0.16.0-preview.2", "0.16.0-preview.10"]) {
    const calls = [];
    await assert.rejects(
      publishNativeAssets({
        version,
        currentVersion: "0.16.0-preview.10",
        uploadPackages: async () => calls.push("packages"),
        uploadFeed: async () => calls.push("feed"),
      }),
      /must be newer than the current feed version/,
    );
    assert.deepEqual(calls, []);
  }
});

test("rechecks the signed feed after package uploads before moving its pointer", async () => {
  const calls = [];
  await assert.rejects(
    publishNativeAssets({
      version: "0.16.0-preview.4",
      currentVersion: "0.16.0-preview.3",
      uploadPackages: async () => calls.push("packages"),
      readCurrentVersion: async () => {
        calls.push("read-feed");
        return "0.16.0-preview.4";
      },
      uploadFeed: async () => calls.push("feed"),
    }),
    /must be newer than the current feed version/,
  );
  assert.deepEqual(calls, ["packages", "read-feed"]);
});

test("refuses existing assets unless replacement is explicit", async () => {
  await assert.rejects(
    publishNativeAssets({
      version: "0.16.0-preview.4",
      currentVersion: "0.16.0-preview.3",
      assetCollisions: ["MonocodeNative.tar.gz"],
      existingFeedAsset: true,
      uploadPackages: async () => assert.fail("must stop before upload"),
      uploadFeed: async () => assert.fail("must stop before feed update"),
    }),
    /--replace-assets/,
  );
});
