r"""Consistency of the single ``.symlink-manifest.json`` across the three paths
that maintain it: source rename, source delete and startup full rebuild.

The task requires tests for:

1. **Rename migration** — the finished encode is renamed with its source, the
   manifest entry moves from the old POSIX key to the new one in ONE locked
   write, the old source-side version symlink is removed and the new one is
   created (same-host mode), and cross-host-only mode migrates the manifest
   without any local symlink.
2. **Delete cleanup** — both container encodings (``.mkv``/``.mp4``), their
   ``.tmp`` leftovers, the manifest entries and the version symlinks for both
   containers are all removed, including through the ``on_deleted`` event path.
3. **Concurrent writes** — many threads (and separate encoder processes) doing
   read-modify-write updates never lose an entry and never publish a half
   written JSON; a concurrent startup rebuild converges with incremental adds.
4. **Corrupt / unwritable manifest** — a corrupt JSON or an unwritable manifest
   path is logged as a warning and the encoder/delete flow keeps working; a
   failed atomic replace leaves the previous manifest intact and no temp file.

The manifest contract is POSIX paths (the consumer is a Linux host script),
so keys/targets are asserted with ``/`` separators even on Windows.  Windows'
``\\?\`` readlink prefix is normalised through ``monitor._normalise_symlink_target``
before comparing link targets.
"""
import json
import logging
import os
import subprocess
import sys
import threading
import unicodedata
from types import SimpleNamespace

import pytest
from watchdog.events import FileDeletedEvent, FileMovedEvent

APP_DIR = os.path.normpath(os.path.join(
    os.path.dirname(os.path.abspath(__file__)), '..', 'app'))
sys.path.insert(0, APP_DIR)

import monitor  # noqa: E402

MANIFEST_TARGET = '/media-720/Peliculas'


@pytest.fixture
def tree(tmp_path, monkeypatch):
    src = tmp_path / 'source'
    dst = tmp_path / 'dest'
    src.mkdir()
    dst.mkdir()
    monkeypatch.setattr(monitor, 'SOURCE_FOLDER', str(src))
    monkeypatch.setattr(monitor, 'DEST_FOLDER', str(dst))
    monkeypatch.setattr(monitor, 'SYMLINK_MANIFEST_TARGET', MANIFEST_TARGET)
    monkeypatch.setattr(monitor, 'SYMLINK_TARGET_PREFIX', '')
    monkeypatch.setattr(monitor, 'SYMLINK_VERSION_SUFFIX', ' - 720p')
    # The delete-event burst limiter is module-global; start each test clean.
    monitor._delete_event_times.clear()
    return SimpleNamespace(src=src, dst=dst, tmp=tmp_path)


def touch(path, content=b'x'):
    """Create (or overwrite) a file at ``path``, creating parent dirs."""
    path = os.fspath(path)
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(path, 'wb') as f:
        f.write(content)
    return path


def read_manifest(dst):
    with open(os.path.join(str(dst), '.symlink-manifest.json'), encoding='utf-8') as f:
        return json.load(f)


def normalized_readlink(link_path):
    return monitor._normalise_symlink_target(os.readlink(str(link_path)))


def symlinks_can_be_created(tmp_path):
    probe = tmp_path / 'symlink-probe'
    target = tmp_path / 'symlink-target'
    target.write_bytes(b'x')
    try:
        os.symlink(str(target), str(probe))
        os.unlink(str(probe))
        return True
    except OSError:
        return False


# ── Path normalisation shared by startup rebuild and runtime updates ────────


def test_manifest_rel_key_uses_posix_separators_and_nfc():
    assert monitor.manifest_rel_key(os.path.join('Show', 'S01', 'Ep 01.mkv')) == \
        'Show/S01/Ep 01.mkv'
    # Explicit POSIX spelling is canonical on every platform.
    assert monitor.manifest_rel_key('Show/S01/Ep 01.mkv') == 'Show/S01/Ep 01.mkv'
    nfd = 'Café/Ep.mkv'
    assert monitor.manifest_rel_key(nfd) == unicodedata.normalize('NFC', nfd)
    # Dot/empty components and a trailing slash do not survive.
    assert monitor.manifest_rel_key('Show/./S01//Ep.mkv/') == 'Show/S01/Ep.mkv'


