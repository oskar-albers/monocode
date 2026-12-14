import { spawnSync } from "node:child_process";
import {
  cp,
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareNativeRelease } from "./native-release.mjs";
import { packageNative, previewVersion } from "./package-native.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifestPath = "crates/monocode-gpui/Cargo.toml";
const repo = "oskar-albers/monocode";
const appId = "dev.oskaralbers.monocode.gpui";
const channel = "native-preview-fork";
const feedTag = "native-fork-latest";
const feedUrl = `https://github.com/${repo}/releases/download/${feedTag}/latest.json`;
const signingVariables = [
  "TAURI_SIGNING_PRIVATE_KEY",
  "TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
];

function versionParts(value) {
  previewVersion(value);
  return /^([0-9]+)\.([0-9]+)\.([0-9]+)-preview\.([0-9]+)$/
    .exec(value)
    .slice(1)
    .map(Number);
}

export function assertNewerVersion(version, currentVersion) {
  const next = versionParts(version);
  const current = versionParts(currentVersion);
  const comparison = next.findIndex((part, index) => part !== current[index]);
  if (
    comparison === -1 ||
    comparison === next.length ||
    next[comparison] <= current[comparison]
  )
    throw new Error(
      `Release ${version} must be newer than the current feed version ${currentVersion}`,
    );
}

export async function acquirePublishLock(path) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST")
      throw new Error("A native fork publish is already in progress");
    throw error;
  }
  try {
    await handle.writeFile(`${process.pid}\n`);
  } catch (error) {
    await handle.close();
    await rm(path, { force: true });
    throw error;
  }
  return async () => {
    await handle.close();
    await rm(path, { force: true });
  };
}

export function publishLockPath(home = homedir()) {
  return join(
    home,
    "Library",
    "Caches",
    "oskar-albers-monocode",
    "native-publish.lock",
  );
}

export function currentFeedAsset(release) {
  const asset = release?.assets.find(({ name }) => name === "latest.json");
  if (asset) return asset;
  if (release?.assets.some(({ name }) => /^latest-backup-.+\.json$/.test(name)))
    throw new Error(
      "A signed feed backup exists but latest.json is missing; recover the signed feed backup before publishing",
    );
  return undefined;
}

async function promptSigningPassword() {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error(
      "Signing requires an interactive terminal for the key passphrase",
    );
  process.stderr.write("Key passphrase (leave empty if unencrypted): ");
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  try {
    return await new Promise((resolvePromise, reject) => {
      const onData = (chunk) => {
        for (const char of chunk.toString("utf8")) {
          if (char === "\u0003") {
            cleanup();
            reject(new Error("Signing cancelled"));
          } else if (char === "\r" || char === "\n") {
            cleanup();
            process.stderr.write("\n");
            resolvePromise(value);
          } else if (char === "\u007f" || char === "\b") {
            value = value.slice(0, -1);
          }
          else value += char;
        }
      };
      const cleanup = () => stdin.off("data", onData);
      stdin.on("data", onData);
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
  }
}

export async function replaceFeedAsset({
  uploadTemporary,
  newAsset,
  currentAsset,
  renameAsset,
  deleteAsset,
  temporaryName,
  backupName,
}) {
  const stagedAsset = newAsset ?? (await uploadTemporary(temporaryName));
  if (currentAsset) {
    try {
      await renameAsset(currentAsset.id, backupName);
    } catch (error) {
      try {
        await renameAsset(currentAsset.id, "latest.json");
      } catch (rollbackError) {
        throw new Error(
          `Could not preserve the current signed feed (${error}); rollback failed (${rollbackError})`,
        );
      }
      await deleteAsset(stagedAsset.id).catch(() => {});
      throw error;
    }
  }
  try {
    await renameAsset(stagedAsset.id, "latest.json");
  } catch (error) {
    if (currentAsset) {
      try {
        await renameAsset(currentAsset.id, "latest.json");
      } catch (rollbackError) {
        throw new Error(
          `Could not switch the signed feed (${error}); previous feed remains at ${backupName} (${rollbackError})`,
        );
      }
    }
    await deleteAsset(stagedAsset.id).catch(() => {});
    throw error;
  }
  if (currentAsset) await deleteAsset(currentAsset.id);
}

export async function publishNativeAssets({
  version,
  currentVersion,
  replaceAssets = false,
  assetCollisions = [],
  readCurrentVersion,
  uploadPackages,
  uploadFeed,
  swapFeed,
}) {
  if (currentVersion) assertNewerVersion(version, currentVersion);
  if (!replaceAssets && assetCollisions.length)
    throw new Error(
      "Release assets already exist; pass --replace-assets to replace them",
    );
  await uploadPackages({ clobber: replaceAssets });
  const stagedFeed = await uploadFeed();
  const latestVersion = await readCurrentVersion();
  if (latestVersion !== currentVersion)
    throw new Error(
      "The signed feed changed during publish; refusing to replace it",
    );
  if (latestVersion) assertNewerVersion(version, latestVersion);
  await swapFeed(stagedFeed);
}

function withoutSigningSecrets(env) {
  const childEnv = { ...env };
  for (const name of signingVariables) delete childEnv[name];
  return childEnv;
}

export function run(command, args, env = process.env) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: withoutSigningSecrets(env),
    encoding: "utf8",
    stdio: "inherit",
  });
  if (result.error) throw new Error(`${command} could not start`);
  if (result.status !== 0)
    throw new Error(`${command} failed (${result.status})`);
}

