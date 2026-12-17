#!/usr/bin/env bash
# Install Playwright Chromium and its OS packages on a CI runner without
# failing the job on one dead apt mirror, an unrelated apt source, or a
# transient DNS failure.
#
# Why not `playwright install --with-deps`: it runs a bare `apt-get update`
# over every source the runner image configures, so one failing source fails
# every retry of the whole install. Observed causes:
#   - packages.microsoft.com InRelease 403 Forbidden while every Ubuntu
#     mirror answered (website run 49197893148, 5 of 5 attempts);
#   - Temporary failure resolving azure.archive.ubuntu.com (website run
#     43056250477);
#   - archive.ubuntu.com unresolvable after a one-shot mirror swap, then
#     "fonts-freefont-ttf has no installation candidate" from the partial
#     update (DataOps runs 43058240932 and 43057968425).
#
# Instead, the OS packages Playwright names (`install-deps --dry-run`) are
# installed through an isolated apt configuration that lists only the Ubuntu
# archive. Each attempt reads one whole mirror, and a failed attempt moves to
# the next: the runner's own mirrors first, then independent mirrors on other
# hosts and DNS domains. (apt's mirror+file method mixes mirrors per file;
# with two out-of-sync mirrors it hit by-hash 404s and then hung.) apt-get
# update must fetch every index (--error-on=any), so a partial update never
# reaches install, and every apt call has a hard timeout, so a stalled mirror
# becomes a retry. The update+install pair and the browser download are each
# retried with backoff. Only setup is retried; tests run once.
#
# Usage: install_playwright_chromium.sh [--deps required|auto|skip]
#            [--browser yes|no] -- <playwright command...>
#   --deps auto   install OS packages only where passwordless sudo exists
#                 (a self-hosted runner without sudo carries them on the host)
#   --browser no  OS packages only (the browser was restored from a cache)
#
# The same file lives in DataTalksClub/website (ci/) and DataTalksClub/dataops
# (.github/scripts/); keep the copies identical.
set -euo pipefail

usage="usage: install_playwright_chromium.sh [--deps required|auto|skip] [--browser yes|no] -- <playwright command...>"
deps=required
browser=yes
while (($#)); do
  case "$1" in
    --deps) deps="${2:-}"; shift 2 || { echo "$usage" >&2; exit 2; } ;;
    --browser) browser="${2:-}"; shift 2 || { echo "$usage" >&2; exit 2; } ;;
    --) shift; break ;;
    *) echo "$usage" >&2; exit 2 ;;
  esac