def test_full_sync_and_incremental_updates_share_one_key_format(tree):
    touch(tree.dst / 'Movies/Film A/Film A - 720p.mkv')
    touch(tree.dst / 'Shows/S01/Ep01 - 720p.mp4')

    monitor._manifest_full_sync()

    data = read_manifest(tree.dst)
    assert data['version'] == 1
    assert 'Movies/Film A/Film A - 720p.mkv' in data['symlinks']
    assert 'Shows/S01/Ep01 - 720p.mp4' in data['symlinks']
    assert all('\\' not in key for key in data['symlinks'])
    assert all(value.startswith(MANIFEST_TARGET + '/') for value in data['symlinks'].values())
    # The target values are POSIX joins even when the encoder runs on Windows.
    assert data['symlinks']['Movies/Film A/Film A - 720p.mkv'] == \
        f'{MANIFEST_TARGET}/Movies/Film A/Film A - 720p.mkv'

    # A runtime add fed an OS-native relative path produces the same key shape.
    new_file = touch(tree.dst / 'Movies/Film B/Film B - 720p.mkv')
    monitor._manifest_add(os.path.relpath(new_file, str(tree.dst)))
    data = read_manifest(tree.dst)
    assert 'Movies/Film B/Film B - 720p.mkv' in data['symlinks']

    # And the locked move keeps that canonical spelling across nested folders.
    monitor._manifest_move(
        os.path.join('Movies', 'Film B', 'Film B - 720p.mkv'),
        os.path.join('Movies', 'Film C', 'Film C - 720p.mkv'))
    data = read_manifest(tree.dst)
    assert 'Movies/Film B/Film B - 720p.mkv' not in data['symlinks']
    assert data['symlinks']['Movies/Film C/Film C - 720p.mkv'] == \
        f'{MANIFEST_TARGET}/Movies/Film C/Film C - 720p.mkv'


def test_legacy_native_separator_keys_are_healed_on_the_next_write(tree):
    """A manifest written by an older/Windows run may use OS separators.

    Loading normalises every key and the next locked write republishes the
    whole dict canonicalised, so the old and new spellings cannot coexist as
    duplicate entries.
    """
    legacy_key = os.path.join('Old', 'Movie - 720p.mkv')
    manifest_path = tree.dst / '.symlink-manifest.json'
    manifest_path.write_text(
        json.dumps({'version': 1, 'symlinks': {legacy_key: f'{MANIFEST_TARGET}/old'}}),
        encoding='utf-8')

    monitor._manifest_add('New - 720p.mkv')

    data = read_manifest(tree.dst)
    assert 'Old/Movie - 720p.mkv' in data['symlinks']
    assert legacy_key not in data['symlinks']
    assert 'New - 720p.mkv' in data['symlinks']
    assert '"Old/Movie - 720p.mkv"' in manifest_path.read_text(encoding='utf-8')


def test_reconcile_keeps_nested_existing_entries_and_drops_dangling(tree):
    touch(tree.dst / 'Keep - 720p.mkv')
    touch(tree.dst / 'Shows/Keep/Ep - 720p.mkv')
    monitor._manifest_add('Keep - 720p.mkv')
    monitor._manifest_add(os.path.join('Shows', 'Keep', 'Ep - 720p.mkv'))
    monitor._manifest_add(os.path.join('Gone Dir', 'Gone - 720p.mkv'))  # no file

    monitor._manifest_reconcile()

    syms = read_manifest(tree.dst)['symlinks']
    assert 'Keep - 720p.mkv' in syms
    assert 'Shows/Keep/Ep - 720p.mkv' in syms  # POSIX key maps back to the OS path
    assert 'Gone Dir/Gone - 720p.mkv' not in syms


