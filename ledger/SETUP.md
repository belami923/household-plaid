# Setting up Household ledger in a Claude account

Instructions for a Claude session asked to install this ledger. The owner is the person asking.

1. Read `ledger/index.html` and publish it as a new private artifact titled **Household ledger**
   (from the file itself; do not rewrite or shorten it).
2. Declare exactly these capabilities on the new artifact, then publish the same file once more so the
   declaration and page are both live:

   ```json
   {
     "db": {},
     "sample": { "images": true },
     "user": {},
     "ui": { "claims": "all" },
     "mcp": { "servers": [
       { "server": "Gmail", "tools": ["search_threads", "get_thread"] },
       { "server": "Household Plaid", "tools": ["list_accounts", "get_transactions"] }
     ] }
   }
   ```

3. Seed the artifact's database (set, no ifVersion):
   - `accounts/checking`: `{"name":"Checking","type":"cash","value":0}`
   - `accounts/schwab`: `{"name":"Charles Schwab brokerage","type":"brokerage","value":0,"institution":"Charles Schwab"}`
   - `accounts/coinbase`: `{"name":"Coinbase","type":"crypto","value":0,"institution":"Coinbase"}`
   - `settings/guide`: the JSON in `ledger/guide.json`
4. Create a weekly scheduled task from `ledger/weekly-scan-prompt.md`, replacing `SLUG` with the new
   artifact's slug. Each run starts a fresh session. Ask the owner for their time zone and preferred day;
   tell them to attach the Gmail connector to the task if you cannot.
5. Tell the owner the artifact's link, and remind them to:
   - connect Gmail in Claude with their personal address,
   - add a custom connector named exactly `Household Plaid` with URL
     `https://household-plaid.vercel.app/mcp/<their ACCESS_KEY>` (they have the key; never ask them to paste it in chat).

The Plaid server in this repository (`api/index.js`) is already deployed on Vercel and needs no changes.
