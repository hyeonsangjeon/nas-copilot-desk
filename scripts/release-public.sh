#!/usr/bin/env bash
set -euo pipefail

# Allowlist 1-commit squash exporter for NAS Copilot Desk.
#
# Produces a clean, history-free public release repository in --output <dir>
# containing ONLY explicitly allowlisted OSS files, validates the staged tree
# fail-closed via scripts/check-oss-hygiene.mjs, and initializes a fresh
# single-branch `main` Git repository with exactly one commit under a verified
# noreply Git identity.
#
# SAFETY INVARIANTS:
# - NEVER modifies the source repository or its Git history.
# - NEVER adds a Git remote, runs `git push`, or invokes `gh`.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

OUTPUT_DIR=""
FORCE=0
AUTHOR_NAME="NAS Copilot Desk Maintainers"
AUTHOR_EMAIL="maintainers@users.noreply.github.com"
COMMIT_MESSAGE="feat: initial open-source release of NAS Copilot Desk"

usage() {
  cat <<'EOF'
Usage: scripts/release-public.sh --output <dir> [options]

Creates a fresh 1-commit allowlisted open-source export of NAS Copilot Desk.

Required:
  --output <dir>             Destination directory for the clean public Git repo

Options:
  --force                    Overwrite destination directory if non-empty
  --author-name <name>       Commit author/committer name
                             (default: "NAS Copilot Desk Maintainers")
  --author-email <email>     Commit author/committer noreply email
                             (default: "maintainers@users.noreply.github.com")
  --commit-message <msg>     Initial squash commit message
                             (default: "feat: initial open-source release of NAS Copilot Desk")
  -h, --help                 Show this help message and exit
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --output)
      [[ $# -ge 2 ]] || { echo "Error: --output requires a value." >&2; exit 2; }
      OUTPUT_DIR="$2"
      shift 2
      ;;
    --output=*)
      OUTPUT_DIR="${1#--output=}"
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --author-name)
      [[ $# -ge 2 ]] || { echo "Error: --author-name requires a value." >&2; exit 2; }
      AUTHOR_NAME="$2"
      shift 2
      ;;
    --author-name=*)
      AUTHOR_NAME="${1#--author-name=}"
      shift
      ;;
    --author-email)
      [[ $# -ge 2 ]] || { echo "Error: --author-email requires a value." >&2; exit 2; }
      AUTHOR_EMAIL="$2"
      shift 2
      ;;
    --author-email=*)
      AUTHOR_EMAIL="${1#--author-email=}"
      shift
      ;;
    --commit-message)
      [[ $# -ge 2 ]] || { echo "Error: --commit-message requires a value." >&2; exit 2; }
      COMMIT_MESSAGE="$2"
      shift 2
      ;;
    --commit-message=*)
      COMMIT_MESSAGE="${1#--commit-message=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$OUTPUT_DIR" ]]; then
  echo "Error: --output <dir> is required." >&2
  usage >&2
  exit 2
fi

# Enforce noreply identity before staging anything.
AUTHOR_EMAIL_LOWER="$(printf '%s' "$AUTHOR_EMAIL" | tr '[:upper:]' '[:lower:]')"
if [[ "$AUTHOR_EMAIL_LOWER" != *noreply* || "$AUTHOR_EMAIL_LOWER" != *@* ]]; then
  echo "Error: --author-email must be a valid noreply email address (e.g. maintainers@users.noreply.github.com)." >&2
  exit 2
fi

if [[ -z "$AUTHOR_NAME" || -z "$COMMIT_MESSAGE" ]]; then
  echo "Error: --author-name and --commit-message must be non-empty." >&2
  exit 2
fi

command -v node >/dev/null 2>&1 || { echo "Error: node is required." >&2; exit 1; }
command -v git >/dev/null 2>&1 || { echo "Error: git is required." >&2; exit 1; }

# Resolve canonical target path safely even if OUTPUT_DIR does not yet exist.
resolve_output_path() {
  local raw="$1"
  local parent base
  parent="$(dirname "$raw")"
  base="$(basename "$raw")"
  if [[ "$raw" == "/" ]]; then
    printf '/'
    return
  fi
  if [[ -d "$raw" ]]; then
    (cd "$raw" && pwd)
    return
  fi
  mkdir -p "$parent"
  printf '%s/%s' "$(cd "$parent" && pwd)" "$base"
}

OUTPUT_ABS="$(resolve_output_path "$OUTPUT_DIR")"

# Guard against destructive --force targets.
if [[ "$OUTPUT_ABS" == "/" || "$OUTPUT_ABS" == "$HOME" || "$OUTPUT_ABS" == "$REPO_ROOT" || "$REPO_ROOT" == "$OUTPUT_ABS/"* || "$OUTPUT_ABS" == "$REPO_ROOT/.git"* ]]; then
  echo "Error: refusing unsafe --output path: $OUTPUT_ABS" >&2
  exit 2
