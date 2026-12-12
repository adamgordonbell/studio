import pytest

from episode_format import paragraph_parser
from episode_format.classes import Document



class TestGetNarrativeChunks:

    def _create_document_from_string(self, doc_string: str) -> Document:
        """Helper to create Document from string."""
        return paragraph_parser.document_from_str(doc_string)


    def test_chunking_with_headings(self) -> None:
        doc_string = """# Test Document

## First

This is the first sentence.
This is the second sentence.
This is the third sentence.

## Second

This is the fourth sentence.
This is the fifth sentence.


## Third

This is the fifth sentence.
This is the sixth sentence.
This is the seventh sentence.
This is the eighth sentence.

"""
        doc = self._create_document_from_string(doc_string)

        expected_chunk_strings = [
            """## First (3.1)

This is the first sentence. (5.1) This is the second sentence. (5.2) This is the third sentence. (5.3)

""",
            """## Second (9.1)

This is the fourth sentence. (11.1) This is the fifth sentence. (11.2)


""",
            """## Third (15.1)

This is the fifth sentence. (17.1) This is the sixth sentence. (17.2) This is the seventh sentence. (17.3) This is the eighth sentence. (17.4)

"""  # Added newline for consistency
        ]

        chunks = doc.get_narrative_chunks(chunk_lines=2)  # Call without lookahead

        assert len(chunks) == 3

        for i, chunk_string in enumerate(chunks):  # Iterate through strings directly
            # Recreate document chunks to count sentences, since function now just returns strings
            assert chunk_string.strip() == expected_chunk_strings[i].strip()
