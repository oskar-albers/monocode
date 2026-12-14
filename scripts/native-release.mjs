import { spawn } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { previewVersion } from "./package-native.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const signerHelper = fileURLToPath(
  new URL("./sign-native-artifact.mjs", import.meta.url),
);

export const nativeTargets = [
  "darwin-aarch64-app",
  "darwin-x86_64-app",
  "windows-x86_64-nsis",
  "linux-x86_64-appimage",
  "linux-x86_64-deb",
  "linux-x86_64-rpm",
];

export function runSigningCommand(command, args, env) {
  const safeEnv = { ...env };
  delete safeEnv.TAURI_SIGNING_PRIVATE_KEY;
  delete safeEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
  delete safeEnv.NODE_DEBUG;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [signerHelper, command, ...args], {
      cwd: root,
      env: safeEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (status) =>
      resolve({
        status: status ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      }),
    );
    child.stdin.end(
      JSON.stringify({
        TAURI_SIGNING_PRIVATE_KEY: env.TAURI_SIGNING_PRIVATE_KEY,
        TAURI_SIGNING_PRIVATE_KEY_PASSWORD:
          env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD,
      }),
    );
  });
}

export function nativeManifest({
  version,
  baseUrl,
  assetBaseUrl,
  artifacts,
  targets = nativeTargets,
  appId = "dev.usemono.gpui",
  channel = "native-preview",
  notes = "",
}) {
  previewVersion(version);
  const assetBase = assetBaseUrl ? new URL(assetBaseUrl) : null;
  if (
    assetBase &&
    (assetBase.protocol !== "https:" ||
      assetBase.username ||
      assetBase.password ||
      assetBase.search ||
      assetBase.hash)
  )
    throw new Error(
      "The native asset base must be an HTTPS URL without credentials, query or fragment",
    );
  const base = assetBase ? null : new URL(baseUrl);
  if (
    base &&
    (base.protocol !== "https:" ||
      base.username ||
      base.password ||
      base.search ||
      base.hash)
  )
    throw new Error(
      "The native download base must be an HTTPS URL without credentials, query or fragment",
    );
  const platforms = {};
  for (const artifact of artifacts) {
    if (
      basename(artifact.filename) !== artifact.filename ||
      artifact.filename.includes("\\")
    )
      throw new Error("An artifact must be a plain filename");
    if (!artifact.target) continue;
    if (!targets.includes(artifact.target) || platforms[artifact.target])
      throw new Error(
        `Duplicate or unexpected native target: ${artifact.target}`,
      );
    if (!artifact.signature?.trim())
      throw new Error(`Missing signature for ${artifact.target}`);
    platforms[artifact.target] = {
      url: assetBase
        ? `${assetBase.href.replace(/\/$/, "")}/${encodeURIComponent(artifact.filename)}`
        : `${base.href.replace(/\/$/, "")}/native-preview/${version}/${encodeURIComponent(artifact.filename)}`,
      signature: artifact.signature.trim(),
    };
  }
  for (const target of targets)
    if (!platforms[target])
      throw new Error(`Missing native package: ${target}`);
  return {
    app_id: appId,
    channel,
    version,
    notes,
    platforms,
  };
}

export async function prepareNativeRelease(directory, env = process.env) {
  const version = env.MONOCODE_NATIVE_VERSION;
  previewVersion(version);
  if (!env.TAURI_SIGNING_PRIVATE_KEY || !env.TAURI_UPDATER_PUBKEY)
    throw new Error(
      "The existing Tauri signing key and public key are required",
    );
  directory = resolve(directory);
  const records = [];
  const files = [];
  const signAll = env.MONOCODE_NATIVE_SIGN_ALL_ARTIFACTS === "1";
  const sign = async (filename) => {
    const result = await runSigningCommand(
      process.execPath,
      ["node_modules/@tauri-apps/cli/tauri.js", "signer", "sign", filename],
      { ...env, CI: "true" },
    );
    if (result.error || result.status !== 0)
      throw new Error(`Could not sign ${basename(filename)}`);
    return (await readFile(`${filename}.sig`, "utf8")).trim();
  };
  for (const metadata of (await readdir(directory)).filter((name) =>
    /^artifacts-.*\.json$/.test(name),
  )) {
    for (const record of JSON.parse(
      await readFile(join(directory, metadata), "utf8"),
    )) {
      if (
        basename(record.filename) !== record.filename ||
        record.filename.includes("\\")
      )
        throw new Error("Invalid artifact filename");
      if (files.includes(record.filename))
        throw new Error(`Duplicate native artifact: ${record.filename}`);
      const path = join(directory, record.filename);
      files.push(record.filename);
      if (record.target || signAll) {
        record.signature = await sign(path);
        files.push(`${record.filename}.sig`);
      }
      records.push(record);
    }
  }
  const manifest = nativeManifest({
    version,
    baseUrl: env.R2_PUBLIC_BASE_URL,
    assetBaseUrl: env.NATIVE_RELEASE_ASSET_BASE_URL,
    targets: (env.MONOCODE_NATIVE_TARGETS || nativeTargets.join(","))
      .split(",")
      .map((target) => target.trim())
      .filter(Boolean),
    appId: env.MONOCODE_NATIVE_APP_ID || "dev.usemono.gpui",
    channel: env.MONOCODE_NATIVE_CHANNEL || "native-preview",
    artifacts: records,
    notes:
      env.NATIVE_RELEASE_NOTES ||
      (await readFile("docs/native/preview-release-notes.md", "utf8")),
  });
  const payload = Buffer.from(JSON.stringify(manifest));
  const payloadPath = join(directory, "native-manifest.payload");
  await writeFile(payloadPath, payload);
  const signature = await sign(payloadPath);
  await writeFile(
    join(directory, "latest.json"),
    JSON.stringify({ payload: payload.toString("base64"), signature }),
  );
  await writeFile(join(directory, "release-files.json"), JSON.stringify(files));
  return files;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  await prepareNativeRelease(process.argv[2]);
}
