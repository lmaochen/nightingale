"""Lyrics alignment: align pre-fetched lyrics text to vocals audio using WhisperX."""

import itertools
import json
import math
import re

import cjk
import repeats
from audio import ALIGNMENT_SAMPLE_RATE, detect_vocal_region, silent_gaps
from gpu import gpu_model
from language import detect_language_multiwindow
from whisper_compat import progress, align_device_for, compute_type_for, align_with_fallback, get_align_backend, load_whisper_model


# Another fetched version of the lyrics replaces the first one only when its
# words fit the vocals better by this much mean aligner confidence; smaller
# differences are noise between near-identical versions.
ALTERNATIVE_FIT_MARGIN = 0.02
# A version timed for a release of another length has to win by more: its
# shifted line windows can score a little higher without being better placed.
OTHER_RECORDING_FIT_MARGIN = 0.08


def align_lyrics(
    lyrics_path: str,
    vocals_path: str,
    device: str,
    model_name: str = "large-v3",
    language_override: str | None = None,
    whisper_model=None,
    pre_align_cleanup=None,
) -> dict:
    """Align pre-existing lyrics to vocals audio using WhisperX.

    Steps:
      1. Load lyrics text from JSON
      2. Load vocals audio and detect vocal region via RMS
      3. Detect language
      4. Run forced alignment and map word timestamps back to the lyric lines
      5. Do the same for any alternative versions of the lyrics and keep the
         one that fits the vocals best; the result then carries it as
         ``lyrics`` so the caller can store what was actually used
    """
    import whisperx

    progress(55, "Loading lyrics...")
    with open(lyrics_path, "r", encoding="utf-8") as f:
        lyrics_data = json.load(f)

    audio = whisperx.load_audio(vocals_path)
    duration_secs = len(audio) / ALIGNMENT_SAMPLE_RATE
    print(f"[nightingale:LOG] Vocals audio loaded: {len(audio)} samples ({duration_secs:.1f}s)", flush=True)

    progress(56, "Detecting vocal regions...")
    vocal_start, vocal_end = detect_vocal_region(audio)

    a_device = align_device_for(device)
    c_type = compute_type_for(device)

    if language_override and language_override.strip().lower() not in ("unknown", "und", ""):
        language = language_override
        print(f"[nightingale:LOG] Using language override: '{language}'", flush=True)
        progress(59, f"Language override: {language}")
    else:
        progress(58, "Detecting language...")
        with gpu_model(f"whisper:{model_name}:lang_detect") as held:
            model = load_whisper_model(
                model_name, a_device, c_type, task="transcribe",
            )
            held.append(model)
            language = detect_language_multiwindow(model, audio)
        print(f"[nightingale:LOG] Detected language: '{language}'", flush=True)
        progress(59, f"Detected language: {language}")

    def align_version(version: dict) -> list[dict]:
        return _align_version(
            version, audio, language, vocal_start, vocal_end, device, a_device,
            model_name, whisper_model, pre_align_cleanup,
        )

    segments = align_version(lyrics_data)
    result = {"language": language, "segments": segments, "source": "lyrics"}

    best_fit = _segments_fit(segments)
    for index, version in enumerate(_alternative_versions(lyrics_data)):
        print(f"[nightingale:LOG] Trying lyrics version {index + 2}", flush=True)
        other = align_version(version)
        fit = _segments_fit(other)
        print(
            f"[nightingale:LOG] Lyrics version {index + 2} fits {fit:.3f}, best so far {best_fit:.3f}",
            flush=True,
        )
        margin = (
            OTHER_RECORDING_FIT_MARGIN if version.get("other_recording") is True
            else ALTERNATIVE_FIT_MARGIN
        )
        if fit > best_fit + margin:
            best_fit = fit
            result["segments"] = other
            result["lyrics"] = {"lines": version["lines"], "windows": version["windows"]}

    segments = result["segments"]
    progress(90, f"Alignment complete: {len(segments)} segments, lang={language}")
    if segments:
        print(f"[nightingale:LOG] First segment: '{segments[0]['text'][:100]}'", flush=True)
        print(f"[nightingale:LOG] Last segment: '{segments[-1]['text'][:100]}'", flush=True)

    return result


def _alternative_versions(lyrics_data: dict) -> list[dict]:
    """Well-formed line-timed alternatives sent along with the lyrics."""
    alternatives = lyrics_data.get("alternatives")
    if not isinstance(alternatives, list):
        return []
    return [
        version for version in alternatives
        if isinstance(version, dict)
        and isinstance(version.get("lines"), list)
        and _line_windows(version.get("windows"), len(version["lines"])) is not None
    ]