done
case "$deps" in required|auto|skip) ;; *) echo "$usage" >&2; exit 2 ;; esac
case "$browser" in yes|no) ;; *) echo "$usage" >&2; exit 2 ;; esac
if (($# == 0)); then
  echo "$usage" >&2
  exit 2
fi
playwright=("$@")

# Overridable only so the script can be tested without touching the host.
read -r -a delays <<<"${PW_INSTALL_DELAYS:-0 15 30 60 120}"
apt_etc="${PW_INSTALL_APT_ETC:-/etc/apt}"
os_release="${PW_INSTALL_OS_RELEASE:-/etc/os-release}"
update_timeout="${PW_INSTALL_UPDATE_TIMEOUT:-180}"
install_timeout="${PW_INSTALL_INSTALL_TIMEOUT:-600}"

as_root() {
  if ((EUID == 0)); then
    "$@"
  else
    sudo -n "$@"
  fi
}

# Runs "$@" until it succeeds; the callee can read `attempt` (0-based).
retry() {
  local what="$1"
  shift
  local attempt
  for attempt in "${!delays[@]}"; do
    if ((attempt > 0)); then
      echo "::warning::${what} attempt ${attempt} failed; retrying in ${delays[$attempt]}s"
      sleep "${delays[$attempt]}"
    fi
    if "$@"; then
      return 0
    fi
  done
  echo "::error::${what} failed after ${#delays[@]} attempts"
  return 1
}

# Every Ubuntu archive URL the runner image already uses, in its order, so a
# healthy runner keeps its fast nearby mirror as the first choice.
runner_mirrors() {
  local suffix="$1"
  local files=("$apt_etc/sources.list" "$apt_etc/apt-mirrors.txt")
  local file
  for file in "$apt_etc"/sources.list.d/*.list "$apt_etc"/sources.list.d/*.sources; do
    files+=("$file")
  done
  for file in "${files[@]}"; do
    [[ -r "$file" ]] || continue
    grep -ohE 'https?://[^[:space:]"]+' "$file" || true
  done | sed 's#/*$##' | grep -E "/${suffix}\$" || true
}

install_os_packages() {
  local plan plan_status=0 packages arch suffix fallbacks
  # Playwright 1.61 answers a dry run with the packages an apt simulation would
  # still install ("Missing system dependencies (N):", exit 1), or with "All
  # system dependencies are installed." (exit 0). Older versions printed the
  # apt-get command line and exited 0.
  plan="$("${playwright[@]}" install-deps --dry-run chromium)" || plan_status=$?
  packages="$(printf '%s\n' "$plan" | sed -n 's/.*--no-install-recommends \([^"]*\).*/\1/p' | tail -n 1)"
  if [[ -z "${packages// /}" ]]; then
    packages="$(printf '%s\n' "$plan" \
      | sed -n '/^Missing system dependencies ([0-9]*):$/,/^$/p' \
      | sed -n 's/^  \([A-Za-z0-9][A-Za-z0-9.+:*-]*\)$/\1/p' | tr '\n' ' ')"
  fi
  if [[ -z "${packages// /}" ]]; then
    if [[ "$plan" == *"All system dependencies are installed."* ]]; then
      echo "::notice::Chromium OS packages are already installed on this runner"
      return 0
    fi
    echo "::error::playwright install-deps --dry-run named no apt packages (exit ${plan_status}):"
    printf '%s\n' "$plan"
    return 1
  fi
  read -r -a os_packages <<<"$packages"

  local ID="" VERSION_CODENAME=""
  # shellcheck disable=SC1090
  . "$os_release"
  if [[ "$ID" != ubuntu || -z "$VERSION_CODENAME" ]]; then
    echo "::notice::Not an Ubuntu runner (${ID:-unknown}); using playwright install-deps"
    retry "Playwright OS dependency install" as_root "${playwright[@]}" install-deps chromium
    return
  fi
  codename="$VERSION_CODENAME"

  arch="${PW_INSTALL_ARCH:-$(dpkg --print-architecture)}"
  if [[ "$arch" == amd64 || "$arch" == i386 ]]; then
    suffix=ubuntu
    fallbacks=(
      http://archive.ubuntu.com/ubuntu
      http://security.ubuntu.com/ubuntu
      http://mirrors.edge.kernel.org/ubuntu
    )
  else
    suffix=ubuntu-ports
    fallbacks=(http://ports.ubuntu.com/ubuntu-ports)
  fi
  # One entry per host and path: GitHub images list archive.ubuntu.com over
  # both http and https, which would push the independent mirrors past the
  # last attempt.
  mapfile -t mirrors < <({
    runner_mirrors "$suffix"
    printf '%s\n' "${fallbacks[@]}"
  } | awk '{ key = $0; sub(/^https?:\/\//, "", key) } !seen[key]++')
  echo "Ubuntu mirrors, one per attempt in this order:"
  printf '  %s\n' "${mirrors[@]}"

  state="$(as_root mktemp -d "${RUNNER_TEMP:-/tmp}/playwright-apt.XXXXXX")"
  as_root mkdir -p "$state/sources.list.d" "$state/lists/partial"
  as_root tee "$state/sources.list" </dev/null >/dev/null
  apt_opts=(
    -o "Dir::Etc::SourceList=$state/sources.list"
    -o "Dir::Etc::SourceParts=$state/sources.list.d"
    -o "Dir::State::Lists=$state/lists"
    -o Dir::Cache::pkgcache=
    -o Dir::Cache::srcpkgcache=
    -o APT::Sandbox::User=root
    -o Acquire::Languages=none
    -o Acquire::Retries=3
    -o Acquire::http::Timeout=30
    -o Acquire::https::Timeout=30
    -o DPkg::Lock::Timeout=120
  )
  retry "Chromium OS package install" apt_update_and_install
}

apt_update_and_install() {
  local mirror="${mirrors[$((attempt % ${#mirrors[@]}))]}"
  echo "Installing Chromium OS packages from $mirror"
  printf '%s\n' \
    "Types: deb" \
    "URIs: $mirror" \
    "Suites: $codename $codename-updates $codename-security" \
    "Components: main restricted universe multiverse" \
    "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg" \
    | as_root tee "$state/sources.list.d/ubuntu.sources" >/dev/null
  as_root timeout "$update_timeout" apt-get "${apt_opts[@]}" --error-on=any update || return 1
  as_root timeout "$install_timeout" env DEBIAN_FRONTEND=noninteractive \
    apt-get "${apt_opts[@]}" install -y --no-install-recommends "${os_packages[@]}"
}

case "$deps" in
  skip) echo "Skipping Chromium OS packages (--deps skip)" ;;
  auto)
    if as_root true 2>/dev/null; then
      install_os_packages
    else
      echo "::notice::No passwordless sudo; Chromium OS packages must already be on this runner"
    fi
    ;;
  required) install_os_packages ;;
esac

if [[ "$browser" == yes ]]; then
  retry "Playwright Chromium download" "${playwright[@]}" install chromium
fi
