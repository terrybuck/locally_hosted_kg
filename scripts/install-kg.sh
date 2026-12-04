#!/usr/bin/env bash
set -euo pipefail

KG_URL="${KG_URL:-http://127.0.0.1:8787}"
KG_BIN_DIR="${KG_BIN_DIR:-$HOME/.local/bin}"
KG_REPO="${KG_REPO:-terrybuck/locally_hosted_kg}"
KG_BRANCH="${KG_BRANCH:-main}"
KG_SKILL_DIR="${KG_SKILL_DIR:-$HOME/.gemini/antigravity/skills/knowledge-graph-cli}"
KG_WAIT_SECONDS="${KG_WAIT_SECONDS:-0}"
KG_SKIP_SKILL="${KG_SKIP_SKILL:-0}"
UNINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --wait)
      if [ $# -lt 2 ]; then
        echo "[install-kg] --wait requires a number of seconds" >&2
        exit 2
      fi
      KG_WAIT_SECONDS="$2"
      shift 2
      ;;
    --skip-skill)
      KG_SKIP_SKILL=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h|--help)
      echo "Usage: bash scripts/install-kg.sh [--wait <seconds>] [--skip-skill] [--uninstall]"
      exit 0
      ;;
    *)
      echo "[install-kg] Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

case "${KG_WAIT_SECONDS}" in
  ''|*[!0-9]*)
    echo "[install-kg] --wait / KG_WAIT_SECONDS must be a non-negative integer (got '${KG_WAIT_SECONDS}')" >&2
    exit 2
    ;;
esac

TARGET="${KG_BIN_DIR}/kg"
TARGET_SKILL="${KG_SKILL_DIR}/SKILL.md"
SCRIPT_PATH="${BASH_SOURCE[0]:-$0}"
LOCAL_BUNDLE=""
LOCAL_SKILL=""
if [ -n "${SCRIPT_PATH}" ] && [ -f "${SCRIPT_PATH}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${SCRIPT_PATH}")" && pwd)"
  LOCAL_BUNDLE="${SCRIPT_DIR}/../packages/kg-cli/dist/kg.mjs"
  LOCAL_SKILL="${SCRIPT_DIR}/../skills/knowledge-graph-cli/SKILL.md"
fi

if [ "${UNINSTALL}" -eq 1 ]; then
  if [ -f "${TARGET}" ]; then
    rm -f "${TARGET}"
    echo "[install-kg] Removed ${TARGET}"
  fi
  if [ "${KG_SKIP_SKILL}" != "1" ] && [ -f "${TARGET_SKILL}" ]; then
    rm -f "${TARGET_SKILL}"
    echo "[install-kg] Removed ${TARGET_SKILL}"
    rmdir "${KG_SKILL_DIR}" 2>/dev/null || true
  fi
  echo "[install-kg] Uninstall complete."
  exit 0
fi

TMP_FILES=()
cleanup() {
  if [ "${#TMP_FILES[@]}" -gt 0 ]; then
    for p in "${TMP_FILES[@]}"; do
      if [ -n "${p}" ]; then
        rm -rf "${p}"
      fi
    done
  fi
  return 0
}
trap cleanup EXIT

is_valid_skill_file() {
  local file="$1"
  [ -s "${file}" ] || return 1
  local first_line=""
  IFS= read -r first_line < "${file}" || true
  first_line="${first_line%$'\r'}"
  [ "${first_line}" = "---" ]
}

install_global_skill() {
  if [ "${KG_SKIP_SKILL}" = "1" ]; then
    return
  fi

  local tmp_skill
  tmp_skill="$(mktemp)"
  TMP_FILES+=("${tmp_skill}")
  local skill_source=""

  if [ -n "${LOCAL_SKILL}" ] && [ -f "${LOCAL_SKILL}" ] && is_valid_skill_file "${LOCAL_SKILL}"; then
    cp "${LOCAL_SKILL}" "${tmp_skill}"
    skill_source="${LOCAL_SKILL}"
  fi

  if [ -z "${skill_source}" ] && command -v curl >/dev/null 2>&1; then
    local raw_skill_url="https://raw.githubusercontent.com/${KG_REPO}/${KG_BRANCH}/skills/knowledge-graph-cli/SKILL.md"
    if curl -fsSL --max-time 10 "${raw_skill_url}" -o "${tmp_skill}" 2>/dev/null && is_valid_skill_file "${tmp_skill}"; then
      skill_source="${raw_skill_url}"
    else
      rm -f "${tmp_skill}"
    fi
  fi

  if [ -z "${skill_source}" ] && command -v gh >/dev/null 2>&1; then
    if gh api "repos/${KG_REPO}/contents/skills/knowledge-graph-cli/SKILL.md?ref=${KG_BRANCH}" -H "Accept:application/vnd.github.raw" >"${tmp_skill}" 2>/dev/null && is_valid_skill_file "${tmp_skill}"; then
      skill_source="github:${KG_REPO}"
    else
      rm -f "${tmp_skill}"
    fi
  fi

  if [ -z "${skill_source}" ]; then
    echo "[install-kg] Warning: could not locate valid knowledge-graph-cli/SKILL.md; skipping global skill install." >&2
    return
  fi

  mkdir -p "${KG_SKILL_DIR}"
  mv -f "${tmp_skill}" "${TARGET_SKILL}"
  echo "[install-kg] Installed skill ${TARGET_SKILL} (from ${skill_source})"
}