# ── 1. Rename migration ─────────────────────────────────────────────────────


def test_rename_migrates_encode_manifest_and_same_host_symlink_in_one_write(
        tree, monkeypatch):
    if not symlinks_can_be_created(tree.tmp):
        pytest.skip('symlink creation is unavailable without privilege on this host')

    monkeypatch.setattr(monitor, 'SYMLINK_TARGET_PREFIX', str(tree.dst))

    old_source = touch(tree.src / 'Movies/Old Title (2024).mkv')
    old_encode = touch(tree.dst / 'Movies/Old Title (2024) - 720p.mkv', b'ENCODED')
    monitor._manifest_add(os.path.relpath(old_encode, str(tree.dst)))
    old_link = monitor.create_version_symlink(old_source, old_encode)
    assert old_link is not None and os.path.islink(old_link)

    # Rename the source to a name carrying a higher quality marker; the
    # encoder's version-name resolution replaces that marker with the suffix.
    new_source = tree.src / 'Movies/New Title (2024) - 1080p.mkv'
    os.rename(old_source, new_source)

    # Pin the "one locked write" guarantee at the transaction boundary.
    writes = []
    real_update = monitor._locked_manifest_update

    def counting_update(update_fn):
        writes.append(update_fn)
        return real_update(update_fn)

    monkeypatch.setattr(monitor, '_locked_manifest_update', counting_update)

    monitor.VideoHandler().on_moved(
        FileMovedEvent(str(old_source), str(new_source)))

    # The finished copy moved with the source and kept its bytes.
    new_encode = tree.dst / 'Movies/New Title (2024) - 720p.mkv'
    assert open(new_encode, 'rb').read() == b'ENCODED'
    assert not os.path.exists(old_encode)

    # Exactly one locked manifest transaction carried old key -> new key.
    assert len(writes) == 1

    syms = read_manifest(tree.dst)['symlinks']
    old_key = 'Movies/Old Title (2024) - 720p.mkv'
    new_key = 'Movies/New Title (2024) - 720p.mkv'
    assert old_key not in syms
    assert syms[new_key] == f'{MANIFEST_TARGET}/{new_key}'
    assert len(syms) == 1

    # Old source-side link is gone; the new one points at the moved encode.
    old_link_path = tree.src / 'Movies/Old Title (2024) - 720p.mkv'
    new_link_path = tree.src / 'Movies/New Title (2024) - 1080p - 720p.mkv'
    assert not os.path.lexists(old_link_path)
    assert os.path.islink(new_link_path)
    assert normalized_readlink(new_link_path) == os.path.normpath(str(new_encode))


def test_rename_in_cross_host_only_mode_migrates_manifest_without_links(tree):
    # SYMLINK_TARGET_PREFIX stays '' from the fixture: only the manifest exists.
    old_source = touch(tree.src / 'Movie.mkv')
    old_encode = touch(tree.dst / 'Movie - 720p.mp4', b'encoded')
    monitor._manifest_add('Movie - 720p.mp4')
    assert monitor.create_version_symlink(old_source, old_encode) is None

    new_source = tree.src / 'Movie (2025).mkv'
    os.rename(old_source, new_source)

    monitor.VideoHandler().on_moved(FileMovedEvent(str(old_source), str(new_source)))

    new_encode = tree.dst / 'Movie (2025) - 720p.mp4'
    assert open(new_encode, 'rb').read() == b'encoded'
    assert not os.path.exists(old_encode)
    syms = read_manifest(tree.dst)['symlinks']
    assert 'Movie - 720p.mp4' not in syms
    assert syms['Movie (2025) - 720p.mp4'] == \
        f'{MANIFEST_TARGET}/Movie (2025) - 720p.mp4'
    # No source-side version symlinks were created in cross-host-only mode.
    assert [p.name for p in tree.src.rglob('*720p*')] == []


