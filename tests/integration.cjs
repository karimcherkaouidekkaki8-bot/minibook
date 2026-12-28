// Tests d'intégration locaux : aucune donnée réelle, aucun accès à Atlas.
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { MongoClient, ObjectId } = require("mongodb");

const root = path.resolve(__dirname, "..");
const uri = "mongodb://127.0.0.1:27017";
const dbName = "minibook_test_" + randomBytes(8).toString("hex");
const password = "Test-" + randomBytes(12).toString("hex");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQzQz5DwADOwHScJdE9gAAAABJRU5ErkJggg==", "base64");
const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
let base, passed = 0;

async function freePort() {
  const socket = net.createServer();
  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const port = socket.address().port;
      socket.close(err => err ? reject(err) : resolve(port));
    });
  });
}

async function request(session, method, route, data, expected = 200, raw = false) {
  const headers = {};
  if (session?.cookie) headers.Cookie = session.cookie;
  if (data !== undefined) headers["Content-Type"] = raw ? "image/png" : "application/json";
  const res = await fetch(base + route, {
    method, headers, body: data === undefined ? undefined : raw ? data : JSON.stringify(data),
    signal: AbortSignal.timeout(15000), redirect: "error"
  });
  const cookie = res.headers.get("set-cookie");
  if (session && cookie) session.cookie = cookie.split(";")[0];
  assert.equal(res.status, expected, method + " " + route + " : HTTP " + res.status);
  if (method === "GET" && route.startsWith("/api/media/") && expected === 200) {
    // Toutes les pièces jointes de ce jeu de test sont au format PNG.
    assert.equal(res.headers.get("content-type"), "image/png", "Type MIME GridFS");
  }
  if ((res.headers.get("content-type") || "").includes("application/json")) return res.json();
  return Buffer.from(await res.arrayBuffer());
}

async function check(name, fn) {
  try {
    await fn();
    console.log("[OK] " + name);
    passed++;
  } catch (err) {
    throw new Error(name + " : " + err.message);
  }
}

async function register(session, username, gender) {
  const user = await request(session, "POST", "/api/auth/register",
    { username, email: username + "@example.invalid", password, gender }, 201);
  assert.ok(session.cookie);
  assert.equal(user.username, username);
  assert.equal(user.passwordHash, undefined);
  return user._id;
}