is_valid_bundle_file() {
  local dest="$1"
  local first_line=""
  IFS= read -r first_line < "${dest}" || true
  first_line="${first_line%$'\r'}"
  [ -s "${dest}" ] && [[ "${first_line}" == "#!/usr/bin/env node"* ]]
}

try_download_bundle_url() {
  local url="$1"
  local dest="$2"
  local timeout="${3:-3}"
  if command -v curl >/dev/null 2>&1 && curl -fsSL --max-time "${timeout}" "${url}" -o "${dest}" 2>/dev/null; then
    if is_valid_bundle_file "${dest}"; then
      return 0
    fi
  fi
  rm -f "${dest}"
  return 1
}

escape_curl_cfg_val() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "${s}"
}

read_dotenv_value() {
  local env_file="$1"
  local key="$2"
  [ -f "${env_file}" ] || return 1
  local val=""
  local line=""
  while IFS= read -r line || [ -n "${line}" ]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    [ -z "${line}" ] && continue
    case "${line}" in
      \#*) continue ;;
      export[[:space:]]*)
        line="${line#export}"
        line="${line#"${line%%[![:space:]]*}"}"
        ;;
    esac
    case "${line}" in
      "${key}"=*)
        val="${line#*=}"
        val="${val#"${val%%[![:space:]]*}"}"
        val="${val%"${val##*[![:space:]]}"}"
        if [[ "${val}" =~ ^\"(.*)\"$ ]] || [[ "${val}" =~ ^\'(.*)\'$ ]]; then
          val="${BASH_REMATCH[1]}"
        else
          val="${val%%[[:space:]]#*}"
          val="${val%"${val##*[![:space:]]}"}"
        fi
        ;;
    esac
  done < "${env_file}"
  [ -n "${val}" ] && printf '%s' "${val}"
}

is_loopback_url() {
  local u="$1"
  [[ "${u}" =~ ^https?://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?(/|$) ]]
}

try_download_kg_server_bundle() {
  local dest="$1"
  local url="${KG_URL%/}/cli/kg.mjs"
  if ! command -v curl >/dev/null 2>&1; then
    return 1
  fi
  local effective_token="${KG_TOKEN:-}"
  if [ -z "${effective_token}" ] && [ -n "${SCRIPT_DIR:-}" ] && is_loopback_url "${KG_URL}"; then
    effective_token="$(read_dotenv_value "${SCRIPT_DIR}/../.env" "KG_API_TOKEN" || true)"
  fi
  local cfg_lines=()
  if [ -n "${effective_token}" ]; then
    cfg_lines+=("header = \"Authorization: Bearer $(escape_curl_cfg_val "${effective_token}")\"")
  fi
  if [ -n "${KG_CF_ACCESS_CLIENT_ID:-}" ] && [ -n "${KG_CF_ACCESS_CLIENT_SECRET:-}" ]; then
    cfg_lines+=("header = \"CF-Access-Client-Id: $(escape_curl_cfg_val "${KG_CF_ACCESS_CLIENT_ID}")\"")
    cfg_lines+=("header = \"CF-Access-Client-Secret: $(escape_curl_cfg_val "${KG_CF_ACCESS_CLIENT_SECRET}")\"")
  fi
  local http_code="000"
  if [ "${#cfg_lines[@]}" -gt 0 ]; then
    http_code="$(printf '%s\n' "${cfg_lines[@]}" | curl -sS --max-time 3 --config - -w '%{http_code}' "${url}" -o "${dest}" 2>/dev/null || echo "000")"
  else
    http_code="$(curl -sS --max-time 3 -w '%{http_code}' "${url}" -o "${dest}" 2>/dev/null || echo "000")"
  fi
  if [ "${http_code}" = "200" ] && is_valid_bundle_file "${dest}"; then
    return 0
  fi
  rm -f "${dest}"
  case "${http_code}" in
    301|302|303|307|308|401|403)
      echo "[install-kg] Warning: ${url} returned HTTP ${http_code} (authentication required or blocked; set KG_TOKEN / KG_CF_ACCESS_* to download from server)." >&2
      return 2
      ;;
  esac
  return 1
}

# Install the global skill first so it is present even if the KG server is still starting.
install_global_skill

mkdir -p "${KG_BIN_DIR}"
TMP_FILE="$(mktemp "${KG_BIN_DIR}/.kg.tmp.XXXXXX")"
TMP_FILES+=("${TMP_FILE}")

installed_from=""

dl_rc=0
try_download_kg_server_bundle "${TMP_FILE}" || dl_rc=$?
if [ "${dl_rc}" -eq 0 ]; then
  installed_from="${KG_URL%/}/cli/kg.mjs"
elif [ "${dl_rc}" -ne 2 ] && [ "${KG_WAIT_SECONDS}" -gt 0 ]; then
  echo "[install-kg] Waiting up to ${KG_WAIT_SECONDS}s for ${KG_URL%/}/cli/kg.mjs..."
  deadline=$(( $(date +%s) + KG_WAIT_SECONDS ))
  while [ "$(date +%s)" -lt "${deadline}" ]; do
    sleep 2
    dl_rc=0
    try_download_kg_server_bundle "${TMP_FILE}" || dl_rc=$?
    if [ "${dl_rc}" -eq 0 ]; then
      installed_from="${KG_URL%/}/cli/kg.mjs"
      break
    elif [ "${dl_rc}" -eq 2 ]; then
      break
    fi
  done
fi

if [ "${dl_rc}" -eq 2 ]; then
  echo "[install-kg] Refusing to fall back to GitHub Releases after ${KG_URL%/}/cli/kg.mjs rejected authentication." >&2
  echo "  Set KG_TOKEN to match KG_API_TOKEN (and KG_CF_ACCESS_CLIENT_ID / KG_CF_ACCESS_CLIENT_SECRET if Cloudflare Access is enabled), then re-run." >&2
  exit 1
fi

if [ -z "${installed_from}" ] && [ -n "${LOCAL_BUNDLE}" ] && [ -f "${LOCAL_BUNDLE}" ]; then
  cp "${LOCAL_BUNDLE}" "${TMP_FILE}"
  installed_from="${LOCAL_BUNDLE}"
elif [ -z "${installed_from}" ] && try_download_bundle_url "https://github.com/${KG_REPO}/releases/latest/download/kg.mjs" "${TMP_FILE}" 15; then
  installed_from="https://github.com/${KG_REPO}/releases/latest/download/kg.mjs"
elif [ -z "${installed_from}" ] && command -v gh >/dev/null 2>&1; then
  TMP_DIR="$(mktemp -d)"
  TMP_FILES+=("${TMP_DIR}")
  if gh release download --repo "${KG_REPO}" --pattern kg.mjs --dir "${TMP_DIR}" --clobber >/dev/null 2>&1 && [ -s "${TMP_DIR}/kg.mjs" ]; then
    cp "${TMP_DIR}/kg.mjs" "${TMP_FILE}"
    installed_from="github:${KG_REPO}"
  fi
fi

if [ -z "${installed_from}" ]; then
  echo "[install-kg] Could not obtain kg.mjs." >&2
  echo "  - Start the KG server (docker compose up -d) so ${KG_URL%/}/cli/kg.mjs is reachable, or" >&2
  echo "  - Run 'npm run build' in locally_hosted_kg first." >&2
  exit 1
fi

first_line=""
IFS= read -r first_line < "${TMP_FILE}" || true
first_line="${first_line%$'\r'}"
if [[ "${first_line}" != "#!/usr/bin/env node"* ]]; then
  echo "[install-kg] Downloaded file is not a valid kg.mjs Node executable." >&2
  exit 1
fi

chmod +x "${TMP_FILE}"
mv -f "${TMP_FILE}" "${TARGET}"
echo "[install-kg] Installed ${TARGET} (from ${installed_from})"

case ":${PATH}:" in
  *":${KG_BIN_DIR}:"*) ;;
  *)
    echo "[install-kg] Add ${KG_BIN_DIR} to your PATH:"
    echo "  export PATH=\"${KG_BIN_DIR}:\$PATH\""
    ;;
esac

if command -v node >/dev/null 2>&1; then
  "${TARGET}" --version
else
  echo "[install-kg] Warning: Node.js (>=22) is required to run kg." >&2
fi
