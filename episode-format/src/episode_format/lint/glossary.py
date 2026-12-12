"""Find glossary terms a transcript spells wrong.

A glossary is a list of names and terms as they should be written, one per
line (`Term — note`). Every term is compared against every phrase of one to
five words on tape, and anything that is nearly the term is reported.

Suspect kinds:
  spelling     the same letters as the term, written differently ("U random" for urandom)
  sounds-like  a close fuzzy match (a name split in two, or one letter off)
  form         differs only in case or hyphenation; counted, and not a failure

A suspect that is right as it stands goes in `glossary-ignore.md` beside the
transcript, one `heard → term` per line (or just `heard`, to ignore it for
every term). Exit status: 0 when no spelling or sounds-like suspect is left,
1 otherwise.

A spoken line is a `>` line (the tape format) or a `**Name:**` paragraph (a
published transcript), by this module's own two patterns. The package's line
classifier and the grammar each read a label differently (a longer bold lead-in
is a speaker to the classifier; an indented `>` line is tape to the tokenizer),
and on real episode folders that changes which lines are checked.
"""

import json
import re
import sys
from difflib import SequenceMatcher
from pathlib import Path
from typing import Optional

FUZZY_MIN = 0.85     # SequenceMatcher ratio on letters-only keys
FUZZY_MIN_LEN = 9    # both keys at least this many letters: shorter words collide ("seeking"/"seeding")
MAX_EXTRA_WORDS = 1  # a candidate may run one word longer than the term (a name heard as two words)

TOKEN = re.compile(r"[\w/'.+&-]+")
SPEAKER = re.compile(r"^(?:>\s*)?(?:\*\*)?[A-Za-z][\w ._'-]{0,30}:(?:\*\*)?\s*")
# A spoken line: `> Sam:` on tape, or the published `**Sam:**` paragraph.
SPOKEN_LINE = re.compile(r"^(?:>|\*\*[A-Za-z][\w ._'-]{0,30}:\*\*)")


def key(s):
    return re.sub(r"[^0-9a-z]", "", s.lower())


def form(s):
    """Case/punctuation-insensitive spelling, where a hyphen may join or split a word:
    'Middle-Square method' == 'middle square method' and 'pseudo-random' == 'pseudorandom'.
    A bare space still matters — 'U random' is not 'urandom'."""
    return " ".join(re.sub(r"[^0-9a-z ]+", "", s.lower().replace("-", "")).split())


def forms_match(text, term):
    return form(text) == form(term) or form(text.replace("-", " ")) == form(term.replace("-", " "))


RESIDUAL_MIN = 0.7  # when candidate and term share words, the words that differ must still be this close


def residual_ok(text, term):
    """A candidate that shares words with the term is a real mishearing only if the words that
    differ sound alike: 'its software' ~ 'id Software' (its/id), but 'Kubernetes Did' is just
    'Kubernetes' followed by the next word, and 'Acme uh Rocket' is the term with a filler in it."""
    a = [key(w) for w in re.split(r"[^\w]+", text) if key(w)]
    b = [key(w) for w in re.split(r"[^\w]+", term) if key(w)]
    shared = [w for w in a if w in b]
    if not shared:
        return True
    ra = "".join(w for w in a if w not in shared)
    rb = "".join(w for w in b if w not in shared)
    if not ra or not rb:
        return False
    if len(ra) <= 3 and len(rb) <= 3 and ra[0] == rb[0]:
        return True  # short words that start alike: its/id
    return SequenceMatcher(None, ra, rb, autojunk=False).ratio() >= RESIDUAL_MIN


def load_glossary(path):
    terms = []
    for raw in path.read_text().splitlines():
        line = raw.strip().lstrip("-*").strip()
        if not line or line.startswith("#"):
            continue
        term = re.split(r"\s+[—–]\s+|\s+-\s+|:\s", line, maxsplit=1)[0].strip()
        if key(term):
            terms.append(term)
    return list(dict.fromkeys(terms))


def load_ignores(path):
    pairs, anywhere = set(), set()
    if path.exists():
        for raw in path.read_text().splitlines():
            line = raw.strip().lstrip("-*").strip()
            if not line or line.startswith("#"):
                continue
            if "→" in line:
                heard, term = (p.strip() for p in line.split("→", 1))
                pairs.add((key(heard), key(term)))
            else:
                anywhere.add(key(line))
    return pairs, anywhere


def transcript_tokens(path):
    """(line_no, token) for every word of every spoken line."""
    out = []
    for n, raw in enumerate(path.read_text().splitlines(), 1):
        if not SPOKEN_LINE.match(raw):
            continue
        body = SPEAKER.sub("", raw)
        for m in TOKEN.finditer(body):
            tok = m.group(0).strip(".'")
            if key(tok):
                out.append((n, tok))
    return out


