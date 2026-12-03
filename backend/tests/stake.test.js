//Stake calculator. The endpoint tests use the real database, so Docker Postgres must be running.
import request from "supertest";
import app from "../src/app.js";
import pool from "../src/db/pool.js";
import { kellyFraction, suggestedStake } from "../src/utils/oddsMath.js";

let withModel, noModel, awayEdge;

beforeAll(async () => {
    await pool.query("DELETE FROM games WHERE season = 2095");
    const games = await pool.query(
        `INSERT INTO games (season, week, home_team, away_team, kickoff) VALUES
         (2095, 1, 'Stake Home', 'Stake Away', NOW() + INTERVAL '3 days'),
         (2095, 1, 'NoModel Home', 'NoModel Away', NOW() + INTERVAL '3 days'),
         (2095, 1, 'Dog Home', 'Dog Away', NOW() + INTERVAL '3 days')
         RETURNING *`
    );
    [withModel, noModel, awayEdge] = games.rows;

    await pool.query(
        `INSERT INTO odds (game_id, bookmaker, home_odds, away_odds) VALUES
         ($1, 'draftkings', -150, 130), ($2, 'draftkings', -150, 130), ($3, 'draftkings', -150, 130)`,
        [withModel.game_id, noModel.game_id, awayEdge.game_id]
    );
    await pool.query(
        `INSERT INTO predictions (game_id, home_win_prob, model_version) VALUES
         ($1, 0.62, 'elo_logreg_v1'), ($2, 0.50, 'seed'), ($3, 0.40, 'elo_logreg_v1')`,
        [withModel.game_id, noModel.game_id, awayEdge.game_id]
    );
});

afterAll(async () => {
    await pool.query("DELETE FROM games WHERE season = 2095");
    await pool.end();
});

const stake = (game, query) => request(app).get(`/api/games/${game.game_id}/stake`).query(query);

describe("Kelly stake math (no database)", () => {
    test("full Kelly: 62% model at -150 is 5% of the bankroll", () => {
        expect(kellyFraction(0.62, -150)).toBeCloseTo(0.05, 6);
    });

    test("no edge means a stake of 0, never negative", () => {
        expect(kellyFraction(0.38, 130)).toBe(0);
        expect(suggestedStake(1000, 0.38, 130, "aggressive")).toBe(0);
    });

    test("risk levels use 1/4, 1/2 and full Kelly", () => {
        expect(suggestedStake(1000, 0.62, -150, "conservative")).toBe(12.5);
        expect(suggestedStake(1000, 0.62, -150, "moderate")).toBe(25);
        expect(suggestedStake(1000, 0.62, -150, "aggressive")).toBe(50);
    });
});

describe("US-07 GET /api/games/:id/stake", () => {
    test("valid bankroll and risk give the suggested stake and the illustrative note", async () => {
        const res = await stake(withModel, { bankroll: 1000, risk: "moderate" });
        expect(res.status).toBe(200);
        expect(res.body.home).toMatchObject({ team: "Stake Home", odds: -150, stake: 25, bankroll_share: 0.025 });
        expect(res.body.away.stake).toBe(0);
        expect(res.body.best).toBe("home");
        expect(res.body.note).toBe("Illustrative only, not financial advice");
    });

    test("the underdog gets the stake when the model favours it", async () => {
        const res = await stake(awayEdge, { bankroll: 1000, risk: "moderate" });
        expect(res.status).toBe(200);
        expect(res.body.best).toBe("away");
        expect(res.body.away.stake).toBe(146.15); // 60% at +130: Kelly 29.2%, half of it on $1,000
        expect(res.body.home.stake).toBe(0);
    });

    test.each([[""], ["0"], ["-50"], ["abc"]])("bankroll %p gives 'Enter a bankroll greater than 0'", async (bankroll) => {
        const res = await stake(withModel, { bankroll, risk: "moderate" });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe("Enter a bankroll greater than 0");
    });

    test("missing bankroll gives the same message", async () => {
        const res = await stake(withModel, { risk: "moderate" });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe("Enter a bankroll greater than 0");
    });

    test("an unknown risk level is rejected", async () => {
        const res = await stake(withModel, { bankroll: 1000, risk: "yolo" });
        expect(res.status).toBe(400);
    });

    test("no real model prediction gives 'Stake not available' (seed rows don't count)", async () => {
        const res = await stake(noModel, { bankroll: 1000, risk: "moderate" });
        expect(res.status).toBe(409);
        expect(res.body.error).toBe("Stake not available");
    });

    test("unknown game gives 404", async () => {
        const res = await request(app).get("/api/games/999999/stake").query({ bankroll: 1000, risk: "moderate" });
        expect(res.status).toBe(404);
    });
});