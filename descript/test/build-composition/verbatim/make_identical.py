#!/usr/bin/env python3
"""Identical-phrases stress set: phrases the recording contains verbatim more than once. Each draft
line is one occurrence (chosen at random, usually not the first), lines in time order, so the only
thing telling the matcher which occurrence we mean is position (today) or an anchor (window).

    python3 make_identical.py   → identical.json + identical-draft.md (lines end {@start})
"""
import json, os, random, re
HERE = os.path.dirname(os.path.abspath(__file__))
W = json.load(open(os.path.join(HERE, '..', 'alignment-116.json')))['combined']
norm = lambda w: re.sub(r"[^a-z0-9']", '', w.lower())
N = [norm(x['word']) for x in W]
random.seed(11)
occ = {}
for n in (6, 5, 4):
    for i in range(len(N) - n):
        key = tuple(N[i:i + n])
        if any(W[k + 1]['startTime'] - W[k]['endTime'] > 0.8 for k in range(i, i + n - 1)): continue
        occ.setdefault(key, []).append(i)
reps = {k: v for k, v in occ.items() if len(v) >= 2 and len(set(k)) >= 3 and v[-1] - v[0] > len(k)}
picked, used = [], set()
for k, v in sorted(reps.items(), key=lambda kv: -len(kv[0])):
    if any(p in used for i in v for p in range(i, i + len(k))): continue
    i = random.choice(v); n = len(k)
    for j in v: used.update(range(j, j + n))
    picked.append({'text': ' '.join(W[x]['word'] for x in range(i, i + n)), 'start_idx': i, 'end_idx': i + n - 1,
                   'start': W[i]['startTime'], 'end': W[i + n - 1]['endTime'], 'tag': f'identical-{v.index(i) + 1}of{len(v)}',
                   'takes': [[j, j + n - 1] for j in v]})
picked.sort(key=lambda l: l['start'])
json.dump({'lines': picked}, open(os.path.join(HERE, 'identical.json'), 'w'), indent=1)
open(os.path.join(HERE, 'identical-draft.md'), 'w').write('# Identical takes\n\n' + '\n\n'.join(f"> Guest: {l['text']} {{@{l['start']:.2f}}}" for l in picked) + '\n')
print(len(picked), 'lines;', sum(not l['tag'].startswith('identical-1of') for l in picked), 'point at a non-first occurrence')
for l in picked[:8]: print(' ', l['tag'], round(l['start']), '|', l['text'], '| at', [round(W[s]['startTime']) for s, _ in l['takes']])
