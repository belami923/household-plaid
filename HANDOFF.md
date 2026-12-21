# Household ledger: handoff

A personal finance tracker (liquid accounts, illiquid holdings, income and spending, budgets, goals)
with a natural-language assistant. Being moved from a work Claude account to a personal one.

## The pieces

| Piece | Where it lives | State |
|---|---|---|
| Ledger page | `ledger/index.html` in this repo; installed as a Claude artifact | Built. Needs installing in the personal account. |
| Plaid server | `api/index.js`, deployed at https://household-plaid.vercel.app | Live, in Plaid **sandbox** mode. |
| Connected-banks storage | Upstash Redis attached to the Vercel project | Live. |
| Claude connector | Custom connector named `Household Plaid`, URL `https://household-plaid.vercel.app/mcp/<ACCESS_KEY>` | Added by the owner. |
| Weekly email scan | A scheduled task, prompt in `ledger/weekly-scan-prompt.md` | Needs creating in the personal account. |

## What the ledger does

- Net worth split into liquid, illiquid at cost, illiquid at fair value, debts and unfunded commitments.
- Illiquid holdings (angel, fund, carry, real estate): created from uploaded documents; Claude lists the
  cost, proposes a fair value and records the valuation method. Files are read once and never stored.
- Investor updates: "Check email for updates" searches Gmail and puts proposed marks in an Inbox on the
  Accounts page. Nothing is recorded until the owner applies it.
- "Sync banks and cards" pulls balances and transactions through the Household Plaid connector.
- CSV or screenshot statement import, category budgets, goals, and an "Ask or tell" assistant with undo.
- Data conventions for other Claude sessions are in `ledger/guide.json`.

## Tested and not tested

- Tested locally with sample data: page rendering, inbox apply, bank sync against a stubbed connector,
  the Plaid server against a mocked Plaid API.
- Confirmed live: the Vercel deployment, the access key, storage, and Claude detecting the MCP server.
- Not yet run live: a real sync from the ledger, the Gmail check, document reading, the weekly task,
  and the install steps in `ledger/SETUP.md`.

## To finish in the personal Claude account

1. Connect GitHub with access to `belami923/household-plaid`.
2. Connect Gmail (personal address) at https://claude.ai/customize/connectors.
3. Confirm the `Household Plaid` custom connector is in this account, named exactly that.
4. Connect a sandbox bank at https://household-plaid.vercel.app/link (`user_good` / `pass_good`).
5. Start a Claude Code session on this repo and say:
   "Follow ledger/SETUP.md to install the Household ledger in this account."
6. Open the new ledger, go to Accounts, press "Sync banks and cards".
7. Enter balances, add holdings from documents, and run "Check email for updates".

## Going from sandbox to real banks

1. Request Production access in the Plaid dashboard.
2. In Vercel > Settings > Environment Variables, set `PLAID_SECRET` to the Production secret and
   `PLAID_ENV` to `production`, then redeploy (pushing any commit to `main` redeploys).
3. At `/link`, remove the sandbox bank and connect the real ones. Use "Connect a brokerage" for Schwab.

## Housekeeping

- Rotate the Plaid Sandbox secret: it was shown in a chat screenshot. Update `PLAID_SECRET` in Vercel after.
- The connector URL contains the access key. Treat it like a password. To change it, update `ACCESS_KEY`
  in Vercel, redeploy, and re-add the connector with the new URL.
- In the old work account, delete the old "Household ledger" artifact and the scheduled task
  "Weekly investor email scan for Household ledger".
- Sync runs automatically once a day when the ledger is opened (and on click). It is still not continuous:
  if nobody opens the ledger, nothing syncs.
- Imports and bank syncs no longer duplicate each other: a row matches when the amount is identical to the
  cent and the dates are within 4 days, each existing row matching at most once. A synced row that matches an
  imported one is linked to it (`plaidRef`) instead of added. Trade-off: two different charges of the exact
  same amount within 4 days, one only in the CSV and one only in Plaid, would be treated as one.
- Sharing with a spouse is done from the artifact's Share menu (Contributor access).
