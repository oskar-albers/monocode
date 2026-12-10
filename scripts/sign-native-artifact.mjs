import { spawnSync } from "node:child_process";

const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error("Missing signing command");

let input = "";
for await (const chunk of process.stdin) input += chunk;
const secrets = JSON.parse(input);
const env = { ...process.env, ...secrets };
delete env.NODE_DEBUG;
const result = spawnSync(command, args, {
  cwd: process.cwd(),
  env,
  stdio: "ignore",
});
if (result.error || result.status !== 0) process.exit(result.status ?? 1);
