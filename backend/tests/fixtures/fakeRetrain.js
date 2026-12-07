// Stand-in for "python -m src.pipeline retrain" in the admin tests, so they don't run real training.
// Records a retrain run like the real pipeline does. Pass "fail" to simulate a failed retrain.
import pool from "../../src/db/pool.js";

const ok = process.argv[2] !== "fail";
await pool.query(
    `INSERT INTO ingestion_runs (source, status, finished_at, log, metrics)
     VALUES ('retrain', $1, NOW(), $2, $3)`,
    [
        ok ? "success" : "failed",
        ok ? "fake retrain finished" : "Traceback: fake retrain crashed",
        ok ? JSON.stringify({ version: "elo_logreg_v1", log_loss: 0.6266, brier: 0.2186, accuracy: 0.65, test_games: 680 }) : null,
    ]
);
await pool.end();
process.exit(ok ? 0 : 1);