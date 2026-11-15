"""The `instancegen bundle` universal-build tool.

A hostless, key-free, instance.json-free universal bundle that any two runs produce
byte-for-byte identically apart from the build minute inside the manifest's ``version``,
which the build stamps on purpose. That one value is normalised, not skipped: every file,
including ``manifest.json``, is compared.

Each assertion is written so that removing the guard it names reddens the test.
"""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

import pytest

from tools.instancegen import cli, core

REPO_EXTENSION = Path(__file__).resolve().parents[1] / "extension"


# --------------------------------------------------------------------------- #
# instancegen bundle — universal, hostless, key-free, no instance.json
# --------------------------------------------------------------------------- #
# The build minute the stamp puts in `version`'s FOURTH component (`<HH*100+MM>`) — the ONE
# thing in a built tree that is allowed to differ between two runs. Anchored to the
# `"version"` line so the `"//version"` prose above it is never touched, and requiring all
# four components so an unstamped (verbatim-copied) manifest simply does not match.
_BUILD_MINUTE_RE = re.compile(
    r'^(\s*"version": "\d+\.\d+\.\d+)\.\d+"', re.MULTILINE
)


def _without_build_minute(text: str) -> str:
    """*text* with the build stamp's trailing build minute replaced by a constant.

    Normalising that one component — rather than dropping the field or the whole file — is
    what keeps everything else under comparison: the rest of `version`, key order,
    indentation and `ensure_ascii`.

    Two builds on the same machine catch what DIFFERS BETWEEN RUNS (a uuid4, a pid, a
    random salt, an unnormalised clock). A value constant on one machine (user name,
    build directory, hostname) is invisible to this comparison; that half is carried by
    the FORMAT assertions in
    `tests/test_instancegen.py::test_cli_bundle_stamps_the_version` and
    `::test_cli_bundle_writes_no_version_name_and_a_short_version`, which pin the stamped
    version to four integer components and nothing else.
    """
    return _BUILD_MINUTE_RE.sub(r'\1.<minute>"', text)


def _manifest_text(root: Path) -> str:
    """The built manifest's TEXT, build-minute-normalised. Nothing else is dropped.

    Deliberately NOT a parsed dict: comparing text holds key order, indentation and
    `ensure_ascii`, which a re-serialisation with `sort_keys=True` or `ensure_ascii=True`
    would change. Also does NOT require a stamp to be present: built from a tarball with no
    `.git`, the build degrades to a verbatim copy and these tests must still be testing
    reproducibility, not the availability of git.
    """
    return _without_build_minute((root / "manifest.json").read_text(encoding="utf-8"))


def _content_digest(root: Path) -> list[tuple[str, str]]:
    """Sorted (relpath, sha256-of-contents) for EVERY file under *root*.

    Compares file CONTENTS only (not mtimes/metadata), which is what "byte-identical"
    means for a reproducible build. No file is excluded — a skip list would leave the
    guarantee with a file-sized hole. `manifest.json`, the one file the build rewrites, is
    hashed with only its build minute normalised, so it is held to the same bar as the
    rest of the tree.
    """
    digests = []
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        rel = str(path.relative_to(root))
        if rel == "manifest.json":
            payload = _manifest_text(root).encode("utf-8")
        else:
            payload = path.read_bytes()
        digests.append((rel, hashlib.sha256(payload).hexdigest()))
    return digests


def test_bundle_produces_a_hostless_key_free_manifest_no_instance_json(tmp_path):
    out = tmp_path / "dist"
    rc = cli.main(
        ["bundle", "--out", str(out), "--extension-dir", str(REPO_EXTENSION)]
    )
    assert rc == 0
    manifest = json.loads((out / "manifest.json").read_text())
    # NO `key` field. An extension id is not pinned anymore (nothing checks an origin), and
    # a leftover placeholder would be an INVALID key that stops Brave loading the unpacked
    # extension at all. Redden: put a `key` back in extension/manifest.json.
    assert "key" not in manifest
    # Hostless: ONLY <all_urls>, no per-host patterns, no <host> placeholder.
    assert manifest["host_permissions"] == ["<all_urls>"]
    assert not any("<host>" in p for p in manifest["host_permissions"])
    # NO instance.json (universal build — serviceUrl/token are per-profile). Redden: have
    # bundle write instance.json and this fails.
    assert not (out / "instance.json").exists()


