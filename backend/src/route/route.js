import express from "express";
import pool from "../db/pool.js";
import { marketSummary, suggestedStake, kellyFraction, RISK_FRACTION } from "../utils/oddsMath.js";
const router = express.Router();

// Each game with its latest odds and the newest real model prediction.
const GAMES_SQL = `
    SELECT g.*,
           o.bookmaker, o.home_odds, o.away_odds, o.fetched_at AS odds_fetched_at,
           p.home_win_prob::float AS home_win_prob, p.model_version
    FROM games g
    LEFT JOIN LATERAL (
        SELECT bookmaker, home_odds, away_odds, fetched_at
        FROM odds
        WHERE odds.game_id = g.game_id
        ORDER BY fetched_at DESC, bookmaker
        LIMIT 1
    ) o ON true
    LEFT JOIN LATERAL (
        SELECT home_win_prob, model_version
        FROM predictions
        WHERE predictions.game_id = g.game_id AND model_version <> 'seed'
        ORDER BY created_at DESC
        LIMIT 1
    ) p ON true`;

// GET /api/games (US-03) - every game, oldest kickoff first
router.get("/", async (req, res) => {
    const result = await pool.query(`${GAMES_SQL} ORDER BY g.kickoff`);
    res.json(result.rows);
});

// GET /api/games/:id (US-04) - one game plus implied/no-vig probability, model probability, edge and EV
router.get("/:id", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(404).json({ error: "Game not found" });

    const result = await pool.query(`${GAMES_SQL} WHERE g.game_id = $1`, [id]);
    const game = result.rows[0];
    if (!game) return res.status(404).json({ error: "Game not found" });

    res.json({ ...game, market: marketSummary(game.home_odds, game.away_odds, game.home_win_prob) });
});


// GET /api/games/:id/stake?bankroll=1000&risk=moderate
router.get("/:id/stake", async (req, res) => {
    const bankroll = Number(req.query.bankroll);
    const risk = req.query.risk;
    if (!req.query.bankroll || !Number.isFinite(bankroll) || bankroll <= 0) {
        return res.status(400).json({ error: "Enter a bankroll greater than 0" });
    }
    if (!(risk in RISK_FRACTION)) {
        return res.status(400).json({ error: "Choose a risk level: conservative, moderate or aggressive" });
    }

    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(404).json({ error: "Game not found" });
    const result = await pool.query(`${GAMES_SQL} WHERE g.game_id = $1`, [id]);
    const g = result.rows[0];
    if (!g) return res.status(404).json({ error: "Game not found" });
    if (g.home_odds == null || g.away_odds == null || g.home_win_prob == null) {
        return res.status(409).json({ error: "Stake not available" });
    }

    const side = (team, prob, odds) => ({
        team,
        odds,
        stake: suggestedStake(bankroll, prob, odds, risk),
        bankroll_share: Math.round(kellyFraction(prob, odds, RISK_FRACTION[risk]) * 10000) / 10000,
    });
    const home = side(g.home_team, g.home_win_prob, g.home_odds);
    const away = side(g.away_team, 1 - g.home_win_prob, g.away_odds);

    res.json({
        bankroll,
        risk,
        home,
        away,
        // The team to back, if either has a positive edge (Kelly never suggests both)
        best: home.stake > 0 ? "home" : away.stake > 0 ? "away" : null,
        note: "Illustrative only, not financial advice",
    });
});


export default router;