def _segments_fit(segments: list[dict]) -> float:
    """Mean aligner confidence over every word, counting unscored words as 0."""
    scores = [
        word.get("score") or 0.0
        for segment in segments
        for word in segment.get("words") or []
    ]
    return sum(scores) / len(scores) if scores else 0.0


def _align_version(
    lyrics_data: dict,
    audio,
    language: str,
    vocal_start: float,
    vocal_end: float,
    device: str,
    a_device: str,
    model_name: str,
    whisper_model,
    pre_align_cleanup,
) -> list[dict]:
    """Align one version of the lyrics; returns its timed line segments."""
    duration_secs = len(audio) / ALIGNMENT_SAMPLE_RATE
    lines = lyrics_data.get("lines", [])
    print(f"[nightingale:LOG] Lyrics loaded: {len(lines)} lines", flush=True)
    windows = _line_windows(lyrics_data.get("windows"), len(lines))

    # {base|note} markup puts a note above a word; strip it here so the
    # aligners and displayed text only see the base, and keep the spans.
    clean_lines: list[str] = []
    line_spans: list[list[tuple[int, int, str]]] = []
    line_windows: list[tuple[float, float]] | None = [] if windows is not None else None
    for index, line in enumerate(lines):
        text = line.strip() if isinstance(line, str) else str(line).strip()
        text, spans = cjk.parse_reading_markup(text)
        if text:
            clean_lines.append(text)
            line_spans.append(spans)
            if line_windows is not None and windows is not None:
                line_windows.append(windows[index])
    if line_windows is not None:
        print(
            f"[nightingale:LOG] Line timings provided: aligning words within "
            f"{len(line_windows)} line windows",
            flush=True,
        )
    if any(line_spans):
        print(
            f"[nightingale:LOG] Lyric notes: {sum(len(s) for s in line_spans)}",
            flush=True,
        )

    if get_align_backend() == "wav2vec2_bert_2pass":
        import wav2vec2_bert_2pass
        if wav2vec2_bert_2pass.is_supported(language):
            # Pass 1: plain WhisperX on the whole song, same call every other
            # backend already falls back to. Not one of `_run_align`'s
            # specially-dispatched backend names, so this transparently runs
            # the default wav2vec2-base CTC path regardless of the
            # "wav2vec2_bert_2pass" backend configured above. Line windows are
            # deliberately bypassed here (`line_windows=None` below): pass 2's
            # pause-bounded chunks don't line up with per-line LRC windows, so
            # reconciling the two isn't attempted -- this backend always maps
            # from its own whole-song passes.
            pass1_result = align_with_fallback(
                [{"text": " ".join(clean_lines), "start": vocal_start, "end": vocal_end}],
                audio, language, a_device, pre_align_cleanup,
            )
            pass1_segments = _map_words_to_lines(pass1_result, clean_lines, line_spans, language, None)

            try:
                pass2_result = wav2vec2_bert_2pass.refine_with_pauses(
                    pass1_segments, audio, vocal_start, vocal_end, a_device,
                )
            except Exception as e:
                print(
                    f"[nightingale:LOG] wav2vec2-bert-2pass: pass 2 failed ({e}); "
                    f"using pass 1 (whisperx) timing only",
                    flush=True,
                )
                pass2_result = None

            segments = pass1_segments
            if pass2_result is not None:
                pass2_segments = _map_words_to_lines(pass2_result, clean_lines, line_spans, language, None)
                segments = wav2vec2_bert_2pass.merge_with_pass1(pass1_segments, pass2_segments)

            _trim_words_to_vocals(segments, audio)
            return segments
        print(
            f"[nightingale:LOG] wav2vec2-bert-2pass unsupported for language "
            f"'{language}'; falling back to whisperx path",
            flush=True,
        )

    line_token_pairs: list[list[tuple[str, str]]] | None = None
    if cjk.is_cjk(language):
        line_token_pairs = [
            cjk.tokenize_for_alignment(line, language, spans)
            for line, spans in zip(clean_lines, line_spans)
        ]
        cleaned_lines = ["".join(r for _, r in toks) for toks in line_token_pairs]
        full_text = "".join(cleaned_lines)
        segment_texts = cleaned_lines
        print(
            f"[nightingale:LOG] CJK alignment input: {len(full_text)} chars across "
            f"{sum(1 for c in cleaned_lines if c)} non-empty lines (lang={language}, "
            f"model={cjk.align_model_for(language) or 'default'})",
            flush=True,
        )
    else:
        full_text = " ".join(clean_lines)
        segment_texts = clean_lines

    def align(raw_segments: list[dict]) -> dict:
        return align_with_fallback(
            raw_segments, audio, cjk.align_lang_code(language), a_device, pre_align_cleanup,
            model_name=cjk.align_model_for(language),
        )

    shifted_windows: list[tuple[float, float]] | None = None
    if line_windows is not None:
        progress(70, "Checking line timings against the vocals...")
        whole_song = align([{"text": full_text, "start": vocal_start, "end": vocal_end}])
        unit_counts = [
            len(text) if cjk.is_cjk(language) else len(text.split())
            for text in segment_texts
        ]
        offset = _line_timing_offset(_collect_aligned(whole_song), unit_counts, line_windows)
        if offset:
            print(
                f"[nightingale:LOG] Line timings look {offset:+.2f}s off from the vocals",
                flush=True,
            )
            shifted_windows = [_shift_window(window, offset) for window in line_windows]

    progress(80, f"Final alignment from {vocal_start:.1f}s...")

    import qwen_align
    if get_align_backend() == "qwen" and qwen_align.is_supported(language):
        qwen_segments = _align_lyrics_qwen(
            clean_lines, line_spans, audio, language, vocal_start, vocal_end, pre_align_cleanup,
            shifted_windows or line_windows,
        )
        if qwen_segments is not None:
            _trim_words_to_vocals(qwen_segments, audio)
            return qwen_segments
        print(
            "[nightingale:LOG] Qwen lyrics alignment unavailable; falling back to wav2vec2 path",
            flush=True,
        )

    if line_windows is None:
        align_result = align([{"text": full_text, "start": vocal_start, "end": vocal_end}])
    else:
        align_result = align(_window_segments(segment_texts, line_windows, duration_secs))
        if shifted_windows is not None:
            shifted_result = align(_window_segments(segment_texts, shifted_windows, duration_secs))
            original_fit, shifted_fit = _alignment_fit(align_result), _alignment_fit(shifted_result)
            print(
                f"[nightingale:LOG] Alignment fit: {original_fit:.3f} as timed, "
                f"{shifted_fit:.3f} shifted",
                flush=True,
            )
            if shifted_fit > original_fit:
                align_result, line_windows = shifted_result, shifted_windows

    if cjk.is_cjk(language):
        segments = _map_chars_to_lines_cjk(
            align_result, clean_lines, line_token_pairs, line_spans, language, line_windows,
        )
    else:
        segments = _map_words_to_lines(
            align_result, clean_lines, line_spans, language, line_windows,
        )

        def transcribe(path: str) -> list[dict]:
            from transcribe import transcribe_vocals
            return transcribe_vocals(
                path, path, device, model_name=model_name, language_override=language,
                whisper_model=whisper_model, pre_align_cleanup=pre_align_cleanup,
            )["segments"]

        _trim_words_to_vocals(segments, audio)
        segments = _fill_unlisted_repeats(
            segments, clean_lines, line_spans, audio, language, align, transcribe,
        )

    _trim_words_to_vocals(segments, audio)
    return segments


