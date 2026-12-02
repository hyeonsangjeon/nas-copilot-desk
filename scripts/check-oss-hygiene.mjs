#!/usr/bin/env node
/**
 * Zero-dependency CI and pre-release OSS hygiene checker for NAS Copilot Desk.
 *
 * Scans an allowlisted/exportable directory tree (default: process.cwd(), or
 * `--root <dir>`) and fails closed with strictly redacted diagnostics if any
 * internal branding, cross-provider ToS-risk bridge identifier, credential,
 * populated .env file, real Tailscale domain, personal email, or forbidden
 * media artifact is detected.
 */

import fs from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".vite", "coverage"]);
const MAX_GIF_BYTES = 2 * 1024 * 1024;
const FORBIDDEN_VIDEO_EXTS = new Set([".mp4", ".mov", ".webm"]);
const BINARY_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".avif",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".wasm",
  ".node",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".mp4",
  ".mov",
  ".webm",
]);

function j(...parts) {
  return parts.join("");
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Construct sensitive patterns from segments so this script can cleanly scan itself.
const INTERNAL_RULES = [
  { id: "internal-branding", label: "internal NAS codename", regex: new RegExp(escapeRegex(j("xeno", "logy")), "i") },
  { id: "internal-branding", label: "internal container name", regex: new RegExp(escapeRegex(j("agent", "box")), "i") },
  { id: "internal-branding", label: "personal workstation name", regex: new RegExp(j("mac", "\\s+", "mini"), "i") },
  { id: "internal-branding", label: "personal workstation name", regex: new RegExp(escapeRegex(j("mac", "mini")), "i") },
  { id: "internal-path", label: "internal workspace path", regex: new RegExp(escapeRegex(j("/", "ai-", "work", "/")), "i") },
  {
    id: "private-repo-ref",
    label: "private repository reference",
    regex: new RegExp(escapeRegex(j("hyeonsang", "jeon/", "py", "veil")), "i"),
  },
  { id: "private-repo-ref", label: "private repository name", regex: new RegExp(escapeRegex(j("py", "veil")), "i") },
  { id: "host-path", label: "macOS user home path", regex: new RegExp(escapeRegex(j("/", "Users", "/")), "i") },
  { id: "host-path", label: "macOS mounted volume path", regex: new RegExp(escapeRegex(j("/", "Volumes", "/")), "i") },
  { id: "host-path", label: "container home path", regex: new RegExp(escapeRegex(j("/", "home", "/", "dev", "/")), "i") },
];

const BRIDGE_RULES = [
  {
    id: "tos-bridge-symbol",
    label: "forbidden bridge module name",
    regex: new RegExp(escapeRegex(j("copilot-", "claude-", "bridge")), "i"),
  },
  {
    id: "tos-bridge-symbol",
    label: "forbidden bridge factory",
    regex: new RegExp(escapeRegex(j("createCopilot", "ClaudeBridge")), "i"),
  },
  {
    id: "tos-bridge-symbol",
    label: "forbidden bridge env helper",
    regex: new RegExp(escapeRegex(j("claudeCopilot", "Environment")), "i"),
  },
  {
    id: "tos-bridge-symbol",
    label: "forbidden cross-provider billing phrasing",
    regex: new RegExp(escapeRegex(j("copilot-", "backed")), "i"),
  },
  {
    id: "tos-bridge-symbol",
    label: "forbidden Copilot provider endpoint RPC",
    regex: new RegExp(escapeRegex(j("provider.", "getEndpoint")), "i"),
  },
  {
    id: "tos-bridge-symbol",
    label: "forbidden Copilot provider endpoint env flag",
    regex: new RegExp(escapeRegex(j("COPILOT_ALLOW_", "GET_PROVIDER_ENDPOINT")), "i"),
  },
];

const PREVIEW_MODEL_RULES = [
  {
    id: "preview-model-codename",
    label: "internal preview GPT codename",
    regex: new RegExp(j("\\bgpt-", "5\\.6-", "(?:sol|terra|luna)\\b"), "i"),
  },
  {
    id: "preview-model-codename",
    label: "unreleased GPT minor version",
    regex: new RegExp(j("\\bgpt[- ]", "5\\.[3456]\\b"), "i"),
  },
  {
    id: "preview-model-codename",
    label: "internal MAI preview model codename",
    regex: new RegExp(j("\\bmai[- ]", "code\\b"), "i"),
  },
  {
    id: "preview-model-codename",
    label: "unreleased Claude 5 preview model codename",
    regex: new RegExp(j("\\bclaude[- ]", "(?:opus|sonnet)[- ]", "5(?:\\.\\d+)?\\b"), "i"),
  },
  {
    id: "preview-model-codename",
    label: "unreleased Claude 4.x preview model codename",
    regex: new RegExp(j("\\bclaude[- ]", "(?:opus[- ]4[.-][678]|sonnet[- ]4[.-]6)\\b"), "i"),
  },
  {
    id: "preview-model-codename",
    label: "internal Gemini preview model codename",
    regex: new RegExp(j("\\bgemini[- ]", "3\\.[15]\\b"), "i"),
  },
  {
    id: "preview-model-codename",
    label: "preview placeholder model codename",
    regex: new RegExp(j("\\bgpt[- ]next[- ]preview\\b"), "i"),
  },
];

const SYNTHETIC_REDACTION_TEST_TOKEN = j("ghp_", "1234567890", "1234567890", "1234");

const SECRET_RULES = [
  {
    id: "secret-github-pat",
    label: "GitHub classic personal access token",
    regex: new RegExp(j("\\b", "ghp", "_[A-Za-z0-9]{20,}"), "g"),
    isAllowedFixture(relPath, matchText) {
      return relPath.endsWith(".test.ts") && matchText === SYNTHETIC_REDACTION_TEST_TOKEN;
    },
  },
  {
    id: "secret-github-fine-grained-pat",
    label: "GitHub fine-grained personal access token",
    regex: new RegExp(j("\\b", "github_pat", "_[A-Za-z0-9_]{20,}"), "g"),
  },
  {
    id: "secret-anthropic-key",
    label: "Anthropic API key",
    regex: new RegExp(j("\\b", "sk-", "ant-", "[A-Za-z0-9_-]{20,}"), "g"),
  },
  {
    id: "secret-openai-key",
    label: "OpenAI project API key",
    regex: new RegExp(j("\\b", "sk-", "proj-", "[A-Za-z0-9_-]{20,}"), "g"),
  },
  {
    id: "secret-private-key",
    label: "PEM private key header",
    regex: new RegExp(j("-----BEGIN ", "(?:RSA |EC |OPENSSH )?", "PRIVATE ", "KEY-----"), "g"),
  },
];

const TS_NET_SUFFIX = j(".", "ts", ".", "net");
const TS_NET_REGEX = new RegExp(j("(?:[A-Za-z0-9_<>-]+\\.)+", "ts", "\\.", "net", "\\b"), "gi");
const ALLOWED_TS_NET_PLACEHOLDERS = new Set([
  j("your-device.your-tailnet", TS_NET_SUFFIX),
  j("your-nas.your-tailnet", TS_NET_SUFFIX),
  j("your-host.your-tailnet", TS_NET_SUFFIX),
  j("example", TS_NET_SUFFIX),
  j("example.your-tailnet", TS_NET_SUFFIX),
  j("example.tailnet", TS_NET_SUFFIX),
  j("host.tailnet", TS_NET_SUFFIX),
  j("device.tailnet", TS_NET_SUFFIX),
  j("nas.tailnet", TS_NET_SUFFIX),
  j("desk.tailnet", TS_NET_SUFFIX),
  j("<your-magicdns-name>", TS_NET_SUFFIX),
  j("<magicdns-host>", TS_NET_SUFFIX),
]);

const PERSONAL_EMAIL_DOMAINS = [
  j("gmail", ".com"),
  j("naver", ".com"),
  j("kakao", ".com"),
  j("daum", ".net"),
  j("icloud", ".com"),
  j("outlook", ".com"),
  j("hotmail", ".com"),
  j("yahoo", ".com"),
  j("proton", ".me"),
  j("protonmail", ".com"),
];
const PERSONAL_EMAIL_REGEX = new RegExp(
  `[A-Za-z0-9._%+-]+@(${PERSONAL_EMAIL_DOMAINS.map(escapeRegex).join("|")})\\b`,
  "gi",
);

function printUsage() {
  console.log(`Usage: node scripts/check-oss-hygiene.mjs [--root <dir>] [--help]

Validates a directory tree for open-source release hygiene with redacted output.

Options:
  --root <dir>   Target root directory to scan (default: current working directory)
  -h, --help     Show this help text and exit`);
}

function parseArgs(argv) {
  let rootDir = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printUsage();
      process.exit(0);
    }
    if (arg === "--root") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        console.error("Error: --root requires a directory path.");
        process.exit(2);
      }
      rootDir = path.resolve(value);
      i += 1;
      continue;
    }
    if (arg.startsWith("--root=")) {
      const value = arg.slice("--root=".length);
      if (!value) {
        console.error("Error: --root requires a non-empty directory path.");
        process.exit(2);
      }
      rootDir = path.resolve(value);
      continue;
    }
    console.error(`Error: unknown argument "${arg}". Run with --help for usage.`);
    process.exit(2);
  }
  return { rootDir };
}

