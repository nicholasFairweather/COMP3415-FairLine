// Every route here needs an admin login; bettors get "403 Access denied".
import express from "express";
import { exec } from "child_process";
import { fileURLToPath } from "url";
import pool from "../db/pool.js";
import { requireLogin, requireAdmin } from "../middleware/auth.js";

const router = express.Router();
router.use(requireLogin, requireAdmin);

// The ml/ folder, found from this file's location so it works wherever the server is started
const ML_DIR = fileURLToPath(new URL("../../../ml", import.meta.url));

// How the backend starts a retrain. RETRAIN_COMMAND in backend/.env overrides it (the tests use this).
function retrainCommand() {
    if (process.env.RETRAIN_COMMAND) return process.env.RETRAIN_COMMAND;
    const python = process.platform === "win32" ? ".venv\\Scripts\\python" : ".venv/bin/python";
    return `${python} -m src.pipeline retrain`;
}

// A run still "running" after this long almost certainly crashed without finishing
const STALE_AFTER_MINUTES = 60;

// GET /api/admin/runs - pipeline run history, newest first, with problem runs flagged
router.get("/runs", async (req, res) => {
    const result = await pool.query(
        `SELECT run_id, source, started_at, finished_at, log, metrics,
                CASE WHEN status = 'running' AND started_at < NOW() - make_interval(mins => $1)
                     THEN 'incomplete' ELSE status END AS status
         FROM ingestion_runs
         ORDER BY started_at DESC, run_id DESC
         LIMIT 100`,
        [STALE_AFTER_MINUTES]
    );
    res.json(result.rows.map((run) => ({
        ...run,
        needs_review: run.status === "failed" || run.status === "incomplete",
    })));
});

// GET /api/admin/model - the latest successful retrain's metrics (null if never retrained here)
router.get("/model", async (req, res) => {
    const result = await pool.query(
        `SELECT run_id, finished_at, metrics FROM ingestion_runs
         WHERE source = 'retrain' AND status = 'success' AND metrics IS NOT NULL
         ORDER BY finished_at DESC LIMIT 1`
    );
    res.json(result.rows[0] || null);
});

let retraining = false;

// POST /api/admin/retrain - retrains the model and writes new predictions, then returns the metrics.
// Runs ml/src/pipeline.py, which records the run (and its log) in ingestion_runs.
router.post("/retrain", async (req, res) => {
    if (retraining) return res.status(409).json({ error: "A retrain is already running" });
    retraining = true;

    try {
        const started = new Date();
        const output = await new Promise((resolve) => {
            exec(retrainCommand(), { cwd: ML_DIR, timeout: 10 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 },
                (error, stdout, stderr) => resolve({ error, log: `${stdout}${stderr}` }));
        });

        const result = await pool.query(
            `SELECT run_id, status, finished_at, metrics, log FROM ingestion_runs
             WHERE source = 'retrain' AND started_at >= $1
             ORDER BY run_id DESC LIMIT 1`,
            [started]
        );
        const run = result.rows[0];

        if (output.error || !run || run.status !== "success") {
            return res.status(500).json({
                error: "Retrain failed",
                log: (run?.log || output.log || String(output.error)).slice(-4000),
            });
        }
        res.json({ message: "Model retrained", run });
    } finally {
        retraining = false;
    }
});

export default router;