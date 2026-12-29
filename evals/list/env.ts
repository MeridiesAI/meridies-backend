// Loaded first (--import) by `npm run eval:list`: the list builder's modules import src/env.ts, which validates these
// at import time and loads a .env file. Set unconditionally to local placeholders, and the .env path to nowhere, so the
// eval can never pick up a real (production) project, even when run from a checkout that has one. The eval makes no
// network or database call at all; these only satisfy the schema.
process.env.DOTENV_CONFIG_PATH = "/nonexistent/.env";
process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_ANON_KEY = "eval-placeholder-anon-key-0000";
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
process.env.APP_URL ??= "http://localhost:3000";
