// Habillage des comptes fictifs importés, en local uniquement.
// Sans --apply : lecture et prévisualisation, aucune écriture.
const { MongoClient } = require("mongodb");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const root = path.resolve(__dirname, "..");
const seedPath = path.join(root, "db-export", "users.json");
const args = process.argv.slice(2);
const apply = args.includes("--apply");
const namesArg = args.find(a => a.startsWith("--users="));
if (args.some(a => a !== "--apply" && !a.startsWith("--users="))) {
  console.error("Usage: node scripts/seed-demo-avatars.cjs [--users=nom1,nom2] [--apply]");
  process.exit(1);
}

// Propositions éditables UNIQUEMENT pour les personnages fictifs connus du jeu de données.
// Aucune déduction automatique sur les comptes réels ou sur les noms non reconnus.
const genders = new Map([
  ...["karim", "anas", "yassine", "hamza", "youssef", "zakaria", "mehdi", "ayoub", "omar", "amine", "ilyas", "younes"].map(n => [n, "male"]),
  ...["sara", "imane", "lina", "hajar", "meryem", "khadija", "soukaina", "nadia", "salma", "rania", "fatima", "chaimae"].map(n => [n, "female"])
]);
const choices = {
  male: [1, 3, 5, 7, 9, 11],
  female: [2, 4, 6, 8, 10, 12],
};
const key = i => "portrait-" + String(i).padStart(2, "0");
const rank = name => createHash("sha256").update(name).digest("hex");
const valid = /^portrait-(0[1-9]|1[0-2])$/;

function demoNames() {
  // Une liste explicite est possible lorsque les données importées ne sont pas disponibles.
  if (namesArg) return [...new Set(namesArg.slice(8).split(",").map(s => s.trim().toLowerCase()).filter(Boolean))];
  let data;
  try { data = JSON.parse(readFileSync(seedPath, "utf8")); }
  catch (e) {
    throw new Error("Impossible de lire db-export/users.json. Pour une liste de personnages réellement fictifs, utiliser --users=nom1,nom2.");
  }
  const list = Array.isArray(data) ? data : data.users || data.documents || data.data;
  if (!Array.isArray(list)) throw new Error("Format d'export non reconnu. Indiquer explicitement les comptes fictifs avec --users=...");
  return [...new Set(list.map(u => u.username).filter(n => typeof n === "string"))];
}

async function main() {
  const names = demoNames();
  if (!names.length) throw new Error("Aucun compte fictif sélectionné.");
  // Nom et adresse fixes : aucune connexion Atlas et aucun fichier .env chargé.
  const client = new MongoClient("mongodb://127.0.0.1:27017", { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    const users = client.db("social").collection("users");
    const rows = await users.find({ username: { $in: names } }, {
      projection: { username: 1, gender: 1, avatarFileId: 1, demoAvatar: 1, demoAvatarOptOut: 1 }
    }).toArray();
    if (!rows.length) throw new Error("Aucun compte de la liste trouvé dans la base locale social.");
    rows.sort((a, b) => rank(a.username).localeCompare(rank(b.username)));
    const plan = rows.map(u => ({
      u, gender: u.gender === undefined ? genders.get(u.username) : undefined,
      portrait: undefined
    }));
    const missing = plan.filter(({ u }) => !u.avatarFileId);
    const target = Math.round(missing.length / 2);
    const assigned = missing.filter(({ u }) => valid.test(u.demoAvatar || "")).length;
    let left = Math.max(0, target - assigned);
    const used = new Map();
    for (const { u } of missing) {
      if (valid.test(u.demoAvatar || "")) used.set(u.demoAvatar, (used.get(u.demoAvatar) || 0) + 1);
    }

    for (const row of missing) {
      const { u } = row;
      if (!left) break;
      if (u.demoAvatar || u.demoAvatarOptOut) continue;
      const gender = u.gender ?? row.gender;
      if (!Object.prototype.hasOwnProperty.call(choices, gender)) continue;
      // Favoriser des visages différents et respecter les genres explicitement choisis.
      const pool = choices[gender].map(key).sort((a,b) => (used.get(a)||0) - (used.get(b)||0));
      row.portrait = pool[0];
      used.set(row.portrait, (used.get(row.portrait) || 0) + 1);
      left--;
    }
    const actions = plan.filter(p => p.gender || p.portrait);
    console.log("Base locale : social. Comptes sélectionnés : " + rows.length);
    console.log("Sans photo personnelle : " + missing.length + " | cible portraits : " + target + " | déjà présents : " + assigned);
    console.table(plan.slice().sort((a,b) => a.u.username.localeCompare(b.u.username)).map(({u,gender,portrait}) => ({
      compte: u.username,
      genre: u.gender ?? gender ?? "non renseigne",
      genre_propose: gender || "-",
      avatar: u.avatarFileId ? "photo conservee" : portrait || u.demoAvatar || "par defaut",
    })));
    const missingNames = names.filter(n => !rows.some(u => u.username === n));
    if (missingNames.length) console.log("Comptes absents : " + missingNames.join(", "));
    if (left) console.log("Objectif limité : " + left + " portrait(s) non attribué(s) (genre inconnu ou choix de retrait).");
    if (!apply) {
      console.log("PREVISUALISATION : aucune modification. Vérifier que ces comptes sont fictifs et les genres proposés acceptables avant --apply.");
      return;
    }
    let changedGender = 0, changedPortrait = 0;
    for (const {u,gender,portrait} of actions) {
      if (gender) {
        const r = await users.updateOne({ _id: u._id, gender: { $exists: false } }, { $set: { gender } });
        changedGender += r.modifiedCount;
      }
      if (portrait) {
        const r = await users.updateOne({
          _id: u._id, avatarFileId: null, gender: u.gender ?? gender,
          demoAvatarOptOut: { $ne: true }, demoAvatar: null
        }, { $set: { demoAvatar: portrait } });
        changedPortrait += r.modifiedCount;
      }
    }
    console.log("APPLIQUE : " + changedGender + " genres de demonstration ; " + changedPortrait + " portraits fictifs.");
  } finally {
    await client.close();
  }
}

main().catch(err => { console.error(err.message); process.exitCode = 1; });
