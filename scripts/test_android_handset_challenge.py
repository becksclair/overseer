import unittest
from unittest.mock import patch

import android_handset_challenge as challenge


class ChallengeTest(unittest.TestCase):
    def test_absent_from_history_and_fixture(self):
        bank = [
            ("What color is grass", "green"),
            ("Name the beaver", "beaver"),
            ("What's two plus three", "five"),
            ("What's four plus four", "eight"),
        ]
        with patch.object(challenge, "CHALLENGES", bank):
            prompt, word = challenge.choose("It is GREEN.", {"five"})
        self.assertEqual(word, "eight")
        self.assertNotIn(word, prompt)

    def test_rejects_early_even_when_said_again_after_prompt(self):
        words = [
            {"word": w, "startMs": i * 100, "endMs": i * 100 + 80}
            for i, w in enumerate(["Mars", "hello", "one", "word", "please", "Mars"])
        ]
        self.assertEqual(
            challenge.measure(words, "Mars", 180, 520)["reason"],
            "target heard before question ended",
        )

    def test_rejects_earlier_ending_and_missing_answer(self):
        words = [
            {"word": w, "startMs": i * 100, "endMs": i * 100 + 80}
            for i, w in enumerate(["one", "word", "please", "hello"])
        ]
        self.assertFalse(challenge.measure(words, "mars", 550, 1000)["valid"])
        self.assertFalse(challenge.measure(words, "mars", 0, 500)["valid"])

    def test_times_valid_response_from_question_end(self):
        words = [
            {"word": w, "startMs": i * 100, "endMs": i * 100 + 80}
            for i, w in enumerate(["Hello", "one", "word", "please", "Mars."])
        ]
        self.assertEqual(
            challenge.measure(words, "mars", 100, 399),
            {"valid": True, "endOfQuestionToAlignedReplyMs": 20},
        )