REPEAT_PAD_SECONDS = 1.0


def _fill_unlisted_repeats(
    segments: list[dict],
    clean_lines: list[str],
    line_spans: list[list[tuple[int, int, str]]],
    audio,
    language: str,
    align,
    transcribe,
) -> list[dict]:
    """Place authored lines again where they are sung but the lyrics skip them."""
    gaps = repeats.sung_gaps(segments, audio)
    if not gaps:
        return segments

    progress(86, "Checking sung parts without lyrics...")
    added: list[dict] = []
    for gap_start, gap_end in gaps:
        heard = repeats.hear_span(audio, gap_start, gap_end, transcribe)
        for match in repeats.matched_repeats(heard, clean_lines):
            first, last = match["first"], match["last"]
            start = max(gap_start, match["start"] - REPEAT_PAD_SECONDS)
            end = min(gap_end, match["end"] + REPEAT_PAD_SECONDS)
            block = clean_lines[first:last + 1]
            result = align([{"text": " ".join(block), "start": start, "end": end}])
            placed = _map_words_to_lines(result, block, line_spans[first:last + 1], language)
            placed = [
                seg for seg in placed
                if seg.get("start") is not None and start <= seg["start"] <= end
            ]
            if not placed:
                continue
            repeats.release_overlap(segments, placed[0]["start"])
            added.extend(placed)
            print(
                f"[nightingale:LOG] Lines {first + 1}-{last + 1} are sung again at "
                f"{start:.1f}s-{end:.1f}s",
                flush=True,
            )
    if not added:
        return segments
    return sorted(segments + added, key=lambda seg: seg["start"])


# LRC line timestamps are often a little early or late, so each line is aligned
# against its window widened by this much on both sides.
WINDOW_PAD_SECONDS = 0.5


