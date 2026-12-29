// Usage: node scripts/set-admin.cjs --grant|--revoke <username>
// Commande d'administration locale, jamais exposée au navigateur.
const { MongoClient } = require("mongodb");
const { URI, DB_NAME } = require("../config");
const [action, username, ...rest] = process.argv.slice(2);
async function main() {
  if (!["--grant", "--revoke"].includes(action) || !username || rest.length) {
    throw new Error("Usage: node scripts/set-admin.cjs --grant|--revoke <username>");
  }
  const client = new MongoClient(URI);
  try {
    await client.connect();
    const role = action === "--grant" ? "admin" : "member";
    const result = await client.db(DB_NAME).collection("users").updateOne({ username }, { $set: { role } });
    if (!result.matchedCount) throw new Error("Compte introuvable (nom d'utilisateur exact requis).");
    console.log("Base : " + DB_NAME + " | " + username + " | role : " + role);
  } finally { await client.close(); }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