def check(transcript, glossary, ignore_path):
    terms = load_glossary(glossary)
    term_keys = {key(t) for t in terms}
    ign_pairs, ign_any = load_ignores(ignore_path)
    toks = transcript_tokens(transcript)
    text_lines = transcript.read_text().splitlines()

    # Every 1..5-token phrase, by letters-only key.
    phrases = []  # (key, text, start_idx, end_idx)
    for i in range(len(toks)):
        words = []
        for j in range(i, min(i + 5, len(toks))):
            if j > i and toks[j][0] != toks[i][0]:
                break  # phrases never cross a line
            words.append(toks[j][1])
            text = " ".join(words)
            phrases.append((key(text), text, i, j))

    spoken = {t: 0 for t in terms}
    by_len = {}
    for ph in phrases:
        by_len.setdefault(len(ph[0]), []).append(ph)

    suspects = []
    for term in terms:
        tk, tn = key(term), len(term.split())
        hits = []
        for L in range(len(tk) - 3, len(tk) + 4):
            for pk, text, i, j in by_len.get(L, ()):
                n_words = j - i + 1
                if n_words > tn + MAX_EXTRA_WORDS:
                    continue
                if pk == tk:
                    if text == term:
                        spoken[term] += 1
                        continue
                    kind = "form" if forms_match(text, term) else "spelling"
                    score = 1.0
                elif len(tk) >= FUZZY_MIN_LEN and len(pk) >= FUZZY_MIN_LEN and pk[0] == tk[0]:
                    if pk in term_keys:
                        continue  # it's another glossary term, spelled right
                    sm = SequenceMatcher(None, pk, tk, autojunk=False)
                    if sm.real_quick_ratio() < FUZZY_MIN or sm.quick_ratio() < FUZZY_MIN:
                        continue
                    score = sm.ratio()
                    if score < FUZZY_MIN:
                        continue
                    kind = "sounds-like"
                else:
                    continue
                if (pk, tk) in ign_pairs or pk in ign_any:
                    continue
                if kind == "sounds-like" and (term.lower() in text.lower() or text.lower() in term.lower()
                                              or not residual_ok(text, term)):
                    continue  # the term plus a neighbouring word, or a short form of it
                hits.append((score, kind, text, i, j))
        # One report per stretch of tape: best-scoring candidate wins overlapping spans.
        taken = set()
        for score, kind, text, i, j in sorted(hits, key=lambda h: (-h[0], h[4] - h[3])):
            span = set(range(i, j + 1))
            if span & taken:
                continue
            taken |= span
            line = toks[i][0]
            suspects.append({
                "term": term, "heard": text, "kind": kind, "score": round(score, 3),
                "line": line, "context": SPEAKER.sub("", text_lines[line - 1])[:140],
            })
        if spoken[term] == 0 and any(s["term"] == term and s["kind"] == "form" for s in suspects):
            spoken[term] = -1  # said, just in a different form
    suspects.sort(key=lambda s: (s["line"], s["term"]))
    unspoken = [t for t, c in spoken.items() if c == 0 and not any(s["term"] == t for s in suspects)]
    return suspects, unspoken, len(terms)


def run(transcript: Path, glossary: Optional[Path] = None, ignore: Optional[Path] = None,
        unspoken_too: bool = False, forms: bool = False, as_json: bool = False) -> int:
    """Print the suspects in transcript. The glossary and the ignore file
    default to glossary.md and glossary-ignore.md beside it."""
    glossary = glossary or transcript.with_name("glossary.md")
    ignore = ignore or transcript.with_name("glossary-ignore.md")
    if not glossary.exists():
        print(f"no glossary at {glossary}", file=sys.stderr)
        return 1

    suspects, unspoken, n_terms = check(transcript, glossary, ignore)
    failing = [s for s in suspects if s["kind"] != "form"]
    if as_json:
        print(json.dumps({"suspects": suspects, "unspoken": unspoken, "terms": n_terms,
                          "failing": len(failing)}, indent=2))
        return 1 if failing else 0

    for kind in ("spelling", "sounds-like", "form"):
        rows = [s for s in suspects if s["kind"] == kind]
        if not rows:
            continue
        if kind == "form" and not forms:
            print(f"\nform ({len(rows)}) — case/hyphen-only differences, informational (--forms to list)")
            continue
        print(f"\n{kind} ({len(rows)}){'  — informational' if kind == 'form' else ''}")
        for s in rows:
            print(f"  L{s['line']:<5} {s['heard']!r:28} → {s['term']!r:24} {s['context']}")
    if unspoken_too:
        print(f"\nunspoken ({len(unspoken)} of {n_terms} glossary terms never said on tape)")
        for t in unspoken:
            print(f"  {t}")
    print(f"\n{'✗' if failing else '✓'} {len(failing)} suspect(s) to fix or ignore "
          f"({ignore.name}); {len(unspoken)} of {n_terms} glossary terms unspoken")
    return 1 if failing else 0
