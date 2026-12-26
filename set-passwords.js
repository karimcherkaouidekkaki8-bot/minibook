// À lancer UNE FOIS : donne un mot de passe aux utilisateurs de test qui n'en ont pas encore.
// Usage :  node set-passwords.js            (mot de passe par défaut : Test1234)
//          node set-passwords.js MonMotDePasse
const crypto = require("crypto");
const { MongoClient } = require("mongodb");

const { URI, DB_NAME } = require("./config");

const scrypt = (password, salt) =>
  new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key)))
  );

// Même format que dans server.js : scrypt$sel$hash
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt);
  return "scrypt$" + salt.toString("hex") + "$" + key.toString("hex");
}

(async () => {
  const password = process.argv[2] || "Test1234";
  const client = new MongoClient(URI);
  try {
    await client.connect();
    const users = client.db(DB_NAME).collection("users");
    let count = 0;
    for await (const u of users.find({ passwordHash: { $exists: false } })) {
      // un sel différent pour chaque utilisateur : les hash ne se ressemblent pas
      await users.updateOne({ _id: u._id }, { $set: { passwordHash: await hashPassword(password) } });
      count += 1;
    }
    console.log(count + " user(s) updated. Their password is: " + password);
  } catch (e) {
    console.error("Failed:", e.message);
    process.exitCode = 1;
  } finally {
    await client.close();
  }
})();