function isBinaryBuffer(buffer) {
  const sampleLen = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function walkFiles(rootDir, currentDir, results) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(rootDir, path.join(currentDir, entry.name), results);
      continue;
    }
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile()) {
      // Git worktrees use a `.git` file pointing to the main repo gitdir.
      if (entry.name === ".git") continue;
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootDir, fullPath).split(path.sep).join("/");
      results.push({ fullPath, relPath, name: entry.name });
    }
  }
}

function scanFile(file, violations) {
  const { fullPath, relPath, name } = file;
  const lowerName = name.toLowerCase();
  const ext = path.extname(lowerName);

  // 1. Populated .env* files (only .env.example is permitted)
  if (/^\.env(\..+)?$/i.test(name) && lowerName !== ".env.example") {
    violations.push({
      rule: "forbidden-env-file",
      location: relPath,
      detail: "Populated environment file is forbidden in OSS tree (only .env.example is allowed).",
    });
    return;
  }

  // 2. Forbidden video formats
  if (FORBIDDEN_VIDEO_EXTS.has(ext)) {
    violations.push({
      rule: "forbidden-media-video",
      location: relPath,
      detail: `Forbidden video artifact (${ext}) must not be committed to OSS tree.`,
    });
    return;
  }

  // 3. Oversized GIFs (> 2 MiB)
  if (ext === ".gif") {
    const stat = fs.statSync(fullPath);
    if (stat.size > MAX_GIF_BYTES) {
      violations.push({
        rule: "oversized-gif",
        location: relPath,
        detail: `GIF exceeds 2 MiB limit (${stat.size} bytes > ${MAX_GIF_BYTES} bytes).`,
      });
    }
    return;
  }

  if (BINARY_EXTS.has(ext)) return;

  const raw = fs.readFileSync(fullPath);
  if (isBinaryBuffer(raw)) return;

  const text = raw.toString("utf8");
  const lines = text.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const line = lines[idx];
    const loc = `${relPath}:${lineNo}`;

    // 4. Internal/personal strings and host paths
    for (const rule of INTERNAL_RULES) {
      if (rule.regex.test(line)) {
        violations.push({
          rule: rule.id,
          location: loc,
          detail: `Detected forbidden ${rule.label} [REDACTED].`,
        });
      }
    }

    // 5. ToS-risk bridge identifiers
    for (const rule of BRIDGE_RULES) {
      if (rule.regex.test(line)) {
        violations.push({
          rule: rule.id,
          location: loc,
          detail: `Detected ${rule.label} [REDACTED].`,
        });
      }
    }

    // 5b. Internal/preview model codenames
    for (const rule of PREVIEW_MODEL_RULES) {
      if (rule.regex.test(line)) {
        violations.push({
          rule: rule.id,
          location: loc,
          detail: `Detected forbidden ${rule.label} [REDACTED].`,
        });
      }
    }

    // 6. Secret & credential patterns (strictly redacted)
    for (const rule of SECRET_RULES) {
      rule.regex.lastIndex = 0;
      let match;
      while ((match = rule.regex.exec(line)) !== null) {
        const matched = match[0];
        if (rule.isAllowedFixture && rule.isAllowedFixture(relPath, matched)) {
          continue;
        }
        violations.push({
          rule: rule.id,
          location: loc,
          detail: `Detected potential ${rule.label} ([REDACTED], len=${matched.length}).`,
        });
      }
    }

    // 7. Non-placeholder Tailscale .ts.net domains (strictly redacted)
    TS_NET_REGEX.lastIndex = 0;
    let tsMatch;
    while ((tsMatch = TS_NET_REGEX.exec(line)) !== null) {
      const host = tsMatch[0].toLowerCase();
      if (!ALLOWED_TS_NET_PLACEHOLDERS.has(host)) {
        violations.push({
          rule: "forbidden-tailscale-domain",
          location: loc,
          detail: `Detected non-placeholder Tailscale domain ([REDACTED]${TS_NET_SUFFIX}).`,
        });
      }
    }

    // 8. Personal email domains (strictly redacted)
    PERSONAL_EMAIL_REGEX.lastIndex = 0;
    let emailMatch;
    while ((emailMatch = PERSONAL_EMAIL_REGEX.exec(line)) !== null) {
      const domain = emailMatch[1].toLowerCase();
      violations.push({
        rule: "forbidden-personal-email",
        location: loc,
        detail: `Detected personal email address ([REDACTED]@${domain}).`,
      });
    }
  }
}

function main() {
  const { rootDir } = parseArgs(process.argv.slice(2));

  let stat;
  try {
    stat = fs.statSync(rootDir);
  } catch {
    console.error(`Error: target root does not exist: ${rootDir}`);
    process.exit(2);
  }
  if (!stat.isDirectory()) {
    console.error(`Error: target root is not a directory: ${rootDir}`);
    process.exit(2);
  }

  const files = [];
  walkFiles(rootDir, rootDir, files);

  const violations = [];
  for (const file of files) {
    scanFile(file, violations);
  }

  if (violations.length > 0) {
    console.error(`OSS hygiene check FAILED: ${violations.length} violation(s) across ${files.length} file(s):`);
    for (const v of violations) {
      console.error(`  - [${v.rule}] ${v.location}: ${v.detail}`);
    }
    process.exit(1);
  }

  console.log(`OSS hygiene check PASSED (${files.length} file(s) scanned, 0 violations).`);
}

main();
