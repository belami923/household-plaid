# Household Plaid (Vercel)

Holds your Plaid credentials and gives Claude read-only balances, transactions and holdings.
It cannot move money. One file of code: `api/index.js`, no dependencies.

## Set up

1. **Plaid**: at dashboard.plaid.com get your `client_id` and a secret (Sandbox to test, Production for real banks).
   Under Developers > API > Allowed redirect URIs add `https://YOUR-PROJECT.vercel.app/link`
   (needed for banks that sign in on their own site, such as Schwab and Chase).
2. **Deploy**: from this folder run `npx vercel` and then `npx vercel --prod`, or push it to a Git repo and import that in Vercel.
3. **Storage**: in the Vercel project, Storage > Create > Upstash for Redis, and connect it to the project.
   This adds `KV_REST_API_URL` and `KV_REST_API_TOKEN` automatically.
4. **Environment variables** (Project > Settings > Environment Variables, Production):
   - `PLAID_CLIENT_ID`
   - `PLAID_SECRET`
   - `PLAID_ENV`: `sandbox` or `production`
   - `ACCESS_KEY`: a random string of 32 or more characters, e.g. from `openssl rand -hex 32`
   Redeploy after adding them.
5. **Connect banks**: open `https://YOUR-PROJECT.vercel.app/link`, enter the access key, and connect each institution.
6. **Add to Claude**: Settings > Connectors > Add custom connector.
   Name it exactly `Household Plaid`. URL: `https://YOUR-PROJECT.vercel.app/mcp/ACCESS_KEY`.
7. In the ledger, press **Sync banks and cards** on the Accounts page.

## Security notes

- The access key in the connector URL is the only thing protecting the data. Treat that URL like a password,
  and change `ACCESS_KEY` (then update the connector) if it leaks.
- Plaid access tokens are stored in your Upstash Redis store. They are read-only tokens.
- Turn off Vercel Deployment Protection for the production domain, or Claude cannot reach the server.
