"""Runs the data pipeline (load games, fetch odds, retrain) and logs each run to ingestion_runs for the admin page (US-09).

Usage: python -m src.pipeline [all | ingest | retrain | load_games | fetch_odds]
"""
import io
import json
import sys
import traceback
from contextlib import redirect_stderr, redirect_stdout

# Which steps each job runs, in order.
JOBS = {
    "all": ["load_games", "fetch_odds", "retrain"],
    "ingest": ["load_games", "fetch_odds"],
    "retrain": ["retrain"],
    "load_games": ["load_games"],
    "fetch_odds": ["fetch_odds"],
}

# Key of the real model's row in baseline_metrics.json.
MODEL_RESULT_KEY = "model (logreg on elo_diff)"


def status_from_log(source: str, log: str) -> str:
    """Returns "incomplete" if fetch_odds skipped unmatched games, otherwise "success"."""
    if source == "fetch_odds" and "No matching game in the database" in log:
        return "incomplete"
    return "success"


def metrics_from_file(metrics_file: dict) -> dict:
    """Pulls the model's version, log loss, Brier score and accuracy out of baseline_metrics.json."""
    result = metrics_file["results"][MODEL_RESULT_KEY]
    return {
        "version": metrics_file["version"],
        "test_start": metrics_file["test_start"],
        "log_loss": round(result["log_loss"], 4),
        "brier": round(result["brier"], 4),
        "accuracy": round(result["accuracy"], 4),
        "test_games": result["n"],
    }


class Tee(io.TextIOBase):
    """Prints output to the terminal and also keeps a copy to save as the run's log."""

    def __init__(self, terminal):
        self.terminal = terminal
        self.buffer = io.StringIO()

    def write(self, text):
        self.terminal.write(text)
        self.buffer.write(text)
        return len(text)

    def flush(self):
        self.terminal.flush()


def run_load_games() -> None:
    """Loads NFL games and scores into the games table."""
    from src.ingest import load_games

    load_games.main(load_games.DEFAULT_SEASONS)


def run_fetch_odds() -> None:
    """Fetches the latest odds from The Odds API (1 credit) into the odds table."""
    from src.ingest import fetch_odds

    fetch_odds.main([])


def run_retrain() -> dict:
    """Retrains the model, writes new predictions for upcoming games, and returns the model's metrics."""
    from src.model import predict, train_baseline

    train_baseline.main()
    predict.main(upcoming_only=True)
    with open(train_baseline.MODELS_DIR / "baseline_metrics.json") as f:
        return metrics_from_file(json.load(f))


# Step name -> function that runs it.
STEPS = {"load_games": run_load_games, "fetch_odds": run_fetch_odds, "retrain": run_retrain}


def run_step(source: str) -> bool:
    """Runs one step, saves its status and log to ingestion_runs, and returns False if it crashed."""
    from sqlalchemy import text

    from src.db import engine

    with engine.begin() as conn:
        run_id = conn.execute(
            text("INSERT INTO ingestion_runs (source) VALUES (:source) RETURNING run_id"), {"source": source}
        ).scalar()

    out = Tee(sys.stdout)
    err = Tee(sys.stderr)
    metrics = None
    try:
        with redirect_stdout(out), redirect_stderr(err):
            metrics = STEPS[source]()
        log = out.buffer.getvalue() + err.buffer.getvalue()
        status = status_from_log(source, log)
    except Exception:
        log = out.buffer.getvalue() + err.buffer.getvalue() + "\n" + traceback.format_exc()
        status = "failed"
        print(traceback.format_exc(), file=sys.stderr)

    with engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE ingestion_runs SET status = :status, finished_at = NOW(), log = :log, "
                "metrics = CAST(:metrics AS JSONB) WHERE run_id = :run_id"
            ),
            {"status": status, "log": log, "run_id": run_id,
             "metrics": json.dumps(metrics) if metrics else None},
        )
    print(f"[pipeline] {source}: {status} (run {run_id})")
    return status != "failed"


def main(argv: list[str]) -> int:
    """Runs every step of the chosen job and returns 0 if none failed, 1 if any did, 2 for an unknown job."""
    job = argv[0] if argv else "all"
    if job not in JOBS:
        print(f"Unknown job '{job}'. Choose one of: {', '.join(JOBS)}", file=sys.stderr)
        return 2

    ok = True
    for source in JOBS[job]:
        ok = run_step(source) and ok
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))