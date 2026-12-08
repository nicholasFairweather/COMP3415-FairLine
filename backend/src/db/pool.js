import fs from "fs";
import pg from "pg";

const Pool = pg.Pool;

// SSL: RDS requires encrypted connections; local Docker does not.
//   DB_SSL_CA=path/to/global-bundle.pem  -> encrypted AND the server certificate is verified (best)
//   DB_SSL=true                          -> encrypted, certificate not verified (simplest)
//   neither                              -> no SSL (local development)
function sslConfig() {
    if (process.env.DB_SSL_CA) {
        return {
            ca: fs.readFileSync(process.env.DB_SSL_CA).toString(),
            rejectUnauthorized: true,
        };
    }
    if (process.env.DB_SSL === "true") {
        return { rejectUnauthorized: false };
    }
    return false;
}

// With only DB_USER and DB_PASSWORD set, this connects to the local Docker
// database exactly as before.
const pool = new Pool({
    user: process.env.DB_USER,
    host: process.env.DB_HOST || "localhost",
    database: process.env.DB_NAME || "fairline",
    password: process.env.DB_PASSWORD,
    port: Number(process.env.DB_PORT) || 5432,
    ssl: sslConfig(),
    max: 10,                        // a micro RDS instance has limited connections
    connectionTimeoutMillis: 10000, // fail fast instead of hanging
});

export default pool;