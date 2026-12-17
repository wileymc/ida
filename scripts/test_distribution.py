"""Regression cases for release checks. All token-shaped inputs are synthetic."""
from pathlib import PurePosixPath
from unittest import TestCase, main

from check_distribution import inspect


class DistributionChecks(TestCase):
    def test_escaped_diagnostics(self):
        for prefix in (b"AIza", b"sk-proj-", b"GOCSPX-", b"gsk_", b"github_pat_"):
            for preceding in (b"", b"\\n", b"\\t", b"field="):
                with self.subTest(prefix=prefix, preceding=preceding):
                    text = preceding + prefix + b"x" * 35
                    self.assertEqual(
                        inspect(PurePosixPath("sample.json"), text, set()),
                        "possible credential",
                    )

    def test_credential_names_are_safe(self):
        data = b"OPENAI_API_KEY=\nGOOGLE_API_KEY=\n"
        self.assertIsNone(inspect(PurePosixPath(".env.example"), data, set()))

    def test_build_and_operator_files(self):
        for filename in ("src-tauri/check_output.json", ".env.test", "public/brief.md"):
            with self.subTest(filename=filename):
                self.assertIsNotNone(inspect(PurePosixPath(filename), b"", set()))


if __name__ == "__main__":
    main()
