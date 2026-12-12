import re
from dataclasses import dataclass
from typing import List, Optional, Tuple

SPEAKER_LABEL_RE = r"^\*\*([^:*][^*]*?):\*\*"
# The `> adam:` form emitted by `descript dump --sequence`. SPEAKER_LABEL_RE
# above only knows the older bold form (**Adam:**).
PLAIN_SPEAKER_LABEL_RE = r"^([A-Za-z][A-Za-z0-9 ._'-]{0,30}):"
TIMESTAMPED_SPEAKER_LABEL_RE = r"^\*\*([^:*][^*]*?):\*\*<!--\(\d\d:\d\d\)-->"


def classify_line(line: str) -> str:
    stripped = line.strip()
    if not stripped or stripped == ">":
        return "blank"
    if stripped.startswith("##") or stripped.startswith("#"):
        return "heading"
    if stripped.startswith("<!--"):
        return "comment"
    if stripped.startswith("> **") and ":**" in stripped:
        return "quote_speaker"
    if stripped.startswith(">"):
        return "quote_cont"
    if re.match(SPEAKER_LABEL_RE, stripped):
        return "narration_speaker"
    return "narration"


def classify_line_extended(line: str) -> str:
    stripped = line.strip()
    if not stripped or stripped == ">":
        return "blank"
    if stripped.startswith("##") or stripped.startswith("#"):
        return "heading"
    if stripped.startswith("<!--"):
        return "comment"
    if stripped.startswith("> **") and ":**" in stripped:
        return "quote_speaker"
    if stripped.startswith(">"):
        return "quote_cont"
    if re.match(TIMESTAMPED_SPEAKER_LABEL_RE, stripped):
        return "timestamped_speaker"
    if re.match(SPEAKER_LABEL_RE + r"\s*$", stripped):
        return "speaker_only_line"
    if re.match(SPEAKER_LABEL_RE, stripped):
        return "narration_speaker"
    if re.match(r"^<!--\(\d\d:\d\d\)-->$", stripped):
        return "timestamp_only"
    return "narration"


def get_text_content(line: str) -> str:
    stripped = line.strip()
    stripped = re.sub(r"^>\s*", "", stripped)
    stripped = re.sub(SPEAKER_LABEL_RE + r"\s*", "", stripped)
    stripped = re.sub(r"<!--\(\d\d:\d\d\)-->", "", stripped)
    stripped = re.sub(r"\{\{<[^>]*>\}\}", "", stripped)
    stripped = re.sub(r"\{\{</[^>]*>\}\}", "", stripped)
    return stripped.strip()


def get_paragraph_text(lines: List[str]) -> str:
    parts = []
    for line in lines:
        text = get_text_content(line)
        if text:
            parts.append(text)
    return " ".join(parts)


def extract_speaker_name(line: str) -> str | None:
    stripped = line.strip()
    stripped = re.sub(r"^>\s*", "", stripped)
    m = re.match(SPEAKER_LABEL_RE, stripped)
    return m.group(1) if m else None


@dataclass
class PublishedTurn:
    """One paragraph of a published transcript, with who says it."""
    line_no: int              # of its first line
    kind: str                 # "heading", "speech", "narration" or "quoted"
    speaker: Optional[str]    # who speaks it, or reads the quoted material aloud
    text: str