def test_bundle_two_runs_byte_identical(tmp_path):
    d1 = tmp_path / "b1"
    d2 = tmp_path / "b2"
    for d in (d1, d2):
        cli.main(["bundle", "--out", str(d), "--extension-dir", str(REPO_EXTENSION)])
    # A copy with no CONFIGURATION stamped into it -> identical trees, WHOLE tree included
    # (acc 16). The single licensed variation is the build stamp's trailing minute,
    # normalised inside the digest; the rest of `version` and every byte of every other
    # file must match. Redden: reintroduce any stamping step whose input can vary between
    # runs — of anything else, or of `version`'s first three components.
    assert _content_digest(d1) == _content_digest(d2)
    # The same guarantee for the one rewritten file, compared as TEXT so a failure reads as
    # a diff instead of a hash mismatch.
    assert _manifest_text(d1) == _manifest_text(d2)


def test_bundle_writes_no_secret_material_beside_or_inside_the_output(tmp_path):
    # Nothing generates or stores key material, so neither the distributed tree nor its
    # parent gains a secret.
    root = tmp_path / "fleet"
    out = root / "dist"
    assert cli.main(["bundle", "--out", str(out), "--extension-dir", str(REPO_EXTENSION)]) == 0
    assert not (root / ".instancegen").exists()
    assert not (out / ".instancegen").exists()
    assert list(root.rglob("*.pem")) == []


def test_bundle_refuses_an_existing_out_dir(tmp_path):
    out = tmp_path / "dist"
    out.mkdir()
    with pytest.raises(SystemExit) as excinfo:
        cli.main(["bundle", "--out", str(out), "--extension-dir", str(REPO_EXTENSION)])
    # The refusal must name --force and say WHY rebuilding in place is the right answer:
    # without that pointer the only documented way out is a new dir, which changes the
    # chrome-extension:// id. Redden: drop the hint from cmd_bundle's message.
    message = str(excinfo.value)
    assert "--force" in message
    assert "chrome-extension" in message
    # …and it must not have touched the dir it refused.
    assert list(out.iterdir()) == []


# --------------------------------------------------------------------------- #
# `bundle --force`: rebuild IN PLACE, because the id is the load path's hash
# --------------------------------------------------------------------------- #
def _fake_extension(root: Path, chunk_name: str) -> Path:
    """A minimal source bundle whose hashed chunk name we control: a file that a later
    source no longer has is exactly what a merge-instead-of-replace rebuild would leave
    behind forever.
    """
    root.mkdir(parents=True, exist_ok=True)
    (root / "manifest.json").write_text(json.dumps({"name": "x", "version": "1"}))
    assets = root / "assets"
    assets.mkdir(parents=True, exist_ok=True)
    (assets / chunk_name).write_text(f"// built chunk {chunk_name}\n")
    return root


def test_bundle_force_rebuilds_the_same_path_byte_for_byte(tmp_path):
    # --force must leave a tree identical to a FRESH build at the SAME path: same dir, no
    # merge residue, no staging siblings left over. The path is the whole point — Chromium
    # hashes it into the chrome-extension:// id. Redden: make --force write elsewhere (or
    # leave its staging dir behind) and the path/sibling assertions fail.
    live = tmp_path / "live" / "dist"
    reference = tmp_path / "ref" / "dist"
    for d in (live, reference):
        assert cli.main(
            ["bundle", "--out", str(d), "--extension-dir", str(REPO_EXTENSION)]
        ) == 0
    before_inode = live.stat().st_ino

    assert cli.main(
        ["bundle", "--out", str(live), "--extension-dir", str(REPO_EXTENSION), "--force"]
    ) == 0

    assert live.is_dir()
    # Whole-tree comparison, manifest.json included: only the stamp's build minute is
    # normalised (same rule as the two-runs test above).
    assert _content_digest(live) == _content_digest(reference)
    assert _manifest_text(live) == _manifest_text(reference)
    # The dir is a NEW inode (it was swapped, not merged into) at the SAME path…
    assert live.stat().st_ino != before_inode
    # …and nothing was left beside it — a leftover staging dir would sit in this parent.
    assert [p.name for p in live.parent.iterdir()] == ["dist"]


