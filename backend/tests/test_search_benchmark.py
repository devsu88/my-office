"""Benchmark smoke and collection-isolation test for MO-18."""

import sys
from pathlib import Path

_SCRIPTS_DIR = Path(__file__).resolve().parents[2] / "scripts"
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

from benchmark_search import run_benchmark_for_scale  # noqa: E402


def test_search_benchmark_reports_zero_cross_collection_leaks() -> None:
    res = run_benchmark_for_scale(150, num_collections=5, runs=5)
    assert res.total_chunks == 150
    assert res.cross_collection_leaks == 0
    assert res.vector_scoped_p50_ms >= 0.0
    assert res.hybrid_scoped_p95_ms >= 0.0
    assert res.peak_rss_mb > 0.0


def test_mo18_scoped_vector_search_stays_under_50ms_at_2000_chunks() -> None:
    res = run_benchmark_for_scale(2000, num_collections=5, runs=5)
    assert res.cross_collection_leaks == 0
    assert res.vector_scoped_p50_ms < 50.0