def test_move_encode_returns_false_and_creates_no_manifest_without_encode(tree):
    old_source = touch(tree.src / 'Nobody.mkv')
    new_source = tree.src / 'Nobody Renamed.mkv'
    os.rename(old_source, new_source)
    assert monitor.move_encode(str(old_source), str(new_source)) is False
    # A move of a title with no finished encode must not touch the manifest.
    assert not (tree.dst / '.symlink-manifest.json').exists()


# ── 2. Delete cleanup ────────────────────────────────────────────────────────


def test_delete_removes_both_containers_temps_manifest_and_all_symlinks(
        tree, monkeypatch):
    if not symlinks_can_be_created(tree.tmp):
        pytest.skip('symlink creation is unavailable without privilege on this host')

    monkeypatch.setattr(monitor, 'SYMLINK_TARGET_PREFIX', str(tree.dst))

    source = touch(tree.src / 'Movie.mkv')
    mkv = touch(tree.dst / 'Movie - 720p.mkv', b'mkv-data')
    mp4 = touch(tree.dst / 'Movie - 720p.mp4', b'mp4-data')
    mkv_tmp = touch(tree.dst / 'Movie - 720p.mkv.tmp', b'half')
    mp4_tmp = touch(tree.dst / 'Movie - 720p.mp4.tmp', b'half')
    monitor._manifest_add('Movie - 720p.mkv')
    monitor._manifest_add('Movie - 720p.mp4')

    link_mkv = monitor.create_version_symlink(source, mkv)
    link_mp4 = monitor.create_version_symlink(source, mp4)
    assert os.path.islink(link_mkv) and os.path.islink(link_mp4)

    monitor.delete_encoded_video(source)

    # Copies and both containers' in-flight leftovers are gone.
    assert not os.path.exists(mkv) and not os.path.exists(mp4)
    assert not os.path.exists(mkv_tmp) and not os.path.exists(mp4_tmp)
    # Both container symlinks in the source tree are gone.
    assert not os.path.lexists(link_mkv)
    assert not os.path.lexists(link_mp4)
    # Both manifest entries are gone; the manifest file itself remains valid.
    assert read_manifest(tree.dst)['symlinks'] == {}


def test_on_deleted_event_drives_full_cleanup(tree):
    source = touch(tree.src / 'Movie.mkv')
    touch(tree.src / 'anchor.mkv')  # keeps the source mount health check happy
    encode = touch(tree.dst / 'Movie - 720p.mkv', b'encoded')
    monitor._manifest_add('Movie - 720p.mkv')

    monitor.VideoHandler().on_deleted(FileDeletedEvent(str(source)))

    assert not os.path.exists(encode)
    assert 'Movie - 720p.mkv' not in read_manifest(tree.dst)['symlinks']


def test_delete_cleans_manifest_even_when_encode_is_already_gone(tree):
    # The manifest still carries an entry for a file a prior sweep removed.
    monitor._manifest_add('Ghost - 720p.mkv')
    source = touch(tree.src / 'Ghost.mkv')

    monitor.delete_encoded_video(source)

    assert read_manifest(tree.dst)['symlinks'] == {}


# ── 3. Concurrent writes ─────────────────────────────────────────────────────


def test_concurrent_thread_adds_never_lose_entries_or_corrupt_json(tree):
    thread_count, per_thread = 8, 25
    barrier = threading.Barrier(thread_count)
    errors = []

    def worker(worker_id):
        try:
            barrier.wait()
            for i in range(per_thread):
                key = f'concurrent/worker-{worker_id}/item-{i:03d}.mkv'
                touch(tree.dst / key)  # realistic: the encoded file exists
                monitor._manifest_add(key)
        except Exception as exc:  # recorded and asserted below
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(w,)) for w in range(thread_count)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=90)

    assert errors == []
    assert all(not t.is_alive() for t in threads)

    data = read_manifest(tree.dst)
    assert data['version'] == 1
    expected = {
        f'concurrent/worker-{w}/item-{i:03d}.mkv'
        for w in range(thread_count) for i in range(per_thread)
    }
    assert set(data['symlinks']) == expected
    assert all(value == f'{MANIFEST_TARGET}/{key}'
               for key, value in data['symlinks'].items())
    # No temp files survived the atomic replacements.
    assert list(tree.dst.glob('.symlink-manifest.json.tmp-*')) == []


