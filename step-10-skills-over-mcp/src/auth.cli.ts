// Used only by Better Auth's CLI, in Node.js, to generate the D1 schema:
//   npm run auth:generate
// The CLI reads which plugins are on and compares them with an empty SQLite
// database in memory, so it writes the CREATE TABLE statements for all of
// them. The Worker builds its real instance, on D1, in src/auth.ts.
import { DatabaseSync } from "node:sqlite";
import { authOptions } from "./auth.js";

export const auth = authOptions(
  {
    DB: undefined,
    BETTER_AUTH_SECRET: "cli-placeholder-secret-cli-placeholder-secret",
    BETTER_AUTH_URL: "http://localhost:8787",
  },
  new DatabaseSync(":memory:"),
);
