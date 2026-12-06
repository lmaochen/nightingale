"""Fill sung stretches the lyrics skip because they repeat an earlier part.

Lyric sheets often write a chorus once although it is sung several times, which
leaves long sung passages with nothing on screen. Each such passage is
transcribed, and when what was heard matches lines the lyrics already contain,
those authored lines are placed there. Passages that match nothing stay empty:
the transcription is only used to recognise a repeat, never shown.
"""

import difflib
import os
import re
import tempfile
import wave

from audio import silent_gaps

MIN_GAP_SECONDS = 10.0
MIN_SUNG_SECONDS = 5.0
GAP_EDGE_SECONDS = 1.0
MIN_MATCHED_WORDS = 4
MIN_BLOCK_COVERAGE = 0.6
MAX_BLOCK_LINES = 16
UNMATCHED_WORD_PENALTY = 0.5
MAX_MATCH_DRIFT_WORDS = 5
# Aligners stretch a line's last word over whatever follows it; past this
# length the rest of the word no longer counts as covered by lyrics.
LONG_WORD_SECONDS = 4.0


def normalize(word: str) -> str:
    return re.sub(r"[^\w]", "", word).lower()


def sung_gaps(segments: list[dict], audio, sr: int = 16000) -> list[tuple[float, float]]:
    """Stretches without lyrics that still hold at least MIN_SUNG_SECONDS of singing."""
    duration = len(audio) / sr
    timed = sorted(
        (seg for seg in segments if seg.get("start") is not None and seg.get("end") is not None),
        key=lambda seg: seg["start"],
    )
    if not timed:
        return []

    silences = silent_gaps(audio, sr=sr, min_gap_secs=1.0)
    edges: list[tuple[float, float]] = []
    covered_until = sung_end(timed[0])
    for seg in timed[1:]:
        edges.append((covered_until, seg["start"]))
        covered_until = max(covered_until, sung_end(seg))
    edges.append((covered_until, duration))

    gaps: list[tuple[float, float]] = []
    for after, before in edges:
        start, end = after + GAP_EDGE_SECONDS, before - GAP_EDGE_SECONDS
        if end - start < MIN_GAP_SECONDS:
            continue
        sung = _sung_parts(start, end, silences)
        if sum(part_end - part_start for part_start, part_end in sung) >= MIN_SUNG_SECONDS:
            gaps.append((sung[0][0], sung[-1][1]))
    return gaps


def sung_end(segment: dict) -> float:
    """Where a line plausibly stops being sung, ignoring an overstretched last word."""
    words = [w for w in segment.get("words") or [] if w.get("start") is not None]
    if not words:
        return segment["end"]
    last = words[-1]
    return min(segment["end"], last["start"] + LONG_WORD_SECONDS)


def release_overlap(segments: list[dict], start: float) -> None:
    """End lines that were stretched past ``start`` just before it."""
    for segment in segments:
        if not segment["start"] < start < segment["end"]:
            continue
        for word in segment.get("words") or []:
            if word.get("end") is not None and word["end"] > start:
                word["end"] = round(max(word["start"], start), 3)
        segment["end"] = round(max(segment["start"], start), 3)


def _sung_parts(
    start: float, end: float, silences: list[tuple[float, float]],
) -> list[tuple[float, float]]:
    parts: list[tuple[float, float]] = []
    cursor = start
    for silence_start, silence_end in silences:
        if silence_end <= cursor or silence_start >= end:
            continue
        if silence_start > cursor:
            parts.append((cursor, silence_start))
        cursor = max(cursor, silence_end)
    if cursor < end:
        parts.append((cursor, end))
    return parts


def matched_repeats(heard: list[dict], lines: list[str]) -> list[dict]:
    """Authored line blocks recognised in ``heard`` words (``word``/``start``/``end``).

    Returns ``{"first", "last", "start", "end"}`` entries: the inclusive line
    range and the time span in which it was heard, in time order.
    """
    line_words = [[w for w in (normalize(t) for t in line.split()) if w] for line in lines]
    heard = [dict(entry, word=normalize(entry["word"])) for entry in heard]
    heard = [entry for entry in heard if entry["word"]]
    found: list[dict] = []
    _match_into(heard, line_words, found)
    return sorted(found, key=lambda entry: entry["start"])


def _match_into(heard: list[dict], line_words: list[list[str]], found: list[dict]) -> None:
    if len(heard) < MIN_MATCHED_WORDS:
        return
    heard_words = [entry["word"] for entry in heard]

    best = None
    for first in range(len(line_words)):
        block: list[str] = []
        for last in range(first, min(first + MAX_BLOCK_LINES, len(line_words))):
            block = block + line_words[last]
            if not block:
                continue
            cluster = _densest_cluster(block, heard_words)
            if cluster is None:
                continue
            matched, heard_from, heard_to = cluster
            if matched < MIN_MATCHED_WORDS or matched < MIN_BLOCK_COVERAGE * len(block):
                continue
            unmatched = (len(block) - matched) + (heard_to - heard_from + 1 - matched)
            score = matched - UNMATCHED_WORD_PENALTY * unmatched
            if best is None or score > best[0]:
                best = (score, first, last, heard_from, heard_to)
    if best is None:
        return

    _, first, last, heard_from, heard_to = best
    found.append({
        "first": first,
        "last": last,
        "start": heard[heard_from]["start"],
        "end": heard[heard_to]["end"],
    })
    _match_into(heard[:heard_from], line_words, found)
    _match_into(heard[heard_to + 1:], line_words, found)


def _densest_cluster(block: list[str], heard_words: list[str]) -> tuple[int, int, int] | None:
    """Matched word count and heard index range of the tightest run of matches.

    A block sung twice in a row matches in both copies; splitting where the
    matches drift apart keeps one copy per result.
    """
    matcher = difflib.SequenceMatcher(None, block, heard_words, autojunk=False)
    runs = [run for run in matcher.get_matching_blocks() if run.size]
    if not runs:
        return None

    clusters: list[list] = [[runs[0]]]
    for previous, run in zip(runs, runs[1:]):
        if run.b - (previous.b + previous.size) > MAX_MATCH_DRIFT_WORDS:
            clusters.append([])
        clusters[-1].append(run)

    best = max(clusters, key=lambda cluster: sum(run.size for run in cluster))
    return (
        sum(run.size for run in best),
        best[0].b,
        best[-1].b + best[-1].size - 1,
    )


def hear_span(audio, start: float, end: float, transcribe, sr: int = 16000) -> list[dict]:
    """Words sung between ``start`` and ``end``, timed on the song's clock.

    ``transcribe`` takes an audio file path and returns transcript segments.
    """
    import numpy as np

    clip = audio[int(start * sr):int(end * sr)]
    handle, path = tempfile.mkstemp(suffix=".wav")
    os.close(handle)
    try:
        with wave.open(path, "wb") as out:
            out.setnchannels(1)
            out.setsampwidth(2)
            out.setframerate(sr)
            out.writeframes((np.clip(clip, -1.0, 1.0) * 32767).astype("<i2").tobytes())
        segments = transcribe(path)
    finally:
        os.remove(path)

    return [
        {"word": word["word"], "start": word["start"] + start, "end": word["end"] + start}
        for segment in segments
        for word in segment.get("words") or []
        if word.get("start") is not None and word.get("end") is not None
    ]