def test_bundle_force_removes_a_renamed_chunk_from_the_previous_build(tmp_path):
    # THE bug this flag exists for: a file the new source no longer has. A rebuild that
    # merged on top of the old tree would keep BOTH chunks forever.
    # Redden: implement --force as copytree(dirs_exist_ok=True) and the old chunk stays.
    src = _fake_extension(tmp_path / "src", "index-OLDHASH.js")
    out = tmp_path / "dist"
    assert cli.main(["bundle", "--out", str(out), "--extension-dir", str(src)]) == 0
    assert (out / "assets" / "index-OLDHASH.js").is_file()

    # Next build of the same source emits a chunk under a new name.
    (src / "assets" / "index-OLDHASH.js").unlink()
    (src / "assets" / "index-NEWHASH.js").write_text("// built chunk new\n")

    assert cli.main(
        ["bundle", "--out", str(out), "--extension-dir", str(src), "--force"]
    ) == 0

    assert (out / "assets" / "index-NEWHASH.js").is_file()
    assert not (out / "assets" / "index-OLDHASH.js").exists()
    assert sorted(p.name for p in (out / "assets").iterdir()) == [
        "index-NEWHASH.js"
    ]


def test_bundle_force_on_a_missing_out_dir_just_builds_it(tmp_path):
    # --force is "rebuild THIS path", not "there must already be something here": passing
    # it on a first build must succeed, so the make target does not need two code paths.
    out = tmp_path / "dist"
    assert cli.main(
        ["bundle", "--out", str(out), "--extension-dir", str(REPO_EXTENSION), "--force"]
    ) == 0
    assert (out / "manifest.json").is_file()
    assert [p.name for p in out.parent.iterdir()] == ["dist"]


def test_a_failed_force_rebuild_leaves_the_previous_bundle_loadable(tmp_path, monkeypatch):
    # The reason --force stages the copy instead of rmtree'ing the target: if the build
    # blows up halfway, the operator must still have a LOADABLE extension at that path —
    # the browser has it loaded unpacked right now. Redden: implement --force as
    # `shutil.rmtree(out); copy_bundle(...)` and the old manifest is gone after the raise.
    src = _fake_extension(tmp_path / "src", "index-OLDHASH.js")
    out = tmp_path / "dist"
    assert cli.main(["bundle", "--out", str(out), "--extension-dir", str(src)]) == 0
    previous = _content_digest(out)

    def boom(*_args, **_kwargs):
        raise RuntimeError("copy died halfway")

    monkeypatch.setattr(core, "copy_bundle", boom)
    with pytest.raises(RuntimeError, match="copy died halfway"):
        cli.main(["bundle", "--out", str(out), "--extension-dir", str(src), "--force"])

    # Same path, same intact tree, and no staging dir left rotting beside it.
    assert (out / "manifest.json").is_file()
    assert _content_digest(out) == previous
    assert sorted(p.name for p in out.parent.iterdir()) == ["dist", "src"]


def test_replace_bundle_validates_the_source_before_touching_the_target(tmp_path):
    # A wrong --extension-dir must fail BEFORE the existing bundle is disturbed (same
    # invariant `generate` has for a bad --bundle-dir). Redden: move the manifest check
    # after the swap and the live bundle is destroyed by a typo.
    src = _fake_extension(tmp_path / "src", "index-OLDHASH.js")
    out = tmp_path / "dist"
    assert cli.main(["bundle", "--out", str(out), "--extension-dir", str(src)]) == 0
    previous = _content_digest(out)

    not_a_bundle = tmp_path / "empty"
    not_a_bundle.mkdir()
    with pytest.raises(ValueError, match="manifest.json"):
        core.replace_bundle(not_a_bundle, out)

    assert _content_digest(out) == previous


def test_force_refuses_to_rebuild_a_dir_that_contains_the_source(tmp_path):
    # `--out extension` (or any parent of it) is a plausible typo, and the rebuild
    # REPLACES that whole directory — i.e. it would delete the very source it copies from.
    # Redden: drop the src-inside-dst guard in replace_bundle and the repo bundle can be
    # eaten by one wrong --out.
    src = _fake_extension(tmp_path / "workspace" / "extension", "index-OLDHASH.js")
    workspace = tmp_path / "workspace"
    with pytest.raises(ValueError, match="refusing"):
        core.replace_bundle(src, workspace)
    with pytest.raises(ValueError, match="refusing"):
        core.replace_bundle(src, src)
    assert (src / "manifest.json").is_file()


def test_bundle_rejects_token_service_url_and_instance_id_options(tmp_path):
    # The universal build bakes in NO token/url/instanceId (§9): argparse must reject
    # each. Redden: re-add any of these options to the bundle subparser.
    parser = cli.build_parser()
    base = ["bundle", "--out", str(tmp_path / "x")]
    for extra in (
        ["--token", "leaked-secret"],
        ["--token-file", "/p"],
        ["--service-url", "wss://h"],
        ["--instance-id", "i"],
    ):
        with pytest.raises(SystemExit):
            parser.parse_args(base + extra)