def read_published(content: str) -> List[PublishedTurn]:
    """The paragraphs of a published transcript (transcript_with_times.md),
    each with its speaker.

    This is the publish format, not the tape format the document grammar
    reads. Here a speaker is `**Name:** text`, and `>` is a Markdown
    blockquote:

      **Name:** text         speech by Name
      **Name:**              an empty label: Name reads what follows
      > text                 after either of those: quoted material (an
                             abstract, a letter, the rules of a prize), read
                             by Name. kind "quoted"
      > **Name:** text       a narrated episode's tape: speech by Name
      > text                 after that: Name's turn carries on. kind "speech"
      plain text             narration; it ends any of the above

    A heading also ends them. Comments, timestamps and shortcodes are dropped
    from the text.
    """
    turns: List[PublishedTurn] = []
    current: Optional[PublishedTurn] = None
    current_quote = False            # current is made of `>` lines
    reader: Optional[str] = None     # last `**Name:**`: reads a blockquote that follows
    tape: Optional[str] = None       # last `> **Name:**`: a `> text` paragraph carries on

    def flush() -> None:
        nonlocal current
        if current is not None and (current.text or current.kind == "heading"):
            turns.append(current)
        current = None

    for line_no, line in enumerate(content.split("\n"), start=1):
        kind = classify_line_extended(line)
        text = get_text_content(line)
        if kind in ("blank", "comment", "timestamp_only"):
            flush()
        elif kind == "heading":
            flush()
            title = re.sub(r"<!--.*?-->", "", line.strip().lstrip("#")).strip().strip("*").strip()
            turns.append(PublishedTurn(line_no, "heading", None, title))
            reader = tape = None
        elif kind == "speaker_only_line":
            flush()
            reader, tape = extract_speaker_name(line), None
        elif kind in ("narration_speaker", "timestamped_speaker"):
            flush()
            reader, tape = extract_speaker_name(line), None
            current, current_quote = PublishedTurn(line_no, "speech", reader, text), False
        elif kind == "quote_speaker":
            flush()
            tape, reader = extract_speaker_name(line), None
            current, current_quote = PublishedTurn(line_no, "speech", tape, text), True
        elif kind == "quote_cont":
            if current is not None and current_quote:
                current.text = f"{current.text} {text}".strip()
            else:
                flush()
                if tape is not None:
                    current = PublishedTurn(line_no, "speech", tape, text)
                else:
                    current = PublishedTurn(line_no, "quoted", reader, text)
                current_quote = True
        else:  # narration
            if current is not None and not current_quote:
                current.text = f"{current.text} {text}".strip()
            else:
                flush()
                reader = tape = None
                current, current_quote = PublishedTurn(line_no, "narration", None, text), False
    flush()
    return turns


def check_capitalization(text: str, line_no: int) -> List[Tuple[int, str]]:
    issues: List[Tuple[int, str]] = []
    # Strip a PLAIN speaker label ("adam: ...") before judging the first word.
    # Without this the check reads the lowercase speaker tag as the sentence
    # start, so EVERY line reports 'Starts lowercase' and the real signal drowns.
    #
    # Note the tempting non-fix: capitalising the speaker names silences this,
    # but only by blinding the check to the real first word. The false
    # positives would become false negatives, and a lowercased sentence start
    # is precisely what this check exists to catch.
    cleaned = re.sub(PLAIN_SPEAKER_LABEL_RE + r"\s*", "", text.strip())
    cleaned = re.sub(r'^[~"\'`*_]+', "", cleaned)
    if cleaned and cleaned[0].islower():
        preview = text[:60]
        issues.append((line_no, f'Starts lowercase: "{preview}"'))
    return issues


def check_ending_punctuation(text: str, line_no: int) -> List[Tuple[int, str]]:
    issues: List[Tuple[int, str]] = []
    cleaned = re.sub(r'[~"\'`*_“”«»]+$', "", text.rstrip())
    if not cleaned:
        return issues
    if not re.search(r'[.?!:"\-–—…]$', cleaned):
        preview = text[-60:].strip()
        issues.append((line_no, f'No ending punctuation: "...{preview}"'))
    return issues


def check_mid_sentence_periods(text: str, line_no: int) -> List[Tuple[int, str]]:
    issues: List[Tuple[int, str]] = []
    matches = list(re.finditer(r"\. ([a-z])", text))
    for m in matches:
        before = text[max(0, m.start() - 10) : m.start() + 1]
        if any(
            abbr in before.lower()
            for abbr in [
                "mr.",
                "mrs.",
                "ms.",
                "dr.",
                "vs.",
                "etc.",
                "i.e.",
                "e.g.",
                "st.",
                "jr.",
                "sr.",
            ]
        ):
            continue
        context = text[max(0, m.start() - 15) : m.end() + 15]
        issues.append((line_no, f'Lowercase after period: "...{context}..."'))
    return issues