fi

if [[ -e "$OUTPUT_ABS" ]]; then
  if [[ ! -d "$OUTPUT_ABS" ]]; then
    echo "Error: --output path exists and is not a directory: $OUTPUT_ABS" >&2
    exit 1
  fi
  if [[ -n "$(ls -A "$OUTPUT_ABS")" ]]; then
    if [[ "$FORCE" -ne 1 ]]; then
      echo "Error: destination directory is not empty: $OUTPUT_ABS (pass --force to overwrite)" >&2
      exit 1
    fi
    rm -rf "$OUTPUT_ABS"
  fi
fi

mkdir -p "$OUTPUT_ABS"

cleanup_on_failure() {
  local status=$?
  if [[ $status -ne 0 && -d "$OUTPUT_ABS" ]]; then
    rm -rf "$OUTPUT_ABS"
    echo "Aborted: removed unverified staging export at $OUTPUT_ABS" >&2
  fi
  exit "$status"
}
trap cleanup_on_failure EXIT

copy_allowlisted_file() {
  local rel="$1"
  local required="$2"
  local src="$REPO_ROOT/$rel"
  local dst="$OUTPUT_ABS/$rel"
  if [[ -f "$src" ]]; then
    mkdir -p "$(dirname "$dst")"
    cp -p "$src" "$dst"
  elif [[ "$required" == "required" ]]; then
    echo "Error: required allowlisted file is missing: $rel" >&2
    exit 1
  fi
}

copy_allowlisted_dir() {
  local rel="$1"
  local required="$2"
  local src_root="$REPO_ROOT/$rel"
  if [[ ! -d "$src_root" ]]; then
    if [[ "$required" == "required" ]]; then
      echo "Error: required allowlisted directory is missing: $rel" >&2
      exit 1
    fi
    return 0
  fi

  while IFS= read -r -d '' src_file; do
    local sub_rel="${src_file#"$REPO_ROOT"/}"
    local base lower_base
    base="$(basename "$src_file")"
    lower_base="$(printf '%s' "$base" | tr '[:upper:]' '[:lower:]')"

    # Explicitly exclude runtime/secret/media artifacts even inside allowlisted dirs.
    case "$lower_base" in
      .env.example) ;;
      .env|.env.*) continue ;;
      *.sqlite3|*.sqlite3-*|*.log|*.mp4|*.mov|*.webm|*.sock|.ds_store) continue ;;
    esac

    local dst_file="$OUTPUT_ABS/$sub_rel"
    mkdir -p "$(dirname "$dst_file")"
    cp -p "$src_file" "$dst_file"
  done < <(
    find "$src_root" \
      \( -type d \( -name .git -o -name node_modules -o -name dist -o -name .vite -o -name coverage -o -name test-results -o -name playwright-report \) -prune \) \
      -o \( -type f -print0 \)
  )
}

echo "Exporting audited OSS allowlist into $OUTPUT_ABS ..."

# 1. Explicit root manifests and OSS documents
REQUIRED_ROOT_FILES=(
  "package.json"
  "package-lock.json"
  "tsconfig.json"
  "tsconfig.base.json"
  ".gitignore"
  ".env.example"
  "README.md"
  "AGENTS.md"
)
OPTIONAL_ROOT_FILES=(
  ".dockerignore"
  "Dockerfile"
  "docker-compose.yml"
  "LICENSE"
  "README.ko.md"
  "CONTRIBUTING.md"
  "SECURITY.md"
)

for f in "${REQUIRED_ROOT_FILES[@]}"; do
  copy_allowlisted_file "$f" "required"
done
for f in "${OPTIONAL_ROOT_FILES[@]}"; do
  copy_allowlisted_file "$f" "optional"
done

# 2. Explicit allowlisted directories
copy_allowlisted_dir "apps" "required"
copy_allowlisted_dir "packages" "required"
copy_allowlisted_dir "deploy" "optional"
copy_allowlisted_dir ".github" "optional"

# 3. Explicit allowlisted scripts
copy_allowlisted_file "scripts/acp-smoke.ts" "required"
copy_allowlisted_file "scripts/check-oss-hygiene.mjs" "required"
copy_allowlisted_file "scripts/release-public.sh" "required"
chmod +x "$OUTPUT_ABS/scripts/check-oss-hygiene.mjs" "$OUTPUT_ABS/scripts/release-public.sh"

