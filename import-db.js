// Importe les fichiers de db-export/ dans MongoDB.
//   node import-db.js           -> n'importe que les collections vides (ne touche pas à vos données)
//   node import-db.js --force   -> vide d'abord chaque collection importée, puis la remplace
const fs = require("fs");
const path = require("path");
const { EJSON } = require("bson");
const { MongoClient } = require("mongodb");
const { URI, DB_NAME } = require("./config");

const force = process.argv.includes("--force");
const dir = path.join(__dirname, "db-export");

(async () => {
  const client = new MongoClient(URI);
  await client.connect();
  const db = client.db(DB_NAME);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  if (!files.length) console.log("No export files found in db-export/");
  for (const f of files) {
    const name = f.replace(/\.json$/, "");
    const docs = EJSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    const col = db.collection(name);
    if (force) await col.deleteMany({});
    else if ((await col.countDocuments()) > 0) { console.log(name + ": not empty, skipped (use --force to replace)"); continue; }
    if (docs.length) await col.insertMany(docs);
    console.log(name + ": " + docs.length + " document(s) imported");
  }
  await client.close();
  console.log("Done. Next: node setup-db.js, then node set-passwords.js");
})().catch((e) => { console.error("import failed:", e.message); process.exit(1); });