def _line_windows(raw, line_count: int) -> list[tuple[float, float]] | None:
    """Validate the lyrics file's optional per-line ``{start, end}`` windows.

    Returns ``None`` (plain whole-song alignment) when absent or malformed.
    """
    if raw is None:
        return None
    if not isinstance(raw, list) or len(raw) != line_count:
        print("[nightingale:LOG] Ignoring line timings: they don't match the lyric lines", flush=True)
        return None
    windows: list[tuple[float, float]] = []
    for window in raw:
        try:
            start, end = float(window["start"]), float(window["end"])
        except (TypeError, KeyError, ValueError):
            print("[nightingale:LOG] Ignoring line timings: malformed window", flush=True)
            return None
        if not (math.isfinite(start) and math.isfinite(end)) or start < 0 or end <= start:
            print("[nightingale:LOG] Ignoring line timings: invalid window", flush=True)
            return None
        windows.append((start, end))
    return windows


# The vocals count as agreeing on one offset from the LRC line timings when
# this share of lines, and at least this many, start within the tolerance of it.
OFFSET_TOLERANCE_SECONDS = 0.5
OFFSET_MIN_LINE_SHARE = 0.4
OFFSET_MIN_LINES = 5
# Smaller offsets are within what the padded line windows already absorb.
OFFSET_MIN_SECONDS = 0.25