# 4. Explicit allowlisted docs (Markdown docs + verified non-m0 assets only)
if [[ -d "$REPO_ROOT/docs" ]]; then
  shopt -s nullglob
  for doc_md in "$REPO_ROOT"/docs/*.md; do
    copy_allowlisted_file "docs/$(basename "$doc_md")" "optional"
  done
  if [[ -f "$REPO_ROOT/docs/assets/mobile-approval-demo.gif" ]]; then
    copy_allowlisted_file "docs/assets/mobile-approval-demo.gif" "optional"
  fi
  if [[ -d "$REPO_ROOT/docs/assets" ]]; then
    for asset_png in "$REPO_ROOT"/docs/assets/*.png "$REPO_ROOT"/docs/assets/*.PNG; do
      asset_base="$(basename "$asset_png")"
      asset_lower="$(printf '%s' "$asset_base" | tr '[:upper:]' '[:lower:]')"
      # Explicitly exclude legacy M0 concept screenshots (contain internal paths + C2PA metadata).
      if [[ "$asset_lower" == m0-* ]]; then
        continue
      fi
      copy_allowlisted_file "docs/assets/$asset_base" "optional"
    done
  fi
  shopt -u nullglob
fi

# 5. Fail-closed OSS hygiene gate on the staged export
echo "Running fail-closed OSS hygiene verification ..."
node "$OUTPUT_ABS/scripts/check-oss-hygiene.mjs" --root "$OUTPUT_ABS"

# 6. Initialize brand-new single-branch `main` repo with exactly one noreply commit
echo "Initializing clean 1-commit Git repository ..."
git -C "$OUTPUT_ABS" init -q -b main
git -C "$OUTPUT_ABS" add -A

GIT_AUTHOR_NAME="$AUTHOR_NAME" \
GIT_AUTHOR_EMAIL="$AUTHOR_EMAIL" \
GIT_COMMITTER_NAME="$AUTHOR_NAME" \
GIT_COMMITTER_EMAIL="$AUTHOR_EMAIL" \
git -C "$OUTPUT_ABS" \
  -c user.name="$AUTHOR_NAME" \
  -c user.email="$AUTHOR_EMAIL" \
  -c commit.gpgsign=false \
  commit -q -m "$COMMIT_MESSAGE"

# 7. Post-commit integrity assertions
COMMIT_COUNT="$(git -C "$OUTPUT_ABS" rev-list --count HEAD)"
BRANCH_NAME="$(git -C "$OUTPUT_ABS" symbolic-ref --short HEAD)"
ACTUAL_AUTHOR_EMAIL="$(git -C "$OUTPUT_ABS" log -1 --format=%ae)"
ACTUAL_COMMITTER_EMAIL="$(git -C "$OUTPUT_ABS" log -1 --format=%ce)"
COMMIT_HASH="$(git -C "$OUTPUT_ABS" rev-parse --short HEAD)"
REMOTE_COUNT="$(git -C "$OUTPUT_ABS" remote | wc -l | tr -d ' ')"
FILE_COUNT="$(git -C "$OUTPUT_ABS" ls-files | wc -l | tr -d ' ')"

if [[ "$COMMIT_COUNT" != "1" ]]; then
  echo "Error: expected exactly 1 commit, got $COMMIT_COUNT." >&2
  exit 1
fi
if [[ "$BRANCH_NAME" != "main" ]]; then
  echo "Error: expected branch 'main', got '$BRANCH_NAME'." >&2
  exit 1
fi
if [[ "$(printf '%s' "$ACTUAL_AUTHOR_EMAIL" | tr '[:upper:]' '[:lower:]')" != *noreply* ]]; then
  echo "Error: commit author email does not contain noreply." >&2
  exit 1
fi
if [[ "$(printf '%s' "$ACTUAL_COMMITTER_EMAIL" | tr '[:upper:]' '[:lower:]')" != *noreply* ]]; then
  echo "Error: commit committer email does not contain noreply." >&2
  exit 1
fi
if [[ "$REMOTE_COUNT" != "0" ]]; then
  echo "Error: expected 0 configured remotes, got $REMOTE_COUNT." >&2
  exit 1
fi

trap - EXIT

cat <<EOF

Public release export succeeded!
  Directory:       $OUTPUT_ABS
  Branch:          $BRANCH_NAME
  Commit:          $COMMIT_HASH (count: $COMMIT_COUNT)
  Exported files:  $FILE_COUNT
  Author email:    $ACTUAL_AUTHOR_EMAIL
  Committer email: $ACTUAL_COMMITTER_EMAIL
  Remotes:         none (intentionally unconfigured)

Manual next steps for the operator:
  1. Inspect exported files and metadata:
       git -C "$OUTPUT_ABS" log --format=fuller --stat
       git -C "$OUTPUT_ABS" status
  2. Optionally verify install/tests/build in the exported directory:
       (cd "$OUTPUT_ABS" && npm ci && npm test && npm run typecheck && npm run build)
  3. Create a brand-new EMPTY public repository on GitHub (do NOT flip the private repo).
  4. Manually attach origin and push when ready:
       git -C "$OUTPUT_ABS" remote add origin <new-public-repo-url>
       git -C "$OUTPUT_ABS" push -u origin main
EOF
