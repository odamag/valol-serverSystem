import fs from "node:fs";
import path from "node:path";

const PROTECTED_BASENAMES = new Set([
  "config.php",
  "site_config.php",
  "discord_config.php",
  "setup_palworld.bash",
  "setup.bash",
  "generate_hash.php",
  ".env",
]);

const ALLOWED_ENV_EXAMPLES = new Set([".env.example", ".env.sample"]);

const COMMAND_PATTERNS = [
  { label: "aws.phar", regex: /(?:^|[\s"'`\\/;=])aws\.phar(?=$|[\s"'`;|&>])/i },
  { label: "/etc/serversystem/*", regex: /\/etc\/serversystem(?:\/|$|[\s"'`;|&>])/i },
  { label: "config.php", regex: /(?:^|[\s"'`\\/;=])config\.php(?!\.example\b)(?=$|[\s"'`;|&>])/i },
  { label: "site_config.php", regex: /(?:^|[\s"'`\\/;=])site_config\.php(?=$|[\s"'`;|&>])/i },
  { label: "discord_config.php", regex: /(?:^|[\s"'`\\/;=])discord_config\.php(?=$|[\s"'`;|&>])/i },
  { label: "setup_palworld.bash", regex: /(?:^|[\s"'`\\/;=])setup_palworld\.bash(?=$|[\s"'`;|&>])/i },
  { label: "setup.bash", regex: /(?:^|[\s"'`\\/;=])setup\.bash(?=$|[\s"'`;|&>])/i },
  { label: "generate_hash.php", regex: /(?:^|[\s"'`\\/;=])generate_hash\.php(?=$|[\s"'`;|&>])/i },
  { label: ".env", regex: /(?:^|[\s"'`\\/;=])\.env(?:\.(?!example\b|sample\b)[a-z0-9._-]+)?(?=$|[\s"'`;|&>])/i },
];

function deny(reason) {
  process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\n");
}

function allow() {
  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
}

function checkFilePath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    return null;
  }
  const normalized = rawPath.replaceAll("\\", "/").toLowerCase();
  const base = path.posix.basename(normalized);

  if (base === "config.php.example" || ALLOWED_ENV_EXAMPLES.has(base)) {
    return null;
  }
  if (normalized.includes("/etc/serversystem/") || normalized.endsWith("/etc/serversystem")) {
    return `/etc/serversystem/* (${rawPath})`;
  }
  if (PROTECTED_BASENAMES.has(base)) {
    return `${base} (${rawPath})`;
  }
  if (base.startsWith(".env.")) {
    return `${base} (${rawPath})`;
  }
  return null;
}

function checkCommandLine(rawCmd) {
  if (typeof rawCmd !== "string" || rawCmd.trim() === "") {
    return null;
  }
  for (const { label, regex } of COMMAND_PATTERNS) {
    if (regex.test(rawCmd)) {
      return label;
    }
  }
  return null;
}

function main() {
  let payload;
  try {
    const stdinText = fs.readFileSync(0, "utf8");
    payload = JSON.parse(stdinText);
  } catch {
    deny("機密保護フックの入力 JSON を解析できませんでした。");
    return;
  }

  const toolName = payload?.toolCall?.name ?? "";
  const args = payload?.toolCall?.args ?? {};

  if (toolName === "read_file" || toolName === "edit_file" || toolName === "write_file") {
    const hit = checkFilePath(args.Path ?? args.path);
    if (hit) {
      deny(`機密保護ルールによりブロックされました: ${hit}`);
      return;
    }
  } else if (toolName === "run_command") {
    const hit = checkCommandLine(args.CommandLine ?? args.commandLine);
    if (hit) {
      deny(`機密保護ルールによりブロックされました: ${hit}`);
      return;
    }
  }

  allow();
}

main();