def _line_timing_offset(
    aligned: list[dict], unit_counts: list[int], windows: list[tuple[float, float]],
) -> float:
    """Seconds the LRC line timings should move to match this recording.

    LRC files are often timed against another release whose intro is a little
    longer or shorter. ``aligned`` is a whole-song alignment of the same lines,
    one entry per word (per char for CJK) and ``unit_counts`` each line's entry
    count. Whole-song alignment misplaces individual lines but not the song as
    a whole, so the offset most lines agree on is the recording's. Returns 0
    when the lines do not agree on one.
    """
    differences: list[float] = []
    cursor = 0
    for count, (start, _end) in zip(unit_counts, windows):
        first = aligned[cursor]["start"] if cursor < len(aligned) else None
        cursor += count
        if count and first is not None:
            differences.append(first - start)
    differences.sort()

    best: list[float] = []
    low = 0
    for high, value in enumerate(differences):
        while value - differences[low] > 2 * OFFSET_TOLERANCE_SECONDS:
            low += 1
        if high - low + 1 > len(best):
            best = differences[low:high + 1]
    if len(best) < max(OFFSET_MIN_LINES, OFFSET_MIN_LINE_SHARE * len(windows)):
        return 0.0
    offset = best[len(best) // 2]
    return round(offset, 3) if abs(offset) >= OFFSET_MIN_SECONDS else 0.0


def _alignment_fit(align_result: dict) -> float:
    """Mean aligner confidence over every word, counting unplaced words as 0."""
    aligned = _collect_aligned(align_result)
    if not aligned:
        return 0.0
    return sum(word["score"] or 0.0 for word in aligned) / len(aligned)


def _shift_window(window: tuple[float, float], offset: float) -> tuple[float, float]:
    start = max(0.0, window[0] + offset)
    return start, max(start + 0.1, window[1] + offset)


def _window_segments(
    texts: list[str], windows: list[tuple[float, float]], duration: float,
) -> list[dict]:
    """One alignment segment per non-empty line, spanning its padded window."""
    return [
        {
            "text": text,
            "start": max(0.0, start - WINDOW_PAD_SECONDS),
            "end": min(duration, end + WINDOW_PAD_SECONDS),
        }
        for text, (start, end) in zip(texts, windows)
        if text
    ]


def _hold_words_in_window(words: list[dict], window_end: float) -> None:
    """Keep each word lit until the next one starts, and the line's last word
    until its LRC end.

    CTC aligners often end a word right after its onset, which makes the player
    drop a line long before it is sung out. Holds that cross a long vocal
    silence are cut back afterwards by :func:`_trim_words_to_vocals`.
    """
    for word, following in zip(words, words[1:]):
        word["end"] = round(max(word["end"], following["start"]), 3)
    if words:
        words[-1]["end"] = round(max(words[-1]["end"], window_end), 3)


def _unspaced_len(text: str) -> int:
    return sum(1 for char in text if not char.isspace())


def _segments_per_window_line(align_result: dict, texts: list[str]) -> list[list[dict]]:
    """Output segments of each line when every line was its own alignment segment.

    The aligner splits a line into one output segment per sentence, so a line
    with a question mark in the middle comes back as two. Output segments are
    handed out in order until they cover the line's text, which keeps every
    later line on its own timings. A line the aligner could not place comes
    back as one segment with no words.
    """
    segments = align_result.get("segments", [])
    position = 0
    lines: list[list[dict]] = []
    for text in texts:
        target = _unspaced_len(text)
        covered = 0
        group: list[dict] = []
        while covered < target and position < len(segments):
            segment = segments[position]
            position += 1
            group.append(segment)
            covered += _unspaced_len(segment.get("text", ""))
        lines.append(group)
    return lines


def _chars_per_window_line(align_result: dict, texts: list[str]) -> list[list[dict]]:
    """Aligned chars of each line when every line was its own alignment segment.

    ``texts`` is each line's alignment text; a line whose segment failed gets
    no chars.
    """
    return [
        _collect_aligned({"segments": group})[:len(text)]
        for group, text in zip(_segments_per_window_line(align_result, texts), texts)
    ]


# A word that starts on singing stays there when at least this much of it is
# sung before the silence; shorter starts are the previous word's tail.
MIN_SUNG_ONSET_SECONDS = 0.3


def _trim_words_to_vocals(segments: list[dict], audio) -> None:
    """Shrink words that span a long vocal silence to one sung part.

    Aligners fill instrumental breaks by stretching the neighbouring word across
    them (風 highlighted through a 40 s interlude). A word keeps the part it
    starts on, so a line's last word is not moved to stray sound deep in an
    outro; when it starts in the silence or only brushes the singing before it,
    its longest sung part wins. Words lying entirely inside a silence are left
    alone: there is no sung part to move them to.
    """
    gaps = silent_gaps(audio)
    if not gaps:
        return
    trimmed = 0
    for seg in segments:
        words = seg.get("words") or []
        for w in words:
            start, end = w.get("start"), w.get("end")
            if start is None or end is None:
                continue
            pieces: list[tuple[float, float]] = []
            cursor = start
            for g_start, g_end in gaps:
                if g_end <= cursor or g_start >= end:
                    continue
                if g_start > cursor:
                    pieces.append((cursor, g_start))
                cursor = max(cursor, g_end)
            if cursor < end:
                pieces.append((cursor, end))
            if not pieces or pieces == [(start, end)]:
                continue
            onset_start, onset_end = pieces[0]
            if onset_start == start and onset_end - onset_start >= MIN_SUNG_ONSET_SECONDS:
                best_start, best_end = pieces[0]
            else:
                best_start, best_end = max(pieces, key=lambda p: p[1] - p[0])
            w["start"] = round(best_start, 3)
            w["end"] = round(best_end, 3)
            trimmed += 1
        if words:
            seg["start"] = words[0]["start"]
            seg["end"] = max(seg["start"], words[-1]["end"])
    if trimmed:
        print(f"[nightingale:LOG] Trimmed {trimmed} words stretched over vocal silences", flush=True)


def _normalize(word: str) -> str:
    return re.sub(r"[^\w]", "", word).lower()


def _collect_aligned(align_result: dict) -> list[dict]:
    """Extract every aligned word in input-text order, including NaN-timestamp ones.

    WhisperX iterates input characters in order and groups them by a
    monotonically-increasing word index, so the resulting word list preserves
    lyric order. Words the CTC backtrack could not place are emitted without
    "start"/"end" keys (whisperx/alignment.py l.343-350); we keep those in the
    stream as None-timestamp entries so the line-mapper can treat them as
    missing rather than silently consuming a later occurrence's timestamp.
    """
    out: list[dict] = []
    for seg in align_result.get("segments", []):
        for w in seg.get("words", []):
            text = w.get("word", "").strip()
            if not text:
                continue
            out.append({
                "word": text,
                "norm": _normalize(text),
                "start": w.get("start"),
                "end": w.get("end"),
                "score": w.get("score"),
            })
    return out


def _map_chars_to_lines_cjk(
    align_result: dict,
    original_lines: list[str],
    line_token_pairs: list[list[tuple[str, str]]],
    line_spans: list[list[tuple[int, int, str]]],
    language: str,
    line_windows: list[tuple[float, float]] | None = None,
) -> list[dict]:
    """Map per-character whisperx timestamps onto fugashi/jieba tokens.

    ``line_token_pairs[i]`` is the per-token (display_surface,
    alignment_text) decomposition of ``original_lines[i]``. The aligner saw
    the concatenation of every alignment_text and emitted one timed entry
    per char in input order; we slice that stream per line by the line's
    total alignment-char count, then reattribute char timings onto tokens
    using each token's alignment-text length (which may differ from the
    surface length, e.g. when surface=kanji and alignment=hiragana).
    """
    aligned = _collect_aligned(align_result)
    timed_count = sum(1 for a in aligned if a["start"] is not None and a["end"] is not None)
    print(
        f"[nightingale:LOG] CJK alignment: {len(aligned)} chars emitted "
        f"({timed_count} timed, {len(aligned) - timed_count} NaN)",
        flush=True,
    )

    segments: list[dict] = []
    cursor = 0
    skipped_empty = 0
    window_chars = (
        _chars_per_window_line(
            align_result, ["".join(r for _, r in pairs) for pairs in line_token_pairs],
        )
        if line_windows is not None
        else None
    )

    for index, (original, token_pairs, spans) in enumerate(
        zip(original_lines, line_token_pairs, line_spans)
    ):
        n = sum(len(r) for _, r in token_pairs)
        if n == 0:
            skipped_empty += 1
            continue

        if window_chars is not None:
            slice_chars = window_chars[index]
        else:
            slice_chars = aligned[cursor:cursor + n]
            cursor += len(slice_chars)

        if not token_pairs:
            continue
        surfaces = [s for s, _ in token_pairs]
        lengths = [len(r) for _, r in token_pairs]

        fb_start = next((c["start"] for c in slice_chars if c["start"] is not None), None)
        fb_end = next((c["end"] for c in reversed(slice_chars) if c["end"] is not None), None)
        if line_windows is not None and (fb_start is None or fb_end is None):
            # Nothing in this line aligned: spread it over its LRC window.
            fb_start, fb_end = line_windows[index]

        entries = cjk.attribute_chars_to_tokens(
            surfaces, slice_chars,
            fallback_start=fb_start,
            fallback_end=fb_end,
            cleaned_lengths=lengths,
        )
        entries = cjk.merge_punct(entries)

        valid = [e for e in entries if e.get("start") is not None and e.get("end") is not None]
        if not valid:
            continue

        for e in valid:
            e["start"] = round(e["start"], 3)
            e["end"] = round(e["end"], 3)
            if e["end"] < e["start"]:
                e["end"] = e["start"]
            if "score" in e and e["score"] is not None:
                e["score"] = round(e["score"], 3)

        cjk.attach_reading(valid, language, line=original, spans=spans)
        if line_windows is not None:
            _hold_words_in_window(valid, line_windows[index][1])

        seg_start = valid[0]["start"]
        seg_end = valid[-1]["end"]
        if seg_end < seg_start:
            seg_end = seg_start

        segments.append({
            "text": original,
            "start": seg_start,
            "end": seg_end,
            "words": valid,
        })

    for i in range(1, len(segments)):
        prev = segments[i - 1]
        cur = segments[i]
        if cur["start"] < prev["end"]:
            cur["start"] = prev["end"]
            if cur["end"] < cur["start"]:
                cur["end"] = cur["start"]

    total_words = sum(len(s["words"]) for s in segments)
    print(
        f"[nightingale:LOG] CJK lyrics alignment: {len(segments)} lines, "
        f"{total_words} tokens ({skipped_empty} empty lines skipped)",
        flush=True,
    )

    return _split_long_segments(segments, joiner="")


def _split_long_segments(segments: list[dict], joiner: str = " ") -> list[dict]:
    MAX_WORDS_PER_LINE = 10
    out: list[dict] = []
    for seg in segments:
        words = seg["words"]
        if len(words) <= MAX_WORDS_PER_LINE:
            out.append(seg)
            continue
        for chunk in [words[i:i+MAX_WORDS_PER_LINE] for i in range(0, len(words), MAX_WORDS_PER_LINE)]:
            out.append({
                "text": joiner.join(w["word"] for w in chunk),
                "start": chunk[0]["start"],
                "end": chunk[-1]["end"],
                "words": chunk,
            })
    return out


def _align_lyrics_qwen(
    clean_lines: list[str],
    line_spans: list[list[tuple[int, int, str]]],
    audio,
    language: str,
    vocal_start: float,
    vocal_end: float,
    pre_align_cleanup=None,
    line_windows: list[tuple[float, float]] | None = None,
) -> list[dict] | None:
    """Align lyrics with Qwen3-ForcedAligner and map tokens back to lines.

    Without LRC windows, the whole vocal region is aligned in one pass against
    the newline-joined lyrics and the flat token stream is sliced onto lines.
    With windows, each line is aligned independently so a failed line cannot
    shift later ones. Returns ``None`` on any qwen failure so the caller falls
    back to the wav2vec2 path.
    """
    import qwen_align

    if line_windows is not None:
        raw_segments = _window_segments(clean_lines, line_windows, len(audio) / ALIGNMENT_SAMPLE_RATE)
    else:
        full_text = "\n".join(clean_lines)
        raw_segments = [{"text": full_text, "start": vocal_start, "end": vocal_end}]
    try:
        result = qwen_align.qwen_align_with_cpu_fallback(
            raw_segments, audio, language, pre_align_cleanup,
        )
    except qwen_align.QwenUnsupportedError as e:
        print(f"[nightingale:LOG] Qwen aligner unsupported: {e}", flush=True)
        return None
    except Exception as e:
        print(f"[nightingale:LOG] Qwen aligner failed: {e}", flush=True)
        return None

    segments = _map_qwen_units_to_lines(result, clean_lines, line_spans, language, line_windows)
    if not segments:
        return None

    total_words = sum(len(s["words"]) for s in segments)
    print(
        f"[nightingale:LOG] Qwen lyrics alignment: {len(segments)} lines, {total_words} tokens",
        flush=True,
    )
    return segments


def _map_qwen_units_to_lines(
    align_result: dict,
    clean_lines: list[str],
    line_spans: list[list[tuple[int, int, str]]],
    language: str,
    line_windows: list[tuple[float, float]] | None = None,
) -> list[dict]:
    """Map Qwen's timed-token stream onto lyric lines.

    With LRC windows, output segments map directly to their source lines.
    Otherwise, token surfaces concatenate to each line's kept content, so a
    running kept-char counter attributes tokens without normalized-text matching.
    Readings are attached per line for CJK/Korean.

    Qwen's tokenizer can merge the last word of a line with the first of the next
    (金の塔 / 北の丘 -> "塔北"), so such units are split at the line boundary
    first, and the counter is cumulative so any leftover mismatch stays local
    instead of shifting every following line.
    """
    line_lens = [cjk.qwen_kept_len(line) for line in clean_lines]
    window_units = (
        [
            _collect_aligned({"segments": group})
            for group in _segments_per_window_line(align_result, clean_lines)
        ]
        if line_windows is not None
        else None
    )
    units = (
        []
        if window_units is not None
        else _split_units_at_boundaries(
            _collect_aligned(align_result),
            set(itertools.accumulate(line_lens)),
        )
    )
    segments: list[dict] = []
    cursor = 0
    consumed = 0
    target = 0

    for index, (line_text, spans, need) in enumerate(zip(clean_lines, line_spans, line_lens)):
        if need == 0:
            continue
        target += need

        if window_units is not None:
            taken = window_units[index] if index < len(window_units) else []
        else:
            taken: list[dict] = []
            while cursor < len(units) and consumed < target:
                u = units[cursor]
                cursor += 1
                taken.append(u)
                consumed += cjk.qwen_kept_len(u["word"])

        words: list[dict] = []
        for u in taken:
            if u["start"] is None or u["end"] is None:
                continue
            entry = {"word": u["word"], "start": round(u["start"], 3), "end": round(u["end"], 3)}
            if entry["end"] < entry["start"]:
                entry["end"] = entry["start"]
            if u["score"] is not None:
                entry["score"] = round(u["score"], 3)
            words.append(entry)

        if not words and line_windows is not None:
            start, end = line_windows[index]
            words = [{"word": line_text, "start": start, "end": end, "estimated": True}]
        if not words:
            continue

        if cjk.is_supported_lang(language) or spans:
            cjk.attach_reading(words, language, line=line_text, spans=spans)
        if line_windows is not None:
            _hold_words_in_window(words, line_windows[index][1])

        seg_start = words[0]["start"]
        seg_end = words[-1]["end"]
        if seg_end < seg_start:
            seg_end = seg_start

        segments.append({
            "text": line_text,
            "start": seg_start,
            "end": seg_end,
            "words": words,
        })

    for i in range(1, len(segments)):
        prev = segments[i - 1]
        cur = segments[i]
        if cur["start"] < prev["end"]:
            cur["start"] = prev["end"]
            if cur["end"] < cur["start"]:
                cur["end"] = cur["start"]

    joiner = "" if cjk.is_cjk(language) else " "
    return _split_long_segments(segments, joiner=joiner)


def _split_units_at_boundaries(units: list[dict], boundaries: set[int]) -> list[dict]:
    """Split units whose kept chars straddle a cumulative line boundary.

    Each piece keeps its share of the unit's time span, proportional to its
    kept-char count.
    """
    out: list[dict] = []
    consumed = 0
    for u in units:
        n = cjk.qwen_kept_len(u["word"])
        cuts = sorted(b - consumed for b in boundaries if consumed < b < consumed + n)
        consumed += n
        if not cuts:
            out.append(u)
            continue

        pieces: list[str] = []
        current = ""
        kept = 0
        for ch in u["word"]:
            current += ch
            kept += cjk.qwen_kept_len(ch)
            if cuts and kept == cuts[0]:
                pieces.append(current)
                current = ""
                cuts.pop(0)
        if current:
            pieces.append(current)

        timed = u["start"] is not None and u["end"] is not None
        offset = 0
        for piece in pieces:
            k = cjk.qwen_kept_len(piece)
            part = dict(u, word=piece, norm=_normalize(piece))
            if timed:
                span = u["end"] - u["start"]
                part["start"] = u["start"] + span * offset / n
                part["end"] = u["start"] + span * (offset + k) / n
            offset += k
            out.append(part)
    return out


def _map_words_to_lines(
    align_result: dict,
    clean_lines: list[str],
    line_spans: list[list[tuple[int, int, str]]],
    language: str,
    line_windows: list[tuple[float, float]] | None = None,
) -> list[dict]:
    """Map aligned word timestamps back to original lyric lines.

    Without LRC windows, walks the aligned stream with a single forward cursor
    and bounded lookahead. With windows, each line only searches its own output
    segment so a failed line cannot consume a later line's timestamps.
    """
    aligned = _collect_aligned(align_result)
    timed_count = sum(1 for a in aligned if a["start"] is not None and a["end"] is not None)
    print(
        f"[nightingale:LOG] Final alignment: {len(aligned)} words emitted "
        f"({timed_count} timed, {len(aligned) - timed_count} NaN)",
        flush=True,
    )

    LOOKAHEAD = 6
    ai = 0
    window_words = (
        [
            _collect_aligned({"segments": group})
            for group in _segments_per_window_line(align_result, clean_lines)
        ]
        if line_windows is not None
        else None
    )
    segments = []
    missed_lyric_words = 0
    interpolated_drops = 0

    for index, (line_text, spans) in enumerate(zip(clean_lines, line_spans)):
        candidates = (
            window_words[index]
            if window_words is not None and index < len(window_words)
            else ([] if window_words is not None else aligned)
        )
        line_ai = 0 if window_words is not None else ai
        word_entries = []
        for word_text in line_text.split():
            target = _normalize(word_text)
            matched = -1
            if target:
                limit = min(line_ai + LOOKAHEAD, len(candidates))
                for k in range(line_ai, limit):
                    if candidates[k]["norm"] == target:
                        matched = k
                        break

            if matched >= 0:
                a = candidates[matched]
                line_ai = matched + 1
                if a["start"] is not None and a["end"] is not None:
                    entry = {
                        "word": word_text,
                        "start": round(a["start"], 3),
                        "end": round(a["end"], 3),
                    }
                    if a["score"] is not None:
                        entry["score"] = round(a["score"], 3)
                else:
                    entry = {"word": word_text, "start": None, "end": None, "estimated": True}
                    interpolated_drops += 1
            else:
                entry = {"word": word_text, "start": None, "end": None, "estimated": True}
                missed_lyric_words += 1
            word_entries.append(entry)

        if window_words is None:
            ai = line_ai
        _interpolate_missing(word_entries)

        valid_words = [e for e in word_entries if e["start"] is not None]
        if not valid_words and line_windows is not None:
            # Nothing in this line aligned: keep it as one token over its window.
            start, end = line_windows[index]
            valid_words = [{"word": line_text, "start": start, "end": end, "estimated": True}]
        if not valid_words:
            continue
        if cjk.is_supported_lang(language) or spans:
            cjk.attach_reading(valid_words, language, line=line_text, spans=spans)
        if line_windows is not None:
            _hold_words_in_window(valid_words, line_windows[index][1])

        seg_start = valid_words[0]["start"]
        seg_end = valid_words[-1]["end"]
        if seg_end < seg_start:
            seg_end = seg_start

        segments.append({
            "text": line_text,
            "start": seg_start,
            "end": seg_end,
            "words": valid_words,
        })

    for i in range(1, len(segments)):
        prev = segments[i - 1]
        cur = segments[i]
        if cur["start"] < prev["end"]:
            cur["start"] = prev["end"]
            if cur["end"] < cur["start"]:
                cur["end"] = cur["start"]

    total_words = sum(len(s["words"]) for s in segments)
    print(
        f"[nightingale:LOG] Lyrics alignment: {len(segments)} lines preserved, "
        f"{total_words} words ({interpolated_drops} interpolated from NaN, "
        f"{missed_lyric_words} unmatched lyric words)",
        flush=True,
    )

    return _split_long_segments(segments, joiner=" ")


def _interpolate_missing(word_entries: list[dict]):
    """Fill in timestamps for words the aligner couldn't place, using neighbors."""
    unset = [i for i, e in enumerate(word_entries) if e["start"] is None]
    set_entries = [e for e in word_entries if e["start"] is not None]

    if not unset or not set_entries:
        return

    for ui in unset:
        prev_end = set_entries[0]["start"]
        next_start = set_entries[-1]["end"]
        for j in range(ui - 1, -1, -1):
            if word_entries[j]["start"] is not None:
                prev_end = word_entries[j]["end"]
                break
        for j in range(ui + 1, len(word_entries)):
            if word_entries[j]["start"] is not None:
                next_start = word_entries[j]["start"]
                break
        mid = (prev_end + next_start) / 2
        word_entries[ui]["start"] = round(prev_end, 3)
        word_entries[ui]["end"] = round(mid, 3)
