"""Behaviour of .github/scripts/install_playwright_chromium.sh against stubbed sudo/apt-get.

The stubs record every call, so these tests never touch the host's apt.
"""

from __future__ import annotations

import os
import subprocess
from dataclasses import dataclass
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / ".github" / "scripts" / "install_playwright_chromium.sh"
PACKAGES = "libnss3 xvfb fonts-liberation fonts-freefont-ttf"

SUDO = """#!/bin/bash
[ "$1" = -n ] && shift
[ -n "${STUB_NO_SUDO:-}" ] && exit 1
exec "$@"
"""
APT_GET = """#!/bin/bash
echo "apt-get $*" >> "$STUB_LOG"
if [[ " $* " == *" update "* ]]; then
  parts="$(printf '%s\\n' "$@" | sed -n 's/^Dir::Etc::SourceParts=//p')"
  sed -n 's/^URIs: /mirror /p' "$parts/ubuntu.sources" >> "$STUB_LOG"
  count=$(( $(cat "$STUB_COUNTER" 2>/dev/null || echo 0) + 1 ))
  echo "$count" > "$STUB_COUNTER"
  (( count > ${STUB_UPDATE_FAILS:-0} )) || exit 100
fi
exit 0
"""
PLAYWRIGHT = f"""#!/bin/bash
echo "playwright $*" >> "$STUB_LOG"
case "$*" in
  "install-deps --dry-run chromium")
    case "${{STUB_DRY_RUN:-command}}" in
      command) echo 'sudo -- sh -c "apt-get update&& apt-get install -y --no-install-recommends {PACKAGES}"' ;;
      missing) printf 'Missing system dependencies (3):\\n  libnss3\\n  xvfb\\n  fonts-liberation\\n'; exit 1 ;;
      all) echo 'All system dependencies are installed.' ;;
      silent) exit 1 ;;
    esac ;;
  "install chromium") ;;
  *) exit 9 ;;
esac
"""


@dataclass
class Run:
    result: subprocess.CompletedProcess[str]
    calls: list[str]
    runner_temp: Path

    def mirrors_tried(self) -> list[str]:
        return [call.split()[1] for call in self.calls if call.startswith("mirror ")]

    def sources(self) -> str:
        (state,) = self.runner_temp.glob("playwright-apt.*")
        return (state / "sources.list.d" / "ubuntu.sources").read_text()


