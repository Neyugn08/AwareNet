"""Build KNOWN_GAMBLING_DOMAINS in extension/gambling-host.js (P150).

Source: registrable domains of gambling_operator rows in training/data/*.jsonl (the FIRST URL in
`notes`, like train.py's site_domain) plus training/urls_operators_top100.txt. Writes the list
between the BEGIN/END markers. Run: python3 training/hijack_eval/build_known_domains.py
"""
import glob
import json
import re
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[2]
MODULE = ROOT / 'extension' / 'gambling-host.js'
URL_RE = re.compile(r'https?://[^\s,;)\]"\']+')
SECOND_LEVEL = re.compile(r'^(co|com|net|org|gov|edu|ac|or|ne|go|gob|nic)$')
# Never list: shared platforms, and hosts whose operator rows are one page, not the whole site.
EXCLUDE = {'google.com', 'facebook.com', 'wikipedia.org', 'centrivo.eu'}  # centrivo.eu: one affiliate subdomain


def registrable(host):
    host = host.lower().rstrip('.')
    host = re.sub(r'^www\d*\.', '', host)
    labels = [x for x in host.split('.') if x]
    if len(labels) < 2:
        return None
    n = 2 if len(labels) >= 3 and len(labels[-1]) == 2 and SECOND_LEVEL.match(labels[-2]) else 1
    return '.'.join(labels[-(n + 1):])


def operator_hosts():
    hosts = set()
    for path in sorted(glob.glob(str(ROOT / 'training' / 'data' / '*.jsonl'))):
        if '.bak' in path:
            continue
        for line in open(path, encoding='utf-8'):
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if row.get('label') != 'gambling_operator':
                continue
            m = URL_RE.search(row.get('notes') or '')
            if m and urlparse(m.group(0)).hostname:
                hosts.add(urlparse(m.group(0)).hostname)
    for line in open(ROOT / 'training' / 'urls_operators_top100.txt', encoding='utf-8'):
        line = line.strip()
        if line and not line.startswith('#') and urlparse(line).hostname:
            hosts.add(urlparse(line).hostname)
    return hosts


def main():
    domains = sorted({d for d in map(registrable, operator_hosts()) if d and d not in EXCLUDE})
    body = []
    line = '  '
    for d in domains:
        item = f"'{d}', "
        if len(line) + len(item) > 100:
            body.append(line.rstrip())
            line = '  '
        line += item
    body.append(line.rstrip().rstrip(','))
    src = MODULE.read_text(encoding='utf-8')
    start = src.index('// BEGIN KNOWN_GAMBLING_DOMAINS')
    start = src.index('\n', start) + 1
    end = src.index('  // END KNOWN_GAMBLING_DOMAINS')
    MODULE.write_text(src[:start] + '\n'.join(body) + '\n' + src[end:], encoding='utf-8')
    print(f'{len(domains)} domains written to {MODULE.relative_to(ROOT)}')


if __name__ == '__main__':
    main()
