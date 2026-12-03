// Grading picks and personal performance
import pool from "../db/pool.js";
import { americanToDecimal } from "./oddsMath.js";

export const DEFAULT_STAKE = 100;

export async function gradePicks() {
    await pool.query(
        `UPDATE picks p
         SET status = CASE
                 WHEN g.home_team_score = g.away_team_score THEN 'push'
                 WHEN (g.home_team_score > g.away_team_score) = (p.team_picked = g.home_team) THEN 'won'
                 ELSE 'lost'
             END,
             updated_at = NOW()
         FROM games g
         WHERE p.game_id = g.game_id
           AND p.status = 'pending'
           AND g.home_team_score IS NOT NULL
           AND g.away_team_score IS NOT NULL`
    );
}

// Profit on one graded pick, using the odds recorded when it was saved
export function pickProfit(status, odds, stake) {
    if (status === "won") return stake * (americanToDecimal(odds) - 1);
    if (status === "lost") return -stake;
    return 0; // push: the stake comes back
}

// Record, accuracy and simulated ROI from a list of picks ({ status, odds_at_pick, stake })
export function summarize(picks) {
    const count = (status) => picks.filter((p) => p.status === status).length;
    const won = count("won");
    const lost = count("lost");
    const push = count("push");
    const decided = won + lost;

    // ROI only counts won/lost picks that have recorded odds
    let staked = 0;
    let profit = 0;
    for (const p of picks) {
        if ((p.status !== "won" && p.status !== "lost") || p.odds_at_pick == null) continue;
        const stake = p.stake == null ? DEFAULT_STAKE : Number(p.stake);
        staked += stake;
        profit += pickProfit(p.status, p.odds_at_pick, stake);
    }

    const round = (x, places) => Math.round(x * 10 ** places) / 10 ** places;

    return {
        record: { won, lost, push },
        graded: won + lost + push,
        pending: count("pending"),
        accuracy: decided ? round(won / decided, 4) : null,
        staked: round(staked, 2),
        profit: round(profit, 2),
        roi: staked ? round(profit / staked, 4) : null,
    };
}