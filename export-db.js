// Exporte la base en fichiers JSON lisibles dans le dossier db-export/ (aucun outil à installer).
//   node export-db.js                 -> users, posts, likes, comments, messages
//   node export-db.js --with-media    -> + photos/vidéos (media.files et media.chunks, fichiers volumineux)
// Les mots de passe (passwordHash) et les sessions ne sont JAMAIS exportés.
const fs = require("fs");
const path = require("path");
const { EJSON } = require("bson"); // installé avec le driver mongodb : garde les ObjectId et les dates
const { MongoClient } = require("mongodb");
const { URI, DB_NAME } = require("./config");

const withMedia = process.argv.includes("--with-media");
const collections = ["users", "posts", "likes", "comments", "messages"];
if (withMedia) collections.push("media.files", "media.chunks");

(async () => {
  const client = new MongoClient(URI);
  await client.connect();
  const db = client.db(DB_NAME);
  const dir = path.join(__dirname, "db-export");
  fs.mkdirSync(dir, { recursive: true });
  for (const name of collections) {
    let docs = await db.collection(name).find().toArray();
    if (name === "users") docs = docs.map(({ passwordHash, ...rest }) => rest);
    fs.writeFileSync(path.join(dir, name + ".json"), EJSON.stringify(docs, undefined, 2, { relaxed: false }));
    console.log(name + ": " + docs.length + " document(s)");
  }
  await client.close();
  console.log("Export written to db-export/");
})().catch((e) => { console.error("export failed:", e.message); process.exit(1); });
