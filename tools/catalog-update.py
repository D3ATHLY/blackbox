#!/usr/bin/env python3
r"""Write catalog-update.json: what the catalog tools changed in native/data since a baseline.

    python -P tools/catalog-update.py --base <commit|tag> --out <file> [--max-mb 8]

`.github/workflows/catalog.yml` runs the importers on a checkout, then this, against the commit the
players already have (the last release, or the last published update). The app
(`native/state/catalog-update.js`) applies it on its next launch; the release and page files it names
are read in place of the build's.

Unlike the store this was adapted from, the update carries **no app version**: a catalog change is
game data and applies to whichever build reads it. That is what lets a game be added, edited or
removed without shipping an app update.

It holds

    format     1
    base       the commit the delta is computed against
    generated  when, in UTC
    games      every catalog entry added or changed, whole, with the block it belongs in
               ({"block": "games" | "twins", "line": {...}})
    removed    the ids of the entries gone
    releases   {id: [records]} for every release file added or changed (null: removed)
    pages      {id: page} for every page file added or changed (null: removed)

An update over --max-mb is not written, with a warning: the checkout then holds more than is sane to
push, and the next run folds it in.
"""
import argparse
import datetime
import json
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = 'native/data'
CATALOG = f'{DATA}/catalog.js'
# catalog.js is generated with `export const games = [`; older snapshots used `var`.
BLOCK = re.compile(r'^\s*(?:export\s+)?(?:const|var)\s+(\w+)\s*=\s*\[$')
# An entry line. prepare.mjs writes compact JSON (`{"id":"PPSA...`), the upstream snapshot spaced it
# (`{ "id": "PPSA...`); both must match or the delta silently comes out empty.
ID = re.compile(r'^\s*\{\s*"id":\s*"([^"]+)"')


def git(*args):
    # check=True is deliberate: a failed git call must fail the run, not produce an empty delta.
    return subprocess.run(['git', '-C', ROOT, *args], capture_output=True, check=True).stdout


def entries(text):
    """{id: (block, line text)} for every catalog entry."""
    out, block = {}, None
    for line in text.split('\n'):
        opened = BLOCK.match(line)
        if opened:
            block = opened.group(1)
            continue
        found = ID.match(line)
        if found and block in ('games', 'twins'):
            out[found.group(1)] = (block, line.strip().rstrip(','))
    return out


def parse(line):
    return json.loads(line)


def safe_parse(line):
    """The entry, or None when its line is not JSON.

    A bundled entry may name an imported asset instead of a URL (`"logo": gtaViLogo`, the GTA VI entry
    the app carries in its own bundle). That line can never travel in a delta, and it never needs to:
    the player already has it. Skipping it leaves the bundled entry alone instead of failing the run.
    """
    try:
        return parse(line)
    except json.JSONDecodeError:
        return None


def changed_files(base, folder):
    """{id: content or None} for the files of native/data/<folder> that differ from the base."""
    path = f'{DATA}/{folder}'
    names = set(git('diff', '--name-only', base, '--', path).decode('utf-8').split())
    names |= set(git('ls-files', '--others', '--exclude-standard', '--', path).decode('utf-8').split())
    out = {}
    for name in sorted(names):
        if not name.endswith('.json'):
            continue
        full = os.path.join(ROOT, name)
        out[os.path.basename(name)[:-5]] = json.load(open(full, encoding='utf-8')) if os.path.exists(full) else None
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--base', required=True, help='the commit the delta is computed against')
    parser.add_argument('--out', required=True)
    parser.add_argument('--max-mb', type=float, default=3.5,
                        help='cap for the delta; the console refuses anything over 4 MiB')
    args = parser.parse_args()

    base = git('rev-parse', f'{args.base}^{{commit}}').decode().strip()
    before = entries(git('show', f'{base}:{CATALOG}').decode('utf-8'))
    after = entries(open(os.path.join(ROOT, CATALOG), encoding='utf-8').read())

    games = []
    for game_id, (block, line) in after.items():
        if before.get(game_id) == (block, line):
            continue
        parsed = safe_parse(line)
        if parsed is None:
            print(f'skipping {game_id}: its line names a bundled asset, so it stays in the bundle')
            continue
        games.append({'block': block, 'line': parsed})
    update = {
        'format': 1,
        'base': base,
        'generated': datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'games': games,
        'removed': sorted(game_id for game_id in before if game_id not in after),
        'releases': changed_files(base, 'releases'),
        'pages': changed_files(base, 'pages'),
    }

    body = json.dumps(update, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    added = sum(1 for game in games if game['line']['id'] not in before)
    removed = len(update['removed'])
    print(f'delta {base[:7]}: {added} added, {len(games) - added} changed, {removed} removed, '
          f'{len(update["releases"])} release files, {len(update["pages"])} pages, {len(body) / 1048576:.2f} MB')

    if len(body) > args.max_mb * 1048576:
        print(f'::warning::the update is over {args.max_mb} MB, not published; the next run folds it in')
        return 1

    if not games and not removed and not update['releases'] and not update['pages']:
        print('nothing changed')
        return 2

    with open(args.out, 'wb') as handle:
        handle.write(body)
    return 0


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    sys.exit(main())