def group_paragraphs(lines: List[str]) -> List[Tuple[int, List[str]]]:
    paragraphs: List[Tuple[int, List[str]]] = []
    current_para: List[str] = []
    current_start = 0

    for i, line in enumerate(lines):
        line_type = classify_line(line)
        if line_type == "blank":
            if current_para:
                paragraphs.append((current_start, current_para))
                current_para = []
        elif line_type in ("heading", "comment"):
            if current_para:
                paragraphs.append((current_start, current_para))
                current_para = []
        else:
            if not current_para:
                current_start = i + 1
            current_para.append(line)

    if current_para:
        paragraphs.append((current_start, current_para))

    return paragraphs


# Words that are only ever capitalized at a sentence start. A capital on one of
# these mid-sentence is the mirror image of the lowercase-after-period defect:
# Descript cut into a sentence, and the old sentence's opening capital was left
# stranded ("...replaced them with a pointer back. And then it So it's...").
# Deliberately closed-class + high-frequency conversational words only — an
# unknown capitalized word is a candidate proper noun, not an error.
STRANDED_CAPITAL_WORDS = {
    "and", "but", "or", "so", "because", "if", "when", "while", "then", "than",
    "that", "this", "these", "those", "the", "a", "an", "as", "at", "by", "for",
    "from", "in", "into", "of", "on", "to", "with", "without", "about", "over",
    "it", "its", "he", "she", "they", "them", "we", "us", "you", "your", "our",
    "their", "his", "her", "my", "me", "i",
    "is", "was", "were", "are", "be", "been", "being", "have", "has", "had",
    "do", "does", "did", "can", "could", "would", "should", "will", "shall",
    "may", "might", "must",
    "what", "which", "who", "whom", "whose", "where", "why", "how",
    "yeah", "yes", "no", "oh", "okay", "ok", "well", "like", "just", "now",
    "here", "there", "not", "also", "actually", "really", "maybe", "right",
    "some", "any", "all", "one", "two", "more", "most", "much", "many",
    # Common verbs. Descript strands these too ("we like to just Let it run",
    # "we Guess it got lost", "we Didn't think"), and they were slipping through
    # as glossary candidates instead of being flagged. "go" is deliberately
    # absent — Go the language is a real mid-sentence capital.
    "let", "get", "got", "come", "came", "take", "took", "tell", "told",
    "say", "said", "see", "saw", "want", "need", "put", "give", "gave",
    "keep", "guess", "didn't", "doesn't", "don't", "won't", "isn't",
    "look", "feel", "seem", "try", "use", "find", "make", "made", "work",
}


def glossary_tokens(glossary_path) -> set:
    """Every word appearing in glossary.md, lowercased.

    Token-level rather than phrase-level on purpose: "Bell Labs" should protect
    a bare "Labs", and matching whole phrases would miss it.
    """
    tokens: set = set()
    if glossary_path is None:
        return tokens
    try:
        text = open(glossary_path).read()
    except OSError:
        return tokens
    for word in re.findall(r"[A-Za-z0-9'+.-]+", text):
        tokens.add(word.lower())
    return tokens


def check_stranded_capitals(
    text: str, line_no: int, glossary: set
) -> Tuple[List[Tuple[int, str]], List[str]]:
    """Mid-sentence capitals. Returns (issues, glossary_candidates).

    A capitalized word is an ISSUE only when it is a common word that has no
    business being capitalized mid-sentence. Anything else capitalized and
    absent from the glossary is reported as a CANDIDATE for the glossary — the
    caller decides whether it is a proper noun worth pinning.
    """
    issues: List[Tuple[int, str]] = []
    candidates: List[str] = []
    for m in re.finditer(r"\b[A-Z][a-z]+\b", text):
        before = text[: m.start()]
        # a real sentence start: paragraph opening, after terminal punctuation,
        # or opening a quote
        if not before.strip() or re.search(r'[.?!:]\s+$|["“‘(]\s*$', before):
            continue
        # Descript writes a restart as "--"/"—"/"..."; the speaker began a new
        # sentence there, so the capital is correct ("...if I run it on-- Okay,")
        if re.search(r"(--|—|\.\.\.|…)\s*$", before):
            continue
        # inside a title-case run the capital belongs to the title, not a
        # sentence ("the Row, Row, Row Your Boat song")
        if re.search(r"\b[A-Z][a-z]*[,]?\s+$", before):
            continue
        word = m.group(0)
        if word.lower() in glossary:
            continue
        if word.lower() in STRANDED_CAPITAL_WORDS:
            start = max(0, m.start() - 30)
            issues.append(
                (line_no, f'Stranded capital "{word}": "...{text[start:m.end() + 20]}..."')
            )
        else:
            candidates.append(word)
    return issues, candidates


