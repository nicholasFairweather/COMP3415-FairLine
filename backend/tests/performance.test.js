import request from "supertest";
import app from "../src/app.js";
import pool from "../src/db/pool.js";
import { summarize, pickProfit } from "../src/utils/performance.js";

const BETTOR = "perf-bettor@lakeheadu.ca";
const NEWBIE = "perf-newbie@lakeheadu.ca";
let token, newbieToken, userId;
const games = {};

async function createUser(email) {
    await pool.query("DELETE FROM users WHERE email = $1", [email]);
    await request(app).post("/api/auth/signup").send({ email, password: "password123" });
    const res = await request(app).post("/api/auth/login").send({ email, password: "password123" });
    return res.body.token;
}

async function createGame(name, homeScore, awayScore, daysFromNow) {
    const result = await pool.query(
        `INSERT INTO games (season, week, home_team, away_team, home_team_score, away_team_score, kickoff)
         VALUES (2097, 1, $1, $2, $3, $4, NOW() + make_interval(days => $5)) RETURNING *`,
        [`${name} Home`, `${name} Away`, homeScore, awayScore, daysFromNow]
    );
    games[name] = result.rows[0];
}

// Picks are inserted directly because the API (correctly) refuses picks on games that have started
async function addPick(game, side, odds, stake) {
    const team = side === "home" ? game.home_team : game.away_team;
    await pool.query(
        "INSERT INTO picks (user_id, game_id, team_picked, odds_at_pick, stake) VALUES ($1, $2, $3, $4, $5)",
        [userId, game.game_id, team, odds, stake]
    );
}

beforeAll(async () => {
    await pool.query("DELETE FROM games WHERE season = 2097");
    token = await createUser(BETTOR);
    newbieToken = await createUser(NEWBIE);
    userId = (await pool.query("SELECT user_id FROM users WHERE email = $1", [BETTOR])).rows[0].user_id;

    await createGame("Win", 20, 27, -3);       // away team won
    await createGame("Loss", 30, 10, -3);      // home team won
    await createGame("Tie", 17, 17, -3);       // tie
    await createGame("NoStake", 24, 3, -3);    // home team won
    await createGame("NoOdds", 13, 21, -3);    // away team won
    await createGame("Future", null, null, 5); // not played yet

    await addPick(games.Win, "away", 130, 100);    // won:  +130 on $100 = +$130
    await addPick(games.Loss, "away", -150, 50);   // lost: -$50
    await addPick(games.Tie, "home", -110, 20);    // push: $0, not in ROI
    await addPick(games.NoStake, "home", -200, null); // won with no stake: $100 at -200 = +$50
    await addPick(games.NoOdds, "away", null, 40); // won, but no odds: counts in the record, not in ROI
    await addPick(games.Future, "home", -120, 10); // stays pending
});

afterAll(async () => {
    await pool.query("DELETE FROM games WHERE season = 2097");
    await pool.query("DELETE FROM users WHERE email = ANY($1)", [[BETTOR, NEWBIE]]);
    await pool.end();
});

const auth = (t) => ({ Authorization: `Bearer ${t}` });

describe("US-08 grading picks", () => {
    test("picks on finished games are marked won, lost or push; unplayed games stay pending", async () => {
        const res = await request(app).get("/api/picks").set(auth(token));
        expect(res.status).toBe(200);

        const statusOf = (name) => res.body.find((p) => p.game_id === games[name].game_id).status;
        expect(statusOf("Win")).toBe("won");
        expect(statusOf("Loss")).toBe("lost");
        expect(statusOf("Tie")).toBe("push");
        expect(statusOf("NoStake")).toBe("won");
        expect(statusOf("NoOdds")).toBe("won");
        expect(statusOf("Future")).toBe("pending");
    });
});

describe("US-08 GET /api/picks/stats", () => {
    test("shows record, accuracy and simulated ROI", async () => {
        const res = await request(app).get("/api/picks/stats").set(auth(token));
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            record: { won: 3, lost: 1, push: 1 },
            graded: 5,
            pending: 1,
            accuracy: 0.75,  // 3 won out of 4 decided
            staked: 250,     // $100 + $50 + $100 (default stake); the no-odds pick and the push are left out
            profit: 130,     // +130 - 50 + 50
            roi: 0.52,       // 130 / 250
        });
    });

    test("a bettor with no graded picks gets graded = 0 and empty stats", async () => {
        const res = await request(app).get("/api/picks/stats").set(auth(newbieToken));
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ graded: 0, accuracy: null, roi: null });
    });

    test("not logged in gives 401", async () => {
        const res = await request(app).get("/api/picks/stats");
        expect(res.status).toBe(401);
    });
});

describe("US-08 performance math (no database)", () => {
    test("profit on a pick", () => {
        expect(pickProfit("won", 130, 100)).toBeCloseTo(130, 6);
        expect(pickProfit("won", -150, 150)).toBeCloseTo(100, 6);
        expect(pickProfit("lost", -150, 50)).toBe(-50);
        expect(pickProfit("push", -110, 20)).toBe(0);
    });

    test("pending picks don't count toward accuracy or ROI", () => {
        const s = summarize([{ status: "pending", odds_at_pick: -110, stake: "10.00" }]);
        expect(s).toMatchObject({ graded: 0, pending: 1, accuracy: null, roi: null });
    });
});