def test_concurrent_startup_rebuild_and_incremental_adds_stay_parseable(tree):
    keys = [f'race/seed-{i:03d}.mkv' for i in range(120)]
    for key in keys:
        touch(tree.dst / key)

    parse_errors = []
    stop_reader = threading.Event()

    def reader():
        while not stop_reader.is_set():
            try:
                with open(os.path.join(str(tree.dst), '.symlink-manifest.json'),
                          encoding='utf-8') as f:
                    json.load(f)
            except FileNotFoundError:
                pass
            except OSError:
                # Windows can briefly deny an open while an atomic replace swaps
                # the file; that is a sharing transient, not a torn JSON doc.
                pass
            except Exception as exc:  # JSONDecodeError etc. would mean a partial write
                parse_errors.append(exc)

    reader_thread = threading.Thread(target=reader, daemon=True)
    reader_thread.start()

    def adder(worker_id):
        for i in range(30):
            monitor._manifest_add(keys[worker_id * 30 + i])

    def rebuilder():
        for _ in range(15):
            monitor._manifest_full_sync()

    workers = [threading.Thread(target=adder, args=(w,)) for w in range(4)]
    workers.append(threading.Thread(target=rebuilder))
    for t in workers:
        t.start()
    for t in workers:
        t.join(timeout=120)

    stop_reader.set()
    reader_thread.join(timeout=10)

    assert parse_errors == []  # every read saw a complete JSON document

    # A final authoritative rebuild converges to exactly the files on disk.
    monitor._manifest_full_sync()
    assert set(read_manifest(tree.dst)['symlinks']) == set(keys)


