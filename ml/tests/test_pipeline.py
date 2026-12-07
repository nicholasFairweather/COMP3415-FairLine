"""Tests for pipeline.py (no database needed). Run: python -m pytest tests/test_pipeline.py"""
from src.pipeline import JOBS, metrics_from_file, status_from_log


def test_fetch_odds_with_unmatched_games_is_incomplete():
    """fetch_odds output with unmatched games is marked "incomplete"."""
    log = "Stored 10 new odds rows.\nNo matching game in the database for (run load_games first?):\n  X @ Y"
    assert status_from_log("fetch_odds", log) == "incomplete"


def test_clean_runs_are_success():
    """Normal fetch_odds and load_games output is marked "success"."""
    assert status_from_log("fetch_odds", "Stored 157 new odds rows from 157 bookmaker prices.") == "success"
    assert status_from_log("load_games", "Prepared 1631 regular-season games") == "success"


def test_metrics_are_taken_from_the_model_row():
    """Metrics come from the real model's row, not the baseline's, and are rounded to 4 decimals."""
    metrics_file = {
        "version": "elo_logreg_v1",
        "test_start": 2024,
        "results": {
            "model (logreg on elo_diff)": {"log_loss": 0.62656, "brier": 0.21861, "accuracy": 0.65, "n": 680},
            "always the home win rate": {"log_loss": 0.6929, "brier": 0.2499, "accuracy": 0.529, "n": 680},
        },
    }
    assert metrics_from_file(metrics_file) == {
        "version": "elo_logreg_v1",
        "test_start": 2024,
        "log_loss": 0.6266,
        "brier": 0.2186,
        "accuracy": 0.65,
        "test_games": 680,
    }


def test_jobs_run_steps_in_order():
    """Jobs run games, then odds, then retrain, in that order."""
    assert JOBS["all"] == ["load_games", "fetch_odds", "retrain"]
    assert JOBS["ingest"] == ["load_games", "fetch_odds"]