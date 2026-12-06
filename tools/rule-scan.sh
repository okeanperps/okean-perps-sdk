#!/usr/bin/env bash
# Repository guard.
# Blocks commits and pushes that carry personal data, secrets, local paths,
# a non-UTC commit date, the wrong author identity, or any term on the
# private term list.
#
# Usage:
#   tools/rule-scan.sh staged            check the staged diff and local git setup
#   tools/rule-scan.sh message <file>    check a commit message file
#   tools/rule-scan.sh range <commits>   check commits (e.g. "base..head" or a sha list)
#
# The private term list is read from RULE_TERMS_FILE, or from
# .git/info/rule-terms when that variable is not set. It holds one
# case-insensitive extended regex per line; blank lines and lines starting
# with # are ignored. The list never lives in the repository.

set -uo pipefail

EXPECTED_NAME="okeanperps-dev"
EXPECTED_EMAIL="363467009+okeanperps-dev@users.noreply.github.com"

fail=0
report() {
  printf '  - %s\n' "$1" >&2
  fail=1
}

git_dir="$(git rev-parse --git-dir 2>/dev/null || echo .git)"
terms_file="${RULE_TERMS_FILE:-$git_dir/info/rule-terms}"

if [ ! -s "$terms_file" ]; then
  echo "Repository guard: private term list not found at $terms_file" >&2
  echo "Copy it in before committing (see the workspace setup notes)." >&2
  exit 1
fi

terms_regex="$(grep -v -e '^[[:space:]]*#' -e '^[[:space:]]*$' "$terms_file" | paste -sd '|' -)"

# Generic patterns that are safe to keep in a public file.
local_path_regex='[A-Za-z]:\\\\(Users|Documents and Settings)\\\\|/home/[A-Za-z0-9._-]+/|/Users/[A-Za-z0-9._-]+/'
dashes='-----'
private_key_regex="${dashes}BEGIN ([A-Z]+ )?PRIVATE KEY${dashes}"
token_regex='ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{36}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{32,}'
raw_key_regex='(private[_ ]?key|secret|mnemonic|seed)[^=:]{0,20}[=:][[:space:]]*["'\'']?(0x)?[0-9a-fA-F]{64}'
email_regex='[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}'
email_allow_regex='@users\.noreply\.github\.com|@example\.(com|org)'

check_text() {
  # $1 = label, stdin = text
  local label="$1" text
  text="$(cat)"
  [ -z "$text" ] && return 0
  local hits
  if [ -n "$terms_regex" ]; then
    hits="$(printf '%s\n' "$text" | grep -inE -e "$terms_regex" | head -n 5)"
    [ -n "$hits" ] && report "$label: private term found:
$hits"
  fi
  hits="$(printf '%s\n' "$text" | grep -nE -e "$local_path_regex" | head -n 5)"
  [ -n "$hits" ] && report "$label: local file path found:
$hits"
  hits="$(printf '%s\n' "$text" | grep -nE -e "$private_key_regex" -e "$token_regex" | head -n 5)"
  [ -n "$hits" ] && report "$label: key or token found"
  hits="$(printf '%s\n' "$text" | grep -inE -e "$raw_key_regex" | head -n 5)"
  [ -n "$hits" ] && report "$label: raw private key or seed found"
  hits="$(printf '%s\n' "$text" | grep -oE -e "$email_regex" | grep -vE -e "$email_allow_regex" | head -n 5)"
  [ -n "$hits" ] && report "$label: email address found: $(printf '%s' "$hits" | tr '\n' ' ')"
  return 0
}

check_paths() {
  # stdin = file paths
  local p
  while IFS= read -r p; do
    [ -z "$p" ] && continue
    case "$p" in
      .env.example|*/.env.example) ;;
      .env|.env.*|*/.env|*/.env.*) report "file path: environment file must not be committed: $p" ;;
    esac
    case "$p" in
      *.pem|*.key|*.p12|*.pfx|id_rsa*|id_ed25519*|*/id_rsa*|*/id_ed25519*) report "file path: key file must not be committed: $p" ;;
    esac
    if [ -n "$terms_regex" ] && printf '%s\n' "$p" | grep -iqE -e "$terms_regex"; then
      report "file path: private term in file name: $p"
    fi
  done
  return 0
}

check_identity() {
  # $1 = label, $2 = name, $3 = email
  [ "$2" = "$EXPECTED_NAME" ] || report "$1: name must be $EXPECTED_NAME (got: $2)"
  [ "$3" = "$EXPECTED_EMAIL" ] || report "$1: email must be the project no-reply address (got: $3)"
}

mode="${1:-}"
case "$mode" in
  staged)
    check_identity "git config" "$(git config user.name)" "$(git config user.email)"
    [ "$(git config --bool commit.gpgsign)" = "true" ] || report "git config: commit signing must be on (commit.gpgsign=true)"
    [ "$(date +%z)" = "+0000" ] || report "commit date: run git with TZ=UTC0 so the date is +0000"
    check_paths < <(git diff --cached --name-only --diff-filter=ACMR)
    check_text "staged changes" < <(git diff --cached -U0 --no-color --diff-filter=ACMR \
      | grep -E '^\+' | grep -vE '^\+\+\+ ' | sed 's/^+//')
    ;;
  message)
    msgfile="${2:?message file required}"
    check_text "commit message" < <(grep -v '^#' "$msgfile")
    subject="$(grep -v '^#' "$msgfile" | sed -n '1p')"
    if ! printf '%s' "$subject" | grep -qE '^(feat|fix|test|docs|chore|refactor|perf|ci|build|style)(\([a-z0-9-]+\))?: .+'; then
      report "commit message: subject must look like 'feat(scope): what it does'"
    fi
    ;;
  range)
    shift
    commits="$(git rev-list --reverse "$@" 2>/dev/null)"
    for c in $commits; do
      short="$(git rev-parse --short "$c")"
      check_identity "commit $short author" "$(git log -1 --format=%an "$c")" "$(git log -1 --format=%ae "$c")"
      check_identity "commit $short committer" "$(git log -1 --format=%cn "$c")" "$(git log -1 --format=%ce "$c")"
      raw="$(git cat-file commit "$c")"
      printf '%s\n' "$raw" | grep -qE '^author .* [+-][0-9]{4}$' && \
        ! printf '%s\n' "$raw" | grep -qE '^author .* \+0000$' && report "commit $short: author date is not +0000"
      printf '%s\n' "$raw" | grep -qE '^committer .* \+0000$' || report "commit $short: committer date is not +0000"
      printf '%s\n' "$raw" | grep -q '^gpgsig' || report "commit $short: not signed"
      check_text "commit $short message" < <(git log -1 --format=%B "$c")
      check_paths < <(git diff-tree --no-commit-id --name-only -r --root --diff-filter=ACMR "$c")
      check_text "commit $short changes" < <(git show --format= -U0 --no-color --diff-filter=ACMR "$c" \
        | grep -E '^\+' | grep -vE '^\+\+\+ ' | sed 's/^+//')
    done
    ;;
  *)
    echo "usage: tools/rule-scan.sh staged | message <file> | range <commits>" >&2
    exit 2
    ;;
esac

if [ "$fail" -ne 0 ]; then
  echo "Repository guard: blocked. Fix the content above; do not skip the check." >&2
  exit 1
fi
exit 0
