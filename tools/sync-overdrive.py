#!/usr/bin/env python3
"""Copy MyLuxy/overdrive's published catalog into this tree's native/data.

The upstream repository is the single catalog source (CLAUDE.md): app/data/catalog.js holds one JSON
entry per game, app/data/releases/<id>.json its download sources and app/data/pages/<id>.json its
about text. Its nightly job writes them; this fetches the whole tree in one request (the tarball,
not thousands of raw files) and replaces native/data with it, so the delta tool has something to
diff against the shipped snapshot.

    python3 tools/sync-overdrive.py [--repo MyLuxy/overdrive] [--branch main] [--out .]
"""
import argparse
import io
import os
import shutil
import sys
import tarfile
import urllib.request
from urllib.error import HTTPError

USER_AGENT = 'BlackBox-catalog-sync'


def download(repo: str, branch: str) -> bytes:
    url = f'https://codeload.github.com/{repo}/tar.gz/refs/heads/{branch}'
    request = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=600) as response:
            return response.read()
    except HTTPError as error:
        raise SystemExit(f'{url}: HTTP {error.code}')


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--repo', default='MyLuxy/overdrive')
    parser.add_argument('--branch', default='main')
    parser.add_argument('--out', default='.', help='the folder holding native/data')
    args = parser.parse_args()

    archive = download(args.repo, args.branch)
    print(f'{args.repo}@{args.branch}: {len(archive) / 1048576:.1f} MB')

    target = os.path.join(args.out, 'native', 'data')
    staging = target + '.incoming'
    shutil.rmtree(staging, ignore_errors=True)
    os.makedirs(staging)

    copied = 0
    with tarfile.open(fileobj=io.BytesIO(archive), mode='r:gz') as tar:
        for member in tar:
            # <root>/app/data/... - the root folder is the branch name with random suffixes.
            parts = member.name.split('/')
            if len(parts) < 4 or parts[1] != 'app' or parts[2] != 'data' or not member.isfile():
                continue
            relative = '/'.join(parts[3:])
            if not relative.endswith(('.js', '.json')):
                continue
            destination = os.path.join(staging, relative)
            os.makedirs(os.path.dirname(destination) or staging, exist_ok=True)
            source = tar.extractfile(member)
            if source is None:
                continue
            with open(destination, 'wb') as handle:
                shutil.copyfileobj(source, handle)
            copied += 1

    if copied < 1000:
        raise SystemExit(f'only {copied} files in the archive; refusing to replace native/data')

    # The bundled catalog keeps this app's two-line header; nothing else about the file is ours.
    catalog = os.path.join(staging, 'catalog.js')
    if os.path.exists(catalog):
        with open(catalog, encoding='utf-8') as handle:
            text = handle.read()
        with open(catalog, 'w', encoding='utf-8', newline='\n') as handle:
            handle.write("// ../pub-game-store/native/data/catalog.js\n"
                         "// reconstructed from the esbuild bundle in eboot.bin\n\n" + text)

    shutil.rmtree(target, ignore_errors=True)
    os.replace(staging, target)
    print(f'native/data: {copied} files')
    return 0


if __name__ == '__main__':
    sys.exit(main())
