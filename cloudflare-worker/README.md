# Vibes Social Edge Worker (Cloudflare Workers + Durable Objects + D1)

Handles million-user friend presence, Google / Guest authentication, 1-tap "Request to Join" notifications, and optional TURN/signaling over Cloudflare Durable Objects with WebSocket Hibernation.

## Deploy Setup (~2 Minutes)

```bash
cd cloudflare-worker
npm install
npx wrangler login
npx wrangler d1 create vibes-social
```

1. Copy the printed `database_id` into `wrangler.toml` (`[[d1_databases]]`).
2. Initialize the database schema & JWT signing secret:
   ```bash
   npx wrangler d1 execute vibes-social --remote --file=./schema.sql
   npx wrangler secret put JWT_SECRET   # enter any random 32+ char secret
   npm run deploy
   ```
3. Paste the deployed Worker URL (`https://vibes-social.<your-subdomain>.workers.dev`) into:
   - `src-tauri/google-oauth.local.json` (`"social_api_url": "https://..."`), or
   - Vibes **JamView / Settings** live server config / GitHub Secret `VIBES_SOCIAL_API_URL`.