async function main() {
  // CWD temporaire : config.js ne charge pas le .env du vrai projet.
  const cwd = mkdtempSync(path.join(tmpdir(), "minibook-tests-"));
  const db = client.db(dbName);
  let child, childDone, ownedDb = false;
  try {
    await client.connect();
    assert.equal((await db.listCollections().toArray()).length, 0, "Base de test non vide");
    ownedDb = true;
    const port = await freePort();
    const env = { ...process.env, MONGO_URI: uri, MONGO_DB: dbName, PORT: String(port), COOKIE_SECURE: "false" };
    base = "http://127.0.0.1:" + port;
    console.log("Base isolee : " + dbName);
    const setup = spawnSync(process.execPath, [path.join(root, "setup-db.js")], { cwd, env, stdio: "inherit", timeout: 60000 });
    if (setup.error) throw setup.error;
    assert.equal(setup.status, 0, "Echec de setup-db.js");

    child = spawn(process.execPath, [path.join(root, "server.js")], { cwd, env, stdio: ["ignore", "pipe", "inherit"] });
    childDone = new Promise(resolve => child.once("close", resolve));
    await new Promise((resolve, reject) => {
      let output = "";
      const timeout = setTimeout(() => reject(new Error("Demarrage du serveur trop long")), 60000);
      const fail = err => { clearTimeout(timeout); reject(err); };
      child.once("error", fail);
      child.once("exit", code => fail(new Error("Serveur arrete : " + code)));
      child.stdout.on("data", chunk => {
        output += chunk.toString();
        if (output.includes("minibook running on http://localhost:" + port)) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });

    const a = {}, b = {}, c = {};
    let alice, bob, post, comment, avatar, attachment;
    await check("Authentification, comptes uniques et routes protegees", async () => {
      await request({}, "GET", "/api/stats", undefined, 401);
      alice = await register(a, "alice_test", "female");
      bob = await register(b, "bob_test", "male");
      await register(c, "charlie_test");
      await request({}, "POST", "/api/auth/register", { username: "alice_test", email: "dup@example.invalid", password }, 409);
      await request({}, "POST", "/api/auth/login", { identifier: "alice_test", password: "incorrect" }, 401);
      const login = {};
      assert.equal((await request(login, "POST", "/api/auth/login", { identifier: "alice_test", password }))._id, alice);
      assert.equal((await request(login, "GET", "/api/auth/me"))._id, alice);
      const old = { cookie: login.cookie };
      await request(login, "POST", "/api/auth/logout");
      await request(old, "GET", "/api/auth/me", undefined, 401);
    });

    await check("Profil : modification, validation et suivi", async () => {
      const profile = await request(a, "PATCH", "/api/users/me/profile", { city: "Sale", bio: "Test MongoDB", username: "intrus" });
      assert.equal(profile.city, "Sale");
      assert.equal(profile.bio, "Test MongoDB");
      assert.equal(profile.username, "alice_test");
      await request(a, "PATCH", "/api/users/me/profile", { city: "x".repeat(51) }, 400);
      assert.equal((await request(b, "GET", "/api/users/" + alice)).bio, "Test MongoDB");
      assert.equal((await request(b, "POST", "/api/users/" + alice + "/follow")).followersCount, 1);
      assert.equal((await request(b, "POST", "/api/users/" + alice + "/follow")).followersCount, 0);
    });

    await check("Genre et avatars : preferences, donnees privees et portraits", async () => {
      const getProfile = (s, id) => request(s, "GET", "/api/users/" + id);
      const own = await request(a, "GET", "/api/auth/me");
      assert.equal(own.gender, "female");
      assert.equal(own.avatarKey, "female");
      assert.equal((await request(c, "GET", "/api/auth/me")).avatarKey, "neutral");
      const publicProfile = await getProfile(b, alice);
      assert.equal(publicProfile.gender, undefined);
      assert.equal(publicProfile.avatarKey, "female");
      assert.equal((await getProfile(a, bob)).avatarKey, "male");
      await request(a, "PATCH", "/api/users/me/profile", { gender: "other-value" }, 400);
      await request({}, "POST", "/api/auth/register", {
        username: "bad_gender", email: "bad@example.invalid", password, gender: "invalid"
      }, 400);
      await assert.rejects(db.collection("users").updateOne({ _id: new ObjectId(alice) }, { $set: { gender: "invalid" } }), e => e.code === 121);
      const files = db.collection("users");
      await files.updateOne({ _id: new ObjectId(bob) }, { $set: { demoAvatar: "portrait-01" } });
      assert.equal((await getProfile(a, bob)).avatarKey, "portrait-01");
      // L'utilisateur peut retirer son portrait fictif et ne pas être resélectionné.
      assert.equal((await request(b, "DELETE", "/api/users/me/avatar")).avatarKey, "male");
      assert.equal((await files.findOne({ _id: new ObjectId(bob) })).demoAvatarOptOut, true);
      const changed = await request(a, "PATCH", "/api/users/me/profile", { gender: "unspecified" });
      assert.equal(changed.avatarKey, "neutral");
      await request(a, "PATCH", "/api/users/me/profile", { gender: "female" });
      for (const asset of ["male", "female", "neutral", ...Array.from({length:12},(_,i)=>"portrait-"+String(i+1).padStart(2,"0"))]) {
        const bytes = await request({}, "GET", "/avatars/" + asset + ".webp");
        assert.equal(bytes.subarray(0, 4).toString(), "RIFF");
        assert.equal(bytes.subarray(8, 12).toString(), "WEBP");
      }
    });

    await check("Hashtags : recherche, tri, pagination et popularite", async () => {
      const ids = [];
      for (let i = 0; i < 12; i++) {
        ids.push((await request(a, "POST", "/api/posts", { content: "Publication " + i, tags: "MongoDB,mongodb" }, 201))._id);
      }
      post = ids[11];
      const p1 = await request(b, "GET", "/api/posts/search?tag=%23MongoDB&page=1");
      const p2 = await request(b, "GET", "/api/posts/search?tag=mongodb&page=2");
      assert.equal(p1.items.length, 10);
      assert.equal(p1.items[0].author.avatarKey, "female");
      assert.equal(p1.items[0].author.gender, undefined);
      assert.equal(p1.hasMore, true);
      assert.equal(p2.hasMore, false);
      assert.deepEqual([...p1.items, ...p2.items].map(p => p._id), ids.reverse());
      assert.equal((await request(b, "GET", "/api/posts/search?tag=absent")).items.length, 0);
      await request(b, "GET", "/api/posts/search", undefined, 400);
      assert.deepEqual(await request(b, "GET", "/api/posts/trending-tags"), [{ postsCount: 12, tag: "mongodb" }]);
    });

    await check("Likes, commentaires et interdiction de modifier ceux des autres", async () => {
      assert.equal((await request(b, "POST", "/api/posts/" + post + "/like")).likesCount, 1);
      assert.equal((await request(b, "POST", "/api/posts/" + post + "/like")).likesCount, 0);
      assert.equal((await request(b, "POST", "/api/posts/" + post + "/like")).likesCount, 1);
      const route = "/api/posts/" + post + "/comments";
      comment = (await request(b, "POST", route, { text: "Original" }, 201))._id;
      await request(a, "PATCH", route + "/" + comment, { text: "Interdit" }, 404);
      await request(a, "DELETE", route + "/" + comment, undefined, 404);
      const edited = await request(b, "PATCH", route + "/" + comment, { text: "Modifie" });
      assert.equal(edited.text, "Modifie");
      assert.equal(edited.avatarKey, "male");
      assert.ok(edited.editedAt);
      assert.equal((await request(b, "GET", route))[0].text, "Modifie");
      await request(b, "DELETE", "/api/posts/" + post, undefined, 403);
    });

    await check("Statistiques : totaux, regroupements et engagement", async () => {
      const s = await request(a, "GET", "/api/stats");
      assert.equal(s.usersCount, 3);
      assert.equal(s.postsCount, 12);
      assert.equal(s.likesCount, 1);
      assert.equal(s.commentsCount, 1);
      assert.equal(s.monthly.reduce((sum, m) => sum + m.postsCount, 0), 12);
      assert.equal(s.activeAuthors[0].username, "alice_test");
      assert.equal(s.activeAuthors[0].avatarKey, "female");
      assert.equal(s.activeAuthors[0].postsCount, 12);
      assert.equal(s.topPosts[0].engagement, 2);
    });

    await check("Suppression de commentaire, compteurs et cascade de publication", async () => {
      const route = "/api/posts/" + post + "/comments";
      assert.equal((await request(b, "DELETE", route + "/" + comment)).commentsCount, 0);
      await request(b, "DELETE", route + "/" + comment, undefined, 404);
      await request(b, "POST", route, { text: "A supprimer avec le post" }, 201);
      await request(a, "DELETE", "/api/posts/" + post);
      const filter = { postId: new ObjectId(post) };
      assert.equal(await db.collection("likes").countDocuments(filter), 0);
      assert.equal(await db.collection("comments").countDocuments(filter), 0);
      const s = await request(a, "GET", "/api/stats");
      assert.equal(s.postsCount, 11);
      assert.equal(s.likesCount, 0);
      assert.equal(s.commentsCount, 0);
    });

    await check("GridFS : ajout, lecture, remplacement et retrait de photo", async () => {
      const route = "/api/users/me/avatar";
      await request(a, "PUT", route, Buffer.from("not an image"), 400, true);
      avatar = (await request(a, "PUT", route, png, 200, true)).avatarFileId;
      assert.equal((await request(b, "GET", "/api/users/" + alice)).avatarFileId, avatar);
      assert.deepEqual(await request(b, "GET", "/api/media/" + avatar), png);
      const fileFilter = { _id: new ObjectId(avatar) };
      const files = db.collection("media.files");
      assert.equal((await files.findOne(fileFilter)).metadata.contentType, "image/png");
      // Simuler un fichier écrit avant la migration, dans la base de test uniquement.
      await files.updateOne(fileFilter, { $set: { contentType: "image/png" }, $unset: { "metadata.contentType": "" } });
      assert.deepEqual(await request(b, "GET", "/api/media/" + avatar), png);
      const next = (await request(a, "PUT", route, png, 200, true)).avatarFileId;
      assert.notEqual(next, avatar);
      await request(b, "GET", "/api/media/" + avatar, undefined, 404);
      assert.equal((await request(a, "DELETE", route)).avatarFileId, null);
      assert.equal((await request(b, "GET", "/api/users/" + alice)).avatarFileId, null);
      await request(b, "GET", "/api/media/" + next, undefined, 404);
      assert.equal(await db.collection("media.files").countDocuments(), 0);
      assert.equal(await db.collection("media.chunks").countDocuments(), 0);
    });

    await check("Messagerie : pieces jointes privees, non-lus et lecture", async () => {
      attachment = (await request(a, "POST", "/api/media?name=test.png", png, 201, true)).fileId;
      await request(c, "GET", "/api/media/" + attachment, undefined, 403);
      await request(a, "POST", "/api/messages", { to: bob, text: "Message prive", mediaId: attachment }, 201);
      assert.equal((await request(b, "GET", "/api/messages/unread")).count, 1);
      const list = await request(b, "GET", "/api/conversations");
      assert.equal(list[0].other.username, "alice_test");
      assert.equal(list[0].other.avatarKey, "female");
      assert.equal(list[0].other.gender, undefined);
      assert.equal(list[0].unread, 1);
      assert.equal((await request(b, "GET", "/api/messages/" + alice)).messages[0].text, "Message prive");
      assert.equal((await request(b, "GET", "/api/messages/unread")).count, 0);
      assert.deepEqual(await request(b, "GET", "/api/media/" + attachment), png);
      assert.deepEqual(await request(a, "GET", "/api/media/" + attachment), png);
      await request(c, "GET", "/api/media/" + attachment, undefined, 403);
      assert.equal((await request(c, "GET", "/api/messages/" + alice)).messages.length, 0);
      assert.equal((await request(c, "GET", "/api/messages/" + bob)).messages.length, 0);
      assert.equal((await request(c, "GET", "/api/conversations")).length, 0);
      await request(b, "POST", "/api/messages", { to: alice, text: "Reponse" }, 201);
      const conversation = await request(a, "GET", "/api/messages/" + bob);
      assert.deepEqual(conversation.messages.map(m => m.fromMe), [true, false]);
      assert.equal(conversation.messages[1].text, "Reponse");
    });

    await check("MongoDB : index compose, unicite, TTL et schema", async () => {
      const indexes = await db.collection("posts").indexes();
      assert.deepEqual(indexes.find(i => i.name === "idx_posts_tags_date")?.key, { tags: 1, createdAt: -1, _id: -1 });
      assert.ok((await db.collection("likes").indexes()).some(i => i.unique && i.key.postId === 1 && i.key.userId === 1));
      assert.ok((await db.collection("sessions").indexes()).some(i => i.key.expiresAt === 1 && i.expireAfterSeconds === 0));
      await assert.rejects(db.collection("comments").insertOne({ text: "Invalide" }), e => e.code === 121);
    });
    console.log("\nRESULTAT : " + passed + "/10 groupes de tests reussis.");
  } finally {
    try {
      if (child) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await childDone;
      }
      if (ownedDb && /^minibook_test_[0-9a-f]{16}$/.test(dbName)) {
        await db.dropDatabase();
        console.log("Base de test supprimee : " + dbName);
      }
    } finally {
      await client.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  }
}

main().catch(err => {
  console.error("[ECHEC] " + err.message);
  process.exitCode = 1;
});
