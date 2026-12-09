"""Unit tests for the suggested download filename. No database, no HTTP."""

import pytest

from app.services.download_filename import (
    DEFAULT_DOWNLOAD_FILENAME,
    PDF_EXTENSION,
    download_filename,
)


class TestExtension:
    def test_a_plain_title_gains_the_pdf_extension(self) -> None:
        assert download_filename("AI Study Companion Preview Test") == "AI Study Companion Preview Test.pdf"

    @pytest.mark.parametrize("title", ["Notes.pdf", "Notes.PDF", "Notes.Pdf"])
    def test_a_title_already_ending_in_pdf_is_not_doubled(self, title: str) -> None:
        """Whatever the case of the extension the user typed, the result ends in one .pdf."""
        assert download_filename(title) == "Notes.pdf"

    def test_only_one_extension_is_stripped(self) -> None:
        """"Report.v2.pdf" keeps the ".v2": it is part of the name, not an extension."""
        assert download_filename("Report.v2.pdf") == "Report.v2.pdf"

    def test_a_non_pdf_extension_is_kept_and_pdf_appended(self) -> None:
        """The file really is a PDF, so ".pdf" is added rather than replacing ".docx"."""
        assert download_filename("Minutes.docx") == "Minutes.docx.pdf"

    def test_every_result_ends_in_exactly_one_pdf(self) -> None:
        for title in ["x", "x.pdf", "///", "CON", "a" * 400, "Ωμέγα", "🙂"]:
            result = download_filename(title)
            assert result.endswith(PDF_EXTENSION)
            assert not result.lower().endswith(".pdf.pdf")


class TestUnicode:
    @pytest.mark.parametrize(
        ("title", "expected"),
        [
            ("പഠന കുറിപ്പുകൾ", "പഠന കുറിപ്പുകൾ.pdf"),
            ("Ωμέγα Σημειώσεις", "Ωμέγα Σημειώσεις.pdf"),
            ("Résumé", "Résumé.pdf"),
            ("日本語のノート", "日本語のノート.pdf"),
            ("Notes 🙂", "Notes 🙂.pdf"),
        ],
    )
    def test_unicode_titles_are_preserved_not_transliterated(self, title: str, expected: str) -> None:
        """``filename*`` is percent-encoded UTF-8, so there is no ASCII-only requirement."""
        assert download_filename(title) == expected

    def test_decomposed_characters_are_normalised(self) -> None:
        """"e" + combining acute and precomposed "é" must give the same filename."""
        assert download_filename("Re\u0301sume\u0301") == download_filename("Résumé")


class TestUnsafeCharacters:
    @pytest.mark.parametrize(
        ("title", "expected"),
        [
            ("../../etc/passwd", ".. .. etc passwd.pdf"),
            ("C:\\Windows\\System32", "C Windows System32.pdf"),
            ("a/b", "a b.pdf"),
            ('quote"inside', "quote inside.pdf"),
            ("pipe|star*question?", "pipe star question.pdf"),
            ("less<greater>", "less greater.pdf"),
        ],
    )
    def test_path_separators_and_illegal_characters_become_spaces(self, title: str, expected: str) -> None:
        assert download_filename(title) == expected

    @pytest.mark.parametrize("title", ["line\nbreak", "carriage\rreturn", "tab\there", "null\x00byte"])
    def test_control_characters_are_removed(self, title: str) -> None:
        """A newline would let a title inject or truncate the Content-Disposition header."""
        result = download_filename(title)
        assert not any(character in result for character in "\n\r\t\x00")

    def test_no_result_can_contain_a_path_separator(self) -> None:
        for title in ["/", "\\", "a/b/c", "..\\..\\x", "/etc/passwd"]:
            assert "/" not in download_filename(title)
            assert "\\" not in download_filename(title)

    def test_whitespace_runs_are_collapsed(self) -> None:
        assert download_filename("too    many     spaces") == "too many spaces.pdf"

    def test_a_trailing_dot_is_stripped(self) -> None:
        """Windows silently drops a trailing dot, which would rename the file on write."""
        assert download_filename("Chapter 1.") == "Chapter 1.pdf"


class TestFallback:
    @pytest.mark.parametrize("title", ["", "   ", "///", "\\\\", "\n\t", "...", "***"])
    def test_an_unusable_title_falls_back(self, title: str) -> None:
        """Never an empty name: an empty one makes the browser invent a UUID instead."""
        assert download_filename(title) == DEFAULT_DOWNLOAD_FILENAME

    @pytest.mark.parametrize("title", ["CON", "nul", "LPT1", "com9", "AUX"])
    def test_windows_reserved_device_names_are_escaped(self, title: str) -> None:
        """A file named CON or NUL.pdf cannot be created on Windows."""
        result = download_filename(title)
        assert result == f"{title}-document.pdf"

    def test_a_reserved_name_as_part_of_a_longer_title_is_untouched(self) -> None:
        assert download_filename("CONTENTS") == "CONTENTS.pdf"


class TestLength:
    def test_a_long_title_is_truncated_to_the_filesystem_limit(self) -> None:
        result = download_filename("a" * 400)
        assert len(result.encode("utf-8")) <= 255
        assert result.endswith(PDF_EXTENSION)

    def test_truncation_counts_bytes_not_characters(self) -> None:
        """A CJK title is 3 bytes per character, so 200 characters would overflow 255."""
        result = download_filename("語" * 200)
        assert len(result.encode("utf-8")) <= 255

    def test_truncation_never_splits_a_character(self) -> None:
        """A cut mid-sequence would leave mojibake or an invalid encoding."""
        for title in ["語" * 200, "🙂" * 200, "é" * 300]:
            result = download_filename(title)
            # Round-trips cleanly, so no partial sequence survived.
            assert result.encode("utf-8").decode("utf-8") == result
