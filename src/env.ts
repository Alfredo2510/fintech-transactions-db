// Loads .env when present (Node 22+ built-in, no dotenv dependency). Import this first in scripts.
try {
  process.loadEnvFile();
} catch {
  // no .env file: use the real environment and the defaults
}
