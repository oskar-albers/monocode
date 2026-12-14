import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  acquirePublishLock,
  currentFeedAsset,
  publishNativeAssets,
  publishLockPath,
  replaceFeedAsset,
} from "./publish-native-fork.mjs";

const root = new URL("../", import.meta.url).pathname;

test("uploads all release assets before replacing the mutable feed", async () => {
  const calls = [];
  await publishNativeAssets({
    version: "0.16.0-preview.4",
    currentVersion: "0.16.0-preview.3",
    replaceAssets: false,
    assetCollisions: [],
    uploadPackages: async ({ clobber }) => calls.push(["packages", clobber]),
    uploadFeed: async () => {
      calls.push(["feed-upload", false]);
      return "new-feed";
    },
    readCurrentVersion: async () => "0.16.0-preview.3",
    swapFeed: async (asset) => calls.push(["feed-swap", asset]),
  });
  assert.deepEqual(calls, [
    ["packages", false],
    ["feed-upload", false],
    ["feed-swap", "new-feed"],
  ]);
});

test("failed temporary feed upload leaves the live feed untouched", async () => {
  const liveFeed = { id: 17, name: "latest.json", version: "0.16.0-preview.3" };
  const changes = [];
  await assert.rejects(
    replaceFeedAsset({
      currentAsset: liveFeed,
      uploadTemporary: async () => {
        throw new Error("upload failed");
      },
      renameAsset: async (...args) => changes.push(["rename", ...args]),
      deleteAsset: async (...args) => changes.push(["delete", ...args]),
      temporaryName: "latest-next.json",
      backupName: "latest-backup.json",
    }),
    /upload failed/,
  );
  assert.deepEqual(liveFeed, {
    id: 17,
    name: "latest.json",
    version: "0.16.0-preview.3",
  });
  assert.deepEqual(changes, []);
});

test("switches to the staged feed before deleting the previous asset", async () => {
  const assets = new Map([
    [17, { id: 17, name: "latest.json" }],
    [18, { id: 18, name: "latest-next.json" }],
  ]);
  const changes = [];
  await replaceFeedAsset({
    currentAsset: assets.get(17),
    newAsset: assets.get(18),
    renameAsset: async (id, name) => {
      changes.push(["rename", id, name]);
      assets.get(id).name = name;
    },
    deleteAsset: async (id) => {
      changes.push(["delete", id]);
      assets.delete(id);
    },
    backupName: "latest-backup.json",
  });
  assert.deepEqual(changes, [
    ["rename", 17, "latest-backup.json"],
    ["rename", 18, "latest.json"],
    ["delete", 17],
  ]);
  assert.equal(assets.get(18)?.name, "latest.json");
  assert.equal(assets.has(17), false);
});

test("restores the live feed if renaming it to a backup reports an error", async () => {
  const assets = new Map([
    [17, { id: 17, name: "latest.json" }],
    [18, { id: 18, name: "latest-next.json" }],
  ]);
  let firstRename = true;
  await assert.rejects(
    replaceFeedAsset({
      currentAsset: assets.get(17),
      newAsset: assets.get(18),
      renameAsset: async (id, name) => {
        assets.get(id).name = name;
        if (firstRename) {
          firstRename = false;
          throw new Error("lost response");
        }
      },
      deleteAsset: async (id) => assets.delete(id),
      backupName: "latest-backup.json",
    }),
    /lost response/,
  );
  assert.equal(assets.get(17)?.name, "latest.json");
  assert.equal(assets.has(18), false);
});

test("a remote feed change after staging aborts before the feed swap", async () => {
  const calls = [];
  await assert.rejects(
    publishNativeAssets({
      version: "0.16.0-preview.4",
      currentVersion: "0.16.0-preview.2",
      uploadPackages: async () => calls.push("packages"),
      uploadFeed: async () => {
        calls.push("stage-feed");
        return "new-feed";
      },
      readCurrentVersion: async () => {
        calls.push("read-feed");
        return "0.16.0-preview.3";
      },
      swapFeed: async () => calls.push("swap-feed"),
    }),
    /feed changed during publish/,
  );
  assert.deepEqual(calls, ["packages", "stage-feed", "read-feed"]);
});

