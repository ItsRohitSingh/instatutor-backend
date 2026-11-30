# InstaTutor backend

Cloudflare Worker API for InstaTutor. The Worker keeps the Gemini API key and tutor prompts server-side; the Angular app sends study and chat requests to this API.

## Local development

1. Install Node.js 22.12 or newer.
2. From this directory, run `npm install`.
3. Copy `.dev.vars.example` to `.dev.vars` and set `GEMINI_API_KEY` to your Gemini API key.
4. Run `npm run dev`. The Worker listens at `http://localhost:8787`.
5. Check `http://localhost:8787/health` for `{ "status": "ok" }`.

`.dev.vars` is ignored by Git. Never commit API keys.

## API

- `GET /health` — health check.
- `POST /api/test` — tests the configured Gemini key.
- `POST /api/generate` — accepts `{ "content": "...", "sourceType": "text|topic", "mode": "standard|quiz|socratic" }` and returns a study-session JSON object.
- `POST /api/chat` — accepts the conversation and active study context, returning `{ "content": "...", "isHint": true|false }`.

The browser origin allowlist is configured in `wrangler.jsonc` as `ALLOWED_ORIGINS`. Update it to match the deployed Pages domain if that domain differs from `https://itsrohitsingh.github.io`. API endpoints have a best-effort limit of 12 requests per client IP per minute. The rate-limit `namespace_id` must be unique in your Cloudflare account; change the sample value in `wrangler.jsonc` if it is already in use. Cloudflare’s rate-limit counters are approximate and local to each Cloudflare location; CORS and rate limiting do not provide authentication.

## Deploy

1. Create a Cloudflare account and enable the `workers.dev` subdomain.
2. From this directory, run `npx wrangler login`.
3. Deploy the Worker once with `npm run deploy`.
4. Set the API key as a Worker secret: `npx wrangler secret put GEMINI_API_KEY`.
5. Copy the `workers.dev` URL shown by Wrangler and use it as `INSTATUTOR_API_URL` in the GitHub repository’s Actions variables.

To deploy from GitHub Actions, add repository Actions secrets named `CLOUDFLARE_API_TOKEN` (scoped to edit Workers) and `CLOUDFLARE_ACCOUNT_ID`. The workflow at `.github/workflows/deploy-worker.yml` deploys this Worker on pushes to `main`.

The Cloudflare Worker Free plan has usage limits, and Gemini API usage is billed separately according to your Google AI plan.
