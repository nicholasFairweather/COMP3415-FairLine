// US-09 admin pipeline page. Uses the real database, so Docker Postgres must be running.
import request from "supertest";
import { fileURLToPath } from "url";
import app from "../src/app.js";
import pool from "../src/db/pool.js";

const ADMIN = "admin-test@lakeheadu.ca";
const BETTOR = "admin-bettor@lakeheadu.ca";
let adminToken, bettorToken, firstTestRun;

// Fake retrain command (see tests/fixtures/fakeRetrain.js)
const node = process.execPath;
const envFile = fileURLToPath(new URL("../.env", import.meta.url));
const fake = fileURLToPath(new URL("./fixtures/fakeRetrain.js", import.meta.url));
const fakeRetrain = (arg = "") => `"${node}" --env-file="${envFile}" "${fake}" ${arg}`;

async function createUser(email, role) {
    await pool.query("DELETE FROM users WHERE email = $1", [email]);
    await request(app).post("/api/auth/signup").send({ email, password: "password123" });
    await pool.query("UPDATE users SET role = $1 WHERE email = $2", [role, email]);
    const res = await request(app).post("/api/auth/login").send({ email, password: "password123" });
    return res.body.token;
}

async function addRun(source, status, minutesAgo, metrics = null) {
    const result = await pool.query(
        `INSERT INTO ingestion_runs (source, status, started_at, finished_at, log, metrics)
         VALUES ($1, $2::varchar, NOW() - make_interval(mins => $3),
                 CASE WHEN $2::varchar = 'running' THEN NULL ELSE NOW() END, $4, $5)
         RETURNING run_id`,
        [source, status, minutesAgo, `test log for ${source}`, metrics]
    );
    return result.rows[0].run_id;
}

beforeAll(async () => {
    adminToken = await createUser(ADMIN, "admin");
    bettorToken = await createUser(BETTOR, "bettor");
    const max = await pool.query("SELECT COALESCE(MAX(run_id), 0) AS id FROM ingestion_runs");
    firstTestRun = Number(max.rows[0].id) + 1;
});

afterAll(async () => {
    await pool.query("DELETE FROM ingestion_runs WHERE run_id >= $1", [firstTestRun]);
    await pool.query("DELETE FROM users WHERE email = ANY($1)", [[ADMIN, BETTOR]]);
    await pool.end();
});

const as = (token) => ({ Authorization: `Bearer ${token}` });

describe("Admin access (NFR-06, US-09)", () => {
    test.each([["get", "/api/admin/runs"], ["get", "/api/admin/model"], ["post", "/api/admin/retrain"]])(
        "a bettor gets '403 Access denied' on %s %s", async (method, url) => {
            const res = await request(app)[method](url).set(as(bettorToken));
            expect(res.status).toBe(403);
            expect(res.body.error).toBe("403 Access denied");
        });

    test("a logged-out visitor gets 401", async () => {
        const res = await request(app).get("/api/admin/runs");
        expect(res.status).toBe(401);
    });
});

describe("US-09 pipeline run history", () => {
    let ok, failed, incomplete, stale, running;

    beforeAll(async () => {
        ok = await addRun("load_games", "success", 30);
        failed = await addRun("fetch_odds", "failed", 20);
        incomplete = await addRun("fetch_odds", "incomplete", 10);
        stale = await addRun("load_games", "running", 120);  // never finished
        running = await addRun("load_games", "running", 1);  // still going
    });

    test("shows each run with its date, status and log", async () => {
        const res = await request(app).get("/api/admin/runs").set(as(adminToken));
        expect(res.status).toBe(200);
        const run = res.body.find((r) => r.run_id === ok);
        expect(run).toMatchObject({ source: "load_games", status: "success", log: "test log for load_games", needs_review: false });
        expect(run.started_at).toBeDefined();
    });

    test("failed and incomplete runs are flagged for review", async () => {
        const res = await request(app).get("/api/admin/runs").set(as(adminToken));
        const byId = (id) => res.body.find((r) => r.run_id === id);
        expect(byId(failed).needs_review).toBe(true);
        expect(byId(incomplete).needs_review).toBe(true);
    });

    test("a run stuck on 'running' for over an hour counts as incomplete; a fresh one doesn't", async () => {
        const res = await request(app).get("/api/admin/runs").set(as(adminToken));
        const byId = (id) => res.body.find((r) => r.run_id === id);
        expect(byId(stale)).toMatchObject({ status: "incomplete", needs_review: true });
        expect(byId(running)).toMatchObject({ status: "running", needs_review: false });
    });

    test("newest runs come first", async () => {
        const res = await request(app).get("/api/admin/runs").set(as(adminToken));
        const ids = res.body.map((r) => r.run_id);
        expect(ids.indexOf(running)).toBeLessThan(ids.indexOf(ok));
    });
});

describe("US-09 retrain button", () => {
    afterEach(() => { delete process.env.RETRAIN_COMMAND; });

    test("retraining returns the new log loss, Brier score and accuracy", async () => {
        process.env.RETRAIN_COMMAND = fakeRetrain();
        const res = await request(app).post("/api/admin/retrain").set(as(adminToken));
        expect(res.status).toBe(200);
        expect(res.body.run.status).toBe("success");
        expect(res.body.run.metrics).toMatchObject({ log_loss: 0.6266, brier: 0.2186, accuracy: 0.65 });
    });

    test("the latest retrain's metrics are available for the page", async () => {
        const res = await request(app).get("/api/admin/model").set(as(adminToken));
        expect(res.status).toBe(200);
        expect(res.body.metrics).toMatchObject({ log_loss: 0.6266, brier: 0.2186, accuracy: 0.65 });
    });

    test("a failed retrain gives 'Retrain failed' with its log", async () => {
        process.env.RETRAIN_COMMAND = fakeRetrain("fail");
        const res = await request(app).post("/api/admin/retrain").set(as(adminToken));
        expect(res.status).toBe(500);
        expect(res.body.error).toBe("Retrain failed");
        expect(res.body.log).toContain("fake retrain crashed");
    });
});