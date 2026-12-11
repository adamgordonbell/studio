#!/usr/bin/env python3
"""Build the verbatim fixture: a draft made of the recording's own words, the way a take-picking
edit produces one (keep the last take of each repeated line), with exact ground truth.

    python3 make_fixture.py            → draft.md, draft-anchored.md (lines end {@start}), fixture.json

Source: ../alignment-116.json (a two-speaker interview), first WINDOW seconds. Utterances = runs of
words split at pauses > GAP s, then split again at their widest inner pause until none is longer
than MAX_WORDS (an interview answer runs for minutes; a draft line doesn't). Repeat clusters =
utterances that share most of their word trigrams. The draft keeps the LAST member of each cluster
(plus unique utterances), in recording order, except for a few deliberate cases tagged in
fixture.json:
  earlier-take : keeps the FIRST member instead (a better early take)
  moved        : the line is moved later in the draft (out of order)
"""
import json, os, random, re
HERE = os.path.dirname(os.path.abspath(__file__))
A = json.load(open(os.path.join(HERE, '..', 'alignment-116.json')))
W = A['combined']
GAP, MIN_WORDS, MAX_WORDS, SIM, WINDOW = 0.5, 5, 40, 0.5, 1800.0
random.seed(7)

norm = lambda w: re.sub(r"[^a-z0-9']", '', w.lower())
END = next(i for i, w in enumerate(W) if w['startTime'] > WINDOW)
runs, cur = [], [0]
for i in range(1, END):
    if W[i]['startTime'] - W[i - 1]['endTime'] > GAP: runs.append((cur[0], cur[-1])); cur = [i]
    else: cur.append(i)
runs.append((cur[0], cur[-1]))

def split(s, e):
    if e - s + 1 <= MAX_WORDS: return [(s, e)]
    lo, hi = s + MIN_WORDS, e - MIN_WORDS + 1                 # both halves keep MIN_WORDS
    k = max(range(lo, hi + 1), key=lambda i: W[i]['startTime'] - W[i - 1]['endTime'])
    return split(s, k - 1) + split(k, e)
utts = [u for r in runs for u in split(*r) if u[1] - u[0] + 1 >= MIN_WORDS]

def grams(u):
    t = [norm(W[k]['word']) for k in range(u[0], u[1] + 1)]
    return {tuple(t[k:k + 3]) for k in range(len(t) - 2)}
G = [grams(u) for u in utts]
parent = list(range(len(utts)))
def find(x):
    while parent[x] != x: parent[x] = parent[parent[x]]; x = parent[x]
    return x
for a in range(len(utts)):
    for b in range(a + 1, min(len(utts), a + 40)):          # repeats sit near each other
        if G[a] and G[b] and len(G[a] & G[b]) / min(len(G[a]), len(G[b])) >= SIM:
            parent[find(b)] = find(a)
clusters = {}
for k in range(len(utts)): clusters.setdefault(find(k), []).append(k)
clusters = sorted(clusters.values(), key=lambda c: utts[c[-1]][0])

multi = [c for c in clusters if len(c) > 1]
earlier = set(map(id, random.sample(multi, min(4, len(multi)))))
lines = []
for c in clusters:
    tag = 'earlier-take' if id(c) in earlier else ('retake' if len(c) > 1 else 'unique')
    keep = c[0] if tag == 'earlier-take' else c[-1]
    s, e = utts[keep]
    lines.append({'text': ' '.join(W[k]['word'] for k in range(s, e + 1)), 'start_idx': s, 'end_idx': e,
                  'start': W[s]['startTime'], 'end': W[e]['endTime'], 'tag': tag,
                  'takes': [[utts[m][0], utts[m][1]] for m in c]})
# out of order: move 4 lines ~10 lines later
for k in sorted(random.sample(range(20, len(lines) - 20), 4), reverse=True):
    ln = lines.pop(k); ln['tag'] += '+moved'; lines.insert(k + 10, ln)

json.dump({'source': 'alignment-116.json', 'gap': GAP, 'window': WINDOW, 'lines': lines},
          open(os.path.join(HERE, 'fixture.json'), 'w'), indent=1)
open(os.path.join(HERE, 'draft.md'), 'w').write('# Verbatim\n\n' + '\n\n'.join(f"> Guest: {l['text']}" for l in lines) + '\n')
open(os.path.join(HERE, 'draft-anchored.md'), 'w').write('# Verbatim (anchored)\n\n' + '\n\n'.join(f"> Guest: {l['text']} {{@{l['start']:.2f}}}" for l in lines) + '\n')
from collections import Counter
print(len(utts), 'utterances,', len(clusters), 'lines,', Counter(l['tag'] for l in lines))
print('cluster sizes:', Counter(len(c) for c in clusters))
