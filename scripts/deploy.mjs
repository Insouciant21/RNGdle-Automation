import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { configPath, projectRoot, readConfig } from "./lib/deployment-config.mjs";

const argv = process.argv.slice(2).filter((arg) => arg !== "--");

const { values } = parseArgs({
  args: argv,
  options: {
    config: { type: "string" },
    "dry-run": { type: "boolean", default: false },
  },
});

const selected = values.config
  ? configPath({ RNGDLE_CONFIG: values.config })
  : configPath();
readConfig(selected);

const env = { ...process.env, RNGDLE_CONFIG: selected };
delete env.RNGDLE_CONFIG_JSON;
delete env.CLOUDFLARE_WRANGLER_CONFIG;

function run(args) {
  const result = spawnSync("pnpm", args, { cwd: projectRoot, env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

console.log(`Deployment config: ${selected}`);
// Always rebuild with this source config; never deploy a previous target's output.
run(["run", "build"]);
const output = resolve(projectRoot, "dist/server/wrangler.json");
const built = readConfig(output);
if (resolve(built.userConfigPath || "") !== selected) {
  throw new Error("Build output does not match the selected Wrangler config");
}
run(["exec", "wrangler", "deploy", "--config", output, ...(values["dry-run"] ? ["--dry-run"] : [])]);