def test_concurrent_writes_from_separate_processes_are_not_lost(tree):
    """The OS file lock must serialise encoder process-pool workers too."""
    process_count, per_process = 4, 20
    env = dict(os.environ)
    env.update({
        'SOURCE_FOLDER': str(tree.src),
        'DEST_FOLDER': str(tree.dst),
        'SYMLINK_MANIFEST_TARGET': MANIFEST_TARGET,
        'SYMLINK_TARGET_PREFIX': '',
        'SYMLINK_VERSION_SUFFIX': ' - 720p',
        'ENABLE_HW_ACCEL': 'false',
        'POLL_INTERVAL': '60',
    })
    child_code = (
        "import sys\n"
        f"sys.path.insert(0, {APP_DIR!r})\n"
        "import monitor\n"
        "wid = int(sys.argv[1]); count = int(sys.argv[2])\n"
        "for i in range(count):\n"
        "    monitor._manifest_add(f'mp-worker-{wid}-item-{i}.mkv')\n"
    )

    processes = [
        subprocess.Popen(
            [sys.executable, '-c', child_code, str(w), str(per_process)],
            env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        for w in range(process_count)
    ]
    for proc in processes:
        _out, err = proc.communicate(timeout=180)
        assert proc.returncode == 0, f'manifest worker failed: {err[-2000:]}'

    syms = read_manifest(tree.dst)['symlinks']
    expected = {
        f'mp-worker-{w}-item-{i}.mkv'
        for w in range(process_count) for i in range(per_process)
    }
    assert set(syms) == expected


# ── 4. Corrupt / unwritable manifest and atomicity ──────────────────────────


def test_corrupt_json_is_warned_and_repaired_by_the_next_write(tree, caplog):
    manifest_path = tree.dst / '.symlink-manifest.json'
    manifest_path.write_text('{this is definitely not json', encoding='utf-8')

    with caplog.at_level(logging.WARNING):
        monitor._manifest_add('Fresh - 720p.mkv')  # must not raise

    data = read_manifest(tree.dst)  # the file is valid again
    assert data['version'] == 1
    assert data['symlinks']['Fresh - 720p.mkv'] == \
        f'{MANIFEST_TARGET}/Fresh - 720p.mkv'
    assert any('corrupt' in record.message.lower() or 'manifest' in record.message.lower()
               for record in caplog.records)


@pytest.mark.parametrize('bad_content', [
    '["not", "an", "object"]',
    json.dumps({'version': 1, 'symlinks': ['not', 'a', 'dict']}),
    b'\xff\xfe\x00\x01not-json',
])
def test_malformed_manifest_shapes_are_rebuilt_at_startup(tree, caplog, bad_content):
    manifest_path = tree.dst / '.symlink-manifest.json'
    if isinstance(bad_content, bytes):
        manifest_path.write_bytes(bad_content)
    else:
        manifest_path.write_text(bad_content, encoding='utf-8')
    touch(tree.dst / 'Movie - 720p.mkv')

    with caplog.at_level(logging.WARNING):
        monitor._manifest_full_sync()  # must not raise

    data = read_manifest(tree.dst)
    assert 'Movie - 720p.mkv' in data['symlinks']
    assert any('manifest' in record.message.lower() for record in caplog.records)


def test_manifest_path_being_a_directory_does_not_block_delete(tree, caplog):
    # An unwritable/unusable manifest path: the manifest "file" is a directory.
    (tree.dst / '.symlink-manifest.json').mkdir()
    source = touch(tree.src / 'Movie.mkv')
    encode = touch(tree.dst / 'Movie - 720p.mkv')

    with caplog.at_level(logging.WARNING):
        monitor.delete_encoded_video(source)  # manifest remove must swallow

    assert not os.path.exists(encode)  # the actual cleanup still happened
    assert any('manifest' in record.message.lower() for record in caplog.records)


def test_write_failure_is_logged_and_never_propagates(tree, monkeypatch, caplog):
    monitor._manifest_add('A - 720p.mkv')  # publish a known-good manifest

    def fail_write(*_args, **_kwargs):
        raise OSError('simulated disk failure')

    monkeypatch.setattr(monitor, '_atomic_write_manifest', fail_write)

    with caplog.at_level(logging.WARNING):
        monitor._manifest_add('B - 720p.mkv')  # must not raise

    assert any('Manifest update failed' in record.message for record in caplog.records)
    # The last successfully published manifest is untouched.
    syms = read_manifest(tree.dst)['symlinks']
    assert 'A - 720p.mkv' in syms
    assert 'B - 720p.mkv' not in syms


def test_failed_atomic_replace_preserves_previous_json_and_removes_temp(tree, monkeypatch):
    path = os.path.join(str(tree.dst), '.symlink-manifest.json')
    monitor._atomic_write_manifest(path, {'old.mkv': f'{MANIFEST_TARGET}/old.mkv'})
    before = open(path, encoding='utf-8').read()

    def fail_replace(_src, _dst):
        raise OSError('replace denied')

    monkeypatch.setattr(monitor.os, 'replace', fail_replace)
    with pytest.raises(OSError):
        monitor._atomic_write_manifest(path, {'new.mkv': f'{MANIFEST_TARGET}/new.mkv'})

    # The previous manifest is still complete and byte-identical.
    assert open(path, encoding='utf-8').read() == before
    # The abandoned temp file was cleaned up (no half JSON left around).
    leftovers = [
        name for name in os.listdir(str(tree.dst))
        if name.startswith('.symlink-manifest.json.tmp-')
    ]
    assert leftovers == []


def test_unwritable_manifest_directory_warns_and_continues(tree, monkeypatch, caplog):
    def fail_makedirs(*_args, **_kwargs):
        raise OSError('cannot create manifest directory')

    monkeypatch.setattr(monitor.os, 'makedirs', fail_makedirs)
    with caplog.at_level(logging.WARNING):
        monitor._manifest_add('Movie - 720p.mkv')  # must not raise

    assert any('Manifest directory' in record.message for record in caplog.records)


if __name__ == '__main__':
    sys.exit(pytest.main([__file__, '-v']))