# Words that carry no information on the page. Used to tell an ABANDONED stub
# ("And...", "And so...") from a real short turn ("The Long Walk.", "1977.").
TURN_FUNCTION_WORDS = set("""
and so but or the a an it its it's that this then i we you he she they me us them
my your our their is was were are be been am do does did have has had will would
could should can may might must to of in on at by for with from just like well oh
um uh okay ok if when because cause 'cause there here not no yes yeah very really
all up out back go going gonna get got we'll i'll it'll that's there's i'm you're
we're they're don't
""".split())


def classify_short_turn(text: str, max_words: int = 5) -> str:
    """Classify a short paragraph: 'abandoned', 'backchannel', or 'content'.

    Descript's crosstalk merger leaves stubs where a speaker started a thought
    and was talked over — "**Adam:** And..." / "**Sam:** And so...". They read
    as noise on the page and published episodes contain none.

    A stub is: short, made entirely of function words, AND left hanging by an
    ellipsis or dash. Drop the hanging requirement and you would also delete
    "Yeah." and "Okay." — genuine conversational beats that published
    transcripts keep. Require a content word and
    "The Long Walk." survives as an answer, which is the point.
    """
    words = text.split()
    if len(words) > max_words:
        return "content"
    lexemes = [w for w in re.findall(r"[A-Za-z']+", text.lower())
               if w not in TURN_FUNCTION_WORDS]
    if lexemes:
        return "content"
    if re.search(r"(\.\.\.|…|--|-|—)\s*$", text.strip()):
        return "abandoned"
    return "backchannel"


def find_shred_zones(turns: List[Tuple[int, str, str]],
                     min_len: int = 3) -> List[Tuple[int, int]]:
    """Runs of turns where two speakers talk over each other.

    Overlapping speech transcribes as alternating fragments: one sentence gets
    cut in half and the other speaker's words are spliced into the gap. A
    listener hears two simultaneous statements and follows both; a reader gets
    interleaved confetti:

        Sam:  Oh, wow.
        Adam: And...
        Sam:  And so...
        Adam: And it breaks the rule... and to wait...
        Adam: Seven days on the one machine in the building...

    Adam's "to wait..." and "Seven days on the..." are ONE sentence. The repair
    is to de-interleave — regroup each speaker's fragments in order — which is
    a judgement call, so this only POINTS at the zone and leaves the rewrite to
    a person.

    A zone is a maximal run of consecutive FRAGMENTARY turns (left hanging by
    an ellipsis/dash, or three words or fewer) that is at least min_len long and
    involves more than one speaker. Keying on fragment density rather than
    speaker alternation matters: ordinary dialogue alternates constantly, so
    alternation alone selects the whole episode.
    """
    def fragmentary(text: str) -> bool:
        return (bool(re.search(r"(\.\.\.|\u2026|--|\u2014)\s*$", text.strip()))
                or len(text.split()) <= 3)

    zones: List[Tuple[int, int]] = []
    i = 0
    while i < len(turns):
        if not fragmentary(turns[i][2]):
            i += 1
            continue
        j = i
        while j < len(turns) and fragmentary(turns[j][2]):
            j += 1
        run = turns[i:j]
        if len(run) >= min_len and len({t[1] for t in run}) > 1:
            zones.append((i, j))
        i = max(j, i + 1)
    return zones