@pytest.fixture
def run(tmp_path: Path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name, body in {"sudo": SUDO, "apt-get": APT_GET, "playwright": PLAYWRIGHT}.items():
        (bin_dir / name).write_text(body)
        (bin_dir / name).chmod(0o755)
    apt_etc = tmp_path / "apt"
    (apt_etc / "sources.list.d").mkdir(parents=True)
    # As on GitHub's ubuntu-24.04 image: archive.ubuntu.com over https as well,
    # which must not push the independent mirrors past the last attempt.
    (apt_etc / "sources.list.d" / "ubuntu.sources").write_text(
        "Types: deb\nURIs: http://azure.archive.ubuntu.com/ubuntu/\n"
        "Suites: noble noble-updates\nComponents: main universe\n\n"
        "Types: deb\nURIs: https://archive.ubuntu.com/ubuntu/\n"
        "Suites: noble-backports\nComponents: main universe\n"
    )
    # The third-party source that answered 403 in website run 49197893148.
    (apt_etc / "sources.list.d" / "microsoft-prod.list").write_text(
        "deb [arch=amd64] https://packages.microsoft.com/ubuntu/24.04/prod noble main\n"
    )
    os_release = tmp_path / "os-release"
    os_release.write_text("ID=ubuntu\nVERSION_CODENAME=noble\n")
    runner_temp = tmp_path / "runner-temp"
    runner_temp.mkdir()
    log = tmp_path / "calls.log"

    def invoke(*args: str, **env: str) -> Run:
        result = subprocess.run(
            [str(SCRIPT), *args, "--", "playwright"],
            capture_output=True,
            text=True,
            check=False,
            env={
                "PATH": f"{bin_dir}:{os.environ['PATH']}",
                "STUB_LOG": str(log),
                "STUB_COUNTER": str(tmp_path / "update-count"),
                "PW_INSTALL_DELAYS": "0 0 0",
                "PW_INSTALL_APT_ETC": str(apt_etc),
                "PW_INSTALL_OS_RELEASE": str(os_release),
                "PW_INSTALL_ARCH": "amd64",
                "RUNNER_TEMP": str(runner_temp),
                **env,
            },
        )
        calls = log.read_text().splitlines() if log.exists() else []
        return Run(result, calls, runner_temp)

    return invoke


def test_installs_from_ubuntu_mirrors_only_with_failover(run) -> None:
    done = run()
    assert done.result.returncode == 0, done.result.stdout + done.result.stderr
    # The runner's own mirror stays first; the 403 third-party source is gone.
    assert done.mirrors_tried() == ["http://azure.archive.ubuntu.com/ubuntu"]
    sources = done.sources()
    assert "URIs: http://azure.archive.ubuntu.com/ubuntu\n" in sources
    assert "Suites: noble noble-updates noble-security" in sources
    assert "packages.microsoft.com" not in sources
    update, install = [call for call in done.calls if call.startswith("apt-get")]
    assert "--error-on=any update" in update
    assert "Dir::Etc::SourceParts=" in update
    assert "Dir::State::Lists=" in update
    assert install.endswith(f"install -y --no-install-recommends {PACKAGES}")
    assert done.calls[-1] == "playwright install chromium"


def test_a_failed_update_moves_to_the_next_mirror_and_never_reaches_install(run) -> None:
    done = run(STUB_UPDATE_FAILS="2")
    assert done.result.returncode == 0, done.result.stdout + done.result.stderr
    assert done.mirrors_tried() == [
        "http://azure.archive.ubuntu.com/ubuntu",
        "https://archive.ubuntu.com/ubuntu",
        "http://security.ubuntu.com/ubuntu",
    ]
    apt_calls = [call.rsplit(" ", 1)[-1] for call in done.calls if call.startswith("apt-get")]
    assert [call for call in apt_calls if call == "update"] == ["update"] * 3
    assert done.calls.index(next(c for c in done.calls if " install -y " in c)) > max(
        i for i, c in enumerate(done.calls) if c.endswith(" update")
    )
    assert "::warning::Chromium OS package install attempt 2 failed" in done.result.stdout


def test_gives_up_loudly_after_every_attempt(run) -> None:
    done = run(STUB_UPDATE_FAILS="99", PW_INSTALL_DELAYS="0 0 0 0 0")
    assert done.result.returncode == 1
    assert done.mirrors_tried() == [
        "http://azure.archive.ubuntu.com/ubuntu",
        "https://archive.ubuntu.com/ubuntu",
        "http://security.ubuntu.com/ubuntu",
        "http://mirrors.edge.kernel.org/ubuntu",
        "http://azure.archive.ubuntu.com/ubuntu",
    ]
    assert "::error::Chromium OS package install failed after 5 attempts" in done.result.stdout
    assert not any(" install -y " in call for call in done.calls)
    assert "playwright install chromium" not in done.calls


def test_cache_hit_installs_os_packages_only(run) -> None:
    done = run("--browser", "no")
    assert done.result.returncode == 0, done.result.stderr
    assert any(" install -y " in call for call in done.calls)
    assert "playwright install chromium" not in done.calls


def test_installs_the_packages_a_playwright_61_dry_run_reports_missing(run) -> None:
    # Playwright 1.61.1 names what a simulation would still install and exits 1.
    done = run(STUB_DRY_RUN="missing")
    assert done.result.returncode == 0, done.result.stdout + done.result.stderr
    install = next(call for call in done.calls if " install -y " in call)
    assert install.endswith("install -y --no-install-recommends libnss3 xvfb fonts-liberation")
    assert done.calls[-1] == "playwright install chromium"


def test_skips_the_install_when_every_os_package_is_present(run) -> None:
    done = run(STUB_DRY_RUN="all")
    assert done.result.returncode == 0, done.result.stdout + done.result.stderr
    assert not any(call.startswith("apt-get") for call in done.calls)
    assert "::notice::Chromium OS packages are already installed" in done.result.stdout
    assert done.calls[-1] == "playwright install chromium"


def test_fails_loudly_when_the_dry_run_names_no_packages(run) -> None:
    done = run(STUB_DRY_RUN="silent")
    assert done.result.returncode == 1
    assert "::error::playwright install-deps --dry-run named no apt packages (exit 1)" in done.result.stdout
    assert not any(call.startswith("apt-get") for call in done.calls)
    assert "playwright install chromium" not in done.calls


def test_auto_skips_os_packages_on_a_runner_without_sudo(run) -> None:
    done = run("--deps", "auto", STUB_NO_SUDO="1")
    assert done.result.returncode == 0, done.result.stderr
    assert not any(call.startswith("apt-get") for call in done.calls)
    assert done.calls == ["playwright install chromium"]


def test_required_os_packages_fail_without_sudo(run) -> None:
    done = run(STUB_NO_SUDO="1")
    assert done.result.returncode != 0
    assert "playwright install chromium" not in done.calls


def test_arm_runner_uses_the_ports_archive(run) -> None:
    done = run(PW_INSTALL_ARCH="arm64")
    assert done.result.returncode == 0, done.result.stderr
    assert done.mirrors_tried() == ["http://ports.ubuntu.com/ubuntu-ports"]


def test_rejects_a_missing_playwright_command() -> None:
    result = subprocess.run(
        [str(SCRIPT), "--deps", "auto"], capture_output=True, text=True, check=False
    )
    assert result.returncode == 2
    assert "usage:" in result.stderr