test("local publish lock refuses overlapping publishers", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-publish-lock-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const lockPath = join(directory, "publish.lock");
  const release = await acquirePublishLock(lockPath);
  await assert.rejects(acquirePublishLock(lockPath), /already in progress/);
  await release();
  const releaseAgain = await acquirePublishLock(lockPath);
  await releaseAgain();
});

test("publish lock path is stable across TMPDIR values and scoped to the fork", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "native-publish-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const originalTmpdir = process.env.TMPDIR;
  try {
    process.env.TMPDIR = "/tmp/native-publish-a";
    const first = publishLockPath(home);
    process.env.TMPDIR = "/tmp/native-publish-b";
    assert.equal(publishLockPath(home), first);
    assert.equal(
      first,
      join(
        home,
        "Library",
        "Caches",
        "oskar-albers-monocode",
        "native-publish.lock",
      ),
    );
  } finally {
    if (originalTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmpdir;
  }
});

test("a backup feed without latest.json blocks first-release fallback", () => {
  assert.throws(
    () =>
      currentFeedAsset({
        assets: [
          { id: 17, name: "latest-backup-0.16.0-preview.3-abc.json" },
        ],
      }),
    /recover the signed feed backup/,
  );
  assert.equal(currentFeedAsset({ assets: [] }), undefined);
  assert.equal(
    currentFeedAsset({
      assets: [
        { id: 17, name: "latest-backup-0.16.0-preview.3-abc.json" },
        { id: 18, name: "latest.json" },
      ],
    }).id,
    18,
  );
});

test("NODE_DEBUG child_process never logs update signing secrets", () => {
  const moduleUrl = new URL("./publish-native-fork.mjs", import.meta.url).href;
  const script = `
    import { run } from ${JSON.stringify(moduleUrl)};
    run(process.execPath, ["-e", "process.stdout.write('child-ok')"], {
      ...process.env,
      TAURI_SIGNING_PRIVATE_KEY: "PRIVATE_KEY_SENTINEL",
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "PRIVATE_PASSWORD_SENTINEL",
    });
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
  assert.match(result.stdout, /child-ok/);
  assert.doesNotMatch(result.stderr, /PRIVATE_(?:KEY|PASSWORD)_SENTINEL/);
});

test(
  "npm publisher receives a key-file path but never the key under NODE_DEBUG",
  { skip: process.platform !== "darwin" || process.arch !== "arm64" },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "native-publish-key-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const keyFile = join(directory, "fork.key");
    await writeFile(keyFile, "PRIVATE_KEY_FILE_SENTINEL");
    const result = spawnSync("npm", ["run", "native:publish"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_DEBUG: "child_process",
        MONOCODE_NATIVE_VERSION: "0.16.0-preview.999",
        MONOCODE_NATIVE_SIGNING_KEY_FILE: keyFile,
        TAURI_UPDATER_PUBKEY: "public-key-fixture",
      },
    });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.notEqual(result.status, 0);
    assert.match(output, /interactive terminal/);
    assert.doesNotMatch(output, /PRIVATE_KEY_FILE_SENTINEL/);
  },
);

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
      currentVersion: "0.16.0-preview.2",
      uploadPackages: async () => calls.push("packages"),
      readCurrentVersion: async () => {
        calls.push("read-feed");
        return "0.16.0-preview.3";
      },
      uploadFeed: async () => {
        calls.push("stage-feed");
        return "new-feed";
      },
      swapFeed: async () => calls.push("swap-feed"),
    }),
    /feed changed during publish/,
  );
  assert.deepEqual(calls, ["packages", "stage-feed", "read-feed"]);
});

test("refuses existing assets unless replacement is explicit", async () => {
  await assert.rejects(
    publishNativeAssets({
      version: "0.16.0-preview.4",
      currentVersion: "0.16.0-preview.3",
      assetCollisions: ["MonocodeNative.tar.gz"],
      uploadPackages: async () => assert.fail("must stop before upload"),
      uploadFeed: async () => assert.fail("must not stage feed"),
    }),
    /--replace-assets/,
  );
});