function capture(command, args, env = process.env) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: withoutSigningSecrets(env),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0)
    throw new Error(
      `${command} failed (${result.status ?? "could not start"})`,
    );
  return result.stdout.trim();
}

function releaseInfo(tag) {
  const result = spawnSync(
    "gh",
    ["api", `repos/${repo}/releases/tags/${tag}`],
    {
      cwd: root,
      env: withoutSigningSecrets(process.env),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (result.status === 0) return JSON.parse(result.stdout);
  if (/HTTP 404|Not Found/i.test(result.stderr)) return null;
  throw new Error(`Could not inspect fork release ${tag}`);
}

async function currentFeedVersion(directory, env) {
  const release = releaseInfo(feedTag);
  const asset = currentFeedAsset(release);
  if (!asset) return null;
  const response = await fetch(asset.browser_download_url);
  if (!response.ok)
    throw new Error(
      `Could not download the current fork feed (${response.status})`,
    );
  const path = join(directory, "current-latest.json");
  await writeFile(path, new Uint8Array(await response.arrayBuffer()));
  const output = capture(
    "cargo",
    [
      "run",
      "--locked",
      "--manifest-path",
      manifestPath,
      "-p",
      "monocode-core",
      "--example",
      "verify_native_update",
      "--profile",
      "native-dev",
      "--",
      "--feed-only",
      path,
    ],
    env,
  );
  return output.split(/\s+/).at(-1);
}

function canRunIntel() {
  if (process.arch !== "arm64") return false;
  const result = spawnSync("/usr/bin/arch", ["-x86_64", "/usr/bin/true"], {
    stdio: "ignore",
  });
  return result.status === 0;
}

async function packageTarget(
  target,
  arch,
  directory,
  targetDirectory,
  version,
) {
  run(
    "cargo",
    [
      "build",
      "--locked",
      "--manifest-path",
      manifestPath,
      "-p",
      "monocode-gpui",
      "--target",
      target,
      "--release",
    ],
    process.env,
  );
  await packageNative({
    kind: "macos",
    binary: join(targetDirectory, target, "release", "monocode-gpui"),
    out: directory,
    version,
    arch,
  });
}

async function combineArtifacts(staging, architectures) {
  const combined = join(staging, "combined");
  await mkdir(combined, { recursive: true });
  const files = [];
  for (const { arch } of architectures) {
    const directory = join(staging, arch);
    const metadata = `artifacts-macos-${arch}.json`;
    const artifacts = JSON.parse(
      await readFile(join(directory, metadata), "utf8"),
    );
    for (const artifact of artifacts) {
      await cp(
        join(directory, artifact.filename),
        join(combined, artifact.filename),
      );
      files.push(artifact);
    }
    await writeFile(
      join(combined, metadata),
      JSON.stringify(artifacts, null, 2),
    );
  }
  return { combined, files };
}

function createRelease(tag, title, notes, prerelease, sha) {
  run("gh", [
    "release",
    "create",
    tag,
    "--repo",
    repo,
    "--target",
    sha,
    "--title",
    title,
    "--notes",
    notes,
    "--latest=false",
    ...(prerelease ? ["--prerelease"] : []),
  ]);
}

async function publish(env, replaceAssets) {
  const version = env.MONOCODE_NATIVE_VERSION;
  previewVersion(version);
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw new Error("Fork native releases require an Apple silicon Mac");
  if (!env.MONOCODE_NATIVE_SIGNING_KEY_FILE || !env.TAURI_UPDATER_PUBKEY)
    throw new Error(
      "Set MONOCODE_NATIVE_SIGNING_KEY_FILE and TAURI_UPDATER_PUBKEY in the local environment",
    );

  const privateKey = await readFile(
    env.MONOCODE_NATIVE_SIGNING_KEY_FILE,
    "utf8",
  );
  const signingEnv = {
    TAURI_SIGNING_PRIVATE_KEY: privateKey.trimEnd(),
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: await promptSigningPassword(),
  };
  const cleanEnv = withoutSigningSecrets(env);
  const releaseLock = await acquirePublishLock(publishLockPath());
  let staging;
  const buildKeys = [
    "MONOCODE_NATIVE_VERSION",
    "MONOCODE_NATIVE_APP_ID",
    "MONOCODE_NATIVE_CHANNEL",
    "MONOCODE_NATIVE_UPDATER_ENDPOINT",
    "MONOCODE_NATIVE_UPDATER_PUBKEY",
    "MONOCODE_NATIVE_SIGN_ALL_ARTIFACTS",
    "CARGO_BUILD_JOBS",
  ];
  const originalBuildEnv = Object.fromEntries(
    buildKeys.map((key) => [key, process.env[key]]),
  );
  try {
    staging = await mkdtemp(join(tmpdir(), "monocode-native-fork-"));
    const buildEnv = {
      ...cleanEnv,
      MONOCODE_NATIVE_VERSION: version,
      MONOCODE_NATIVE_APP_ID: appId,
      MONOCODE_NATIVE_CHANNEL: channel,
      MONOCODE_NATIVE_UPDATER_ENDPOINT: feedUrl,
      MONOCODE_NATIVE_UPDATER_PUBKEY: env.TAURI_UPDATER_PUBKEY,
      MONOCODE_NATIVE_SIGN_ALL_ARTIFACTS: "1",
      CARGO_BUILD_JOBS: env.CARGO_BUILD_JOBS || "2",
    };
    Object.assign(process.env, {
      MONOCODE_NATIVE_VERSION: version,
      MONOCODE_NATIVE_APP_ID: appId,
      MONOCODE_NATIVE_CHANNEL: channel,
      MONOCODE_NATIVE_UPDATER_ENDPOINT: feedUrl,
      MONOCODE_NATIVE_UPDATER_PUBKEY: env.TAURI_UPDATER_PUBKEY,
      MONOCODE_NATIVE_SIGN_ALL_ARTIFACTS: "1",
      CARGO_BUILD_JOBS: buildEnv.CARGO_BUILD_JOBS,
    });
    const startVersion = await currentFeedVersion(staging, buildEnv);
    if (startVersion) assertNewerVersion(version, startVersion);
    const metadata = JSON.parse(
      capture(
        "cargo",
        [
          "metadata",
          "--manifest-path",
          manifestPath,
          "--locked",
          "--no-deps",
          "--format-version",
          "1",
        ],
        buildEnv,
      ),
    );
    const targetDirectory = metadata.target_directory;
    const architectures = [{ target: "aarch64-apple-darwin", arch: "aarch64" }];
    await packageTarget(
      architectures[0].target,
      architectures[0].arch,
      join(staging, architectures[0].arch),
      targetDirectory,
      version,
    );
    if (canRunIntel()) {
      const intel = { target: "x86_64-apple-darwin", arch: "x86_64" };
      try {
        run("rustup", ["target", "add", intel.target], buildEnv);
        await packageTarget(
          intel.target,
          intel.arch,
          join(staging, intel.arch),
          targetDirectory,
          version,
        );
        architectures.push(intel);
      } catch {
        await rm(join(staging, intel.arch), { recursive: true, force: true });
        console.log(
          "Intel cross-build unavailable; publishing the arm64 package only.",
        );
      }
    }

    const targets = architectures
      .map(({ arch }) => `darwin-${arch}-app`)
      .join(",");
    const releaseEnv = { ...buildEnv, MONOCODE_NATIVE_TARGETS: targets };
    const { combined } = await combineArtifacts(staging, architectures);
    const tag = `native-fork-v${version}`;
    releaseEnv.NATIVE_RELEASE_ASSET_BASE_URL = `https://github.com/${repo}/releases/download/${tag}`;
    const files = await prepareNativeRelease(combined, {
      ...releaseEnv,
      ...signingEnv,
    });
    run(
      "cargo",
      [
        "run",
        "--locked",
        "--manifest-path",
        manifestPath,
        "-p",
        "monocode-core",
        "--example",
        "verify_native_update",
        "--profile",
        "native-dev",
        "--",
        combined,
      ],
      releaseEnv,
    );

    const versionRelease = releaseInfo(tag);
    const feedRelease = releaseInfo(feedTag);
    const uploadedNames = new Set(files);
    const assetCollisions = (versionRelease?.assets ?? [])
      .map(({ name }) => name)
      .filter((name) => uploadedNames.has(name));
    const latestVersion = await currentFeedVersion(staging, buildEnv);
    if (latestVersion) assertNewerVersion(version, latestVersion);
    const sha = capture("git", ["rev-parse", "HEAD"]);
    await publishNativeAssets({
      version,
      currentVersion: latestVersion,
      replaceAssets,
      assetCollisions,
      readCurrentVersion: () => currentFeedVersion(staging, buildEnv),
      uploadPackages: async ({ clobber }) => {
        if (!versionRelease)
          createRelease(
            tag,
            `Monocode Native Fork ${version}`,
            `Fork native update ${version}.`,
            true,
            sha,
          );
        const args = [
          "release",
          "upload",
          tag,
          ...files.map((file) => join(combined, file)),
          "--repo",
          repo,
        ];
        if (clobber) args.push("--clobber");
        run("gh", args);
      },
      uploadFeed: async () => {
        if (!feedRelease)
          createRelease(
            feedTag,
            "Monocode Native Fork Update Feed",
            "Mutable signed feed for the fork native app.",
            false,
            sha,
          );
        const temporaryName = `latest-${version}-${randomUUID()}.json`;
        const temporaryPath = join(combined, temporaryName);
        await copyFile(join(combined, "latest.json"), temporaryPath);
        run("gh", [
          "release",
          "upload",
          feedTag,
          temporaryPath,
          "--repo",
          repo,
        ]);
        return { name: temporaryName };
      },
      swapFeed: async ({ name }) => {
        const release = releaseInfo(feedTag);
        const currentAsset = release?.assets.find(
          ({ name: assetName }) => assetName === "latest.json",
        );
        const newAsset = release?.assets.find(
          ({ name: assetName }) => assetName === name,
        );
        if (!newAsset)
          throw new Error(
            "The staged signed feed asset is missing from GitHub Releases",
          );
        await replaceFeedAsset({
          newAsset,
          currentAsset,
          temporaryName: name,
          backupName: `latest-backup-${version}-${randomUUID()}.json`,
          renameAsset: async (id, assetName) =>
            run("gh", [
              "api",
              "--method",
              "PATCH",
              `repos/${repo}/releases/assets/${id}`,
              "-f",
              `name=${assetName}`,
            ]),
          deleteAsset: async (id) =>
            run("gh", [
              "api",
              "--method",
              "DELETE",
              `repos/${repo}/releases/assets/${id}`,
            ]),
        });
      },
    });
    console.log(`Published ${version} to ${repo}; feed updated at ${feedUrl}`);
  } finally {
    for (const [key, value] of Object.entries(originalBuildEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (staging) await rm(staging, { recursive: true, force: true });
    await releaseLock();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const args = process.argv.slice(2);
  const replaceAssets = args.includes("--replace-assets");
  if (args.some((arg) => arg !== "--replace-assets"))
    throw new Error("Usage: npm run native:publish [-- --replace-assets]");
  await publish(process.env, replaceAssets);
}
