// Tests d'intégration locaux : aucune donnée réelle, aucun accès à Atlas.
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { randomBytes, createHash } = require("node:crypto");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const net = require("node:net");
const vm = require("node:vm");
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
    await check("Interface : document HTML, ressources et syntaxe JavaScript", async () => {
      const response = await fetch(base + "/");
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") || "", /^text\/html/);
      const html = await response.text();
      assert.match(html, /<html lang="en">/);
      assert.match(html, /<meta name="viewport"/);
      assert.match(html, /<main id="main" tabindex="-1">/);
      assert.match(html, /id="skipMain"/);
      assert.match(html, /id="searchSubmit"/);
      assert.match(html, /id="boot"/);
      const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
      assert.ok(scripts.length > 0);
      for (const script of scripts) new vm.Script(script[1], { filename: "index.html" });
      const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]).filter(id => !id.includes(" "));
      assert.equal(new Set(ids).size, ids.length, "Identifiants HTML dupliques");
      assert.match(html, /aria-expanded/);
      assert.match(html, /aria-controls/);
    });

    await check("Authentification, comptes uniques et routes protegees", async () => {
      const icon = await fetch(base + "/favicon.svg");
      assert.equal(icon.status, 200);
      assert.match(icon.headers.get("content-type") || "", /^image\/svg\+xml/);
      assert.match(await icon.text(), /viewBox="0 0 64 64"/);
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

    await check("Relations : abonnes, abonnements, confidentialite et pagination", async () => {
      const connections = (session, id, kind, after = "") =>
        request(session, "GET", "/api/users/" + id + "/connections?kind=" + kind + after);
      await request({}, "GET", "/api/users/" + alice + "/connections?kind=followers", undefined, 401);
      await request(a, "GET", "/api/users/" + alice + "/connections?kind=invalid", undefined, 400);
      await request(a, "GET", "/api/users/" + alice + "/connections?kind=followers&after=invalid", undefined, 400);
      await request(a, "GET", "/api/users/" + new ObjectId() + "/connections?kind=followers", undefined, 404);
      assert.deepEqual((await connections(a, alice, "followers")).items, []);
      await request(b, "POST", "/api/users/" + alice + "/follow");
      await request(c, "POST", "/api/users/" + alice + "/follow");
      await request(a, "POST", "/api/users/" + bob + "/follow");
      const followers = (await connections(a, alice, "followers")).items;
      assert.equal(followers.length, 2);
      assert.ok(followers.some(u => u._id === bob && u.isFollowing));
      assert.ok(followers.every(u => !("email" in u) && !("passwordHash" in u) && !("credentialVersion" in u)));
      assert.equal((await connections(b, alice, "following")).items[0]._id, bob);
      assert.equal((await connections(b, bob, "following")).items[0]._id, alice);
      const users = db.collection("users");
      const seed = Array.from({ length: 22 }, (_, i) => ({
        _id: new ObjectId(), username: "list_test_" + i, email: "list" + i + "@example.invalid",
        createdAt: new Date(), following: [new ObjectId(alice)]
      }));
      try {
        await users.insertMany(seed);
        const p1 = await connections(a, alice, "followers");
        assert.equal(p1.items.length, 20);
        assert.ok(p1.nextCursor);
        const p2 = await connections(a, alice, "followers", "&after=" + p1.nextCursor);
        assert.equal(p2.items.length, 4);
        assert.equal(p2.nextCursor, null);
        assert.equal(new Set([...p1.items, ...p2.items].map(u => u._id)).size, 24);
      } finally { await users.deleteMany({ _id: { $in: seed.map(u => u._id) } }); }
      await request(b, "POST", "/api/users/" + alice + "/follow");
      await request(c, "POST", "/api/users/" + alice + "/follow");
      await request(a, "POST", "/api/users/" + bob + "/follow");
      assert.equal((await connections(a, alice, "followers")).items.length, 0);
      assert.equal((await connections(a, alice, "following")).items.length, 0);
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

    await check("Publications : edition, hashtags, media et autorisations", async () => {
      const id = (await request(a, "POST", "/api/posts", { content: "Avant", tags: "test" }, 201))._id;
      const route = "/api/posts/" + id;
      const old = await request(a, "GET", route);
      await request(b, "PATCH", route, { content: "Intrusion", tags: "x" }, 404);
      await request(a, "PATCH", route, { content: " ", tags: "" }, 400);
      await request(a, "PATCH", route, { content: "x".repeat(501), tags: "" }, 400);
      await request(a, "PATCH", route, { content: "Valide", tags: "a,b,c,d,e,f" }, 400);
      await request(a, "PATCH", route, { content: "Valide", tags: "a b" }, 400);
      const changed = await request(a, "PATCH", route, { content: "Apres", tags: "#Tech, tech, MongoDB", authorId: bob });
      assert.equal(changed.content, "Apres");
      assert.deepEqual(changed.tags, ["tech", "mongodb"]);
      assert.ok(changed.editedAt);
      const after = await request(b, "GET", route);
      assert.equal(after.author._id, alice);
      assert.equal(after.createdAt, old.createdAt);
      assert.equal(after.canDelete, false);
      assert.equal(after.content, "Apres");
      assert.ok(after.editedAt);
      assert.equal((await request(b, "GET", "/api/posts/search?tag=tech")).items[0]._id, id);
      assert.equal((await request(a, "GET", "/api/posts/search?tag=test")).items.length, 0);
      await request(a, "DELETE", route);
      await request(b, "GET", route, undefined, 404);
      // Une publication media-only peut rester sans texte et conserve son fichier.
      const mediaId = (await request(a, "POST", "/api/media?name=test.png", png, 201, true)).fileId;
      const mediaPost = (await request(a, "POST", "/api/posts", { content: "Legende", tags: "", mediaId }, 201))._id;
      await request(a, "PATCH", "/api/posts/" + mediaPost, { content: "", tags: "" });
      assert.equal((await request(b, "GET", "/api/posts/" + mediaPost)).media.fileId, mediaId);
      assert.deepEqual(await request(b, "GET", "/api/media/" + mediaId), png);
      await request(a, "DELETE", "/api/posts/" + mediaPost);
      await request(b, "GET", "/api/media/" + mediaId, undefined, 404);
    });

    await check("Notifications : destinataires, lectures, pagination et nettoyage", async () => {
      const count = async s => (await request(s, "GET", "/api/notifications/unread")).count;
      const notices = async s => (await request(s, "GET", "/api/notifications")).items;
      await request({}, "GET", "/api/notifications", undefined, 401);
      assert.equal(await count(a), 0); // La suppression du post précédent a nettoyé ses notifications.
      assert.equal(await count(b), 0);
      const id = (await request(a, "POST", "/api/posts", { content: "Notifications", tags: "" }, 201))._id;
      const route = "/api/posts/" + id;
      await request(a, "POST", route + "/like");
      await request(a, "POST", route + "/comments", { text: "Mon commentaire" }, 201);
      assert.equal(await count(a), 0, "Pas de notification a soi-meme");
      await request(b, "POST", "/api/users/" + alice + "/follow");
      await request(b, "POST", route + "/like");
      const commentId = (await request(b, "POST", route + "/comments", { text: "Bonjour" }, 201))._id;
      assert.equal(await count(a), 3);
      assert.equal(await count(b), 0);
      assert.equal(await count(c), 0);
      const list = await notices(a);
      assert.deepEqual(new Set(list.map(n => n.type)), new Set(["follow", "like", "comment"]));
      assert.ok(list.every(n => n.actor._id === bob && n.actor.avatarKey === "male" && !("gender" in n.actor)));
      const notification = list.find(n => n.type === "comment");
      assert.equal(notification.postId, id);
      await request(c, "PATCH", "/api/notifications/" + notification._id + "/read", undefined, 404);
      await request(c, "POST", "/api/notifications/read-all", {});
      assert.equal(await count(a), 3);
      await request(a, "PATCH", "/api/notifications/" + notification._id + "/read");
      await request(a, "PATCH", "/api/notifications/" + notification._id + "/read");
      assert.equal(await count(a), 2);
      assert.ok((await notices(a)).find(n => n._id === notification._id).readAt);
      await request(a, "POST", "/api/notifications/read-all", {});
      assert.equal(await count(a), 0);
      await request(b, "POST", route + "/like"); // unlike
      await request(b, "POST", "/api/users/" + alice + "/follow"); // unfollow
      await request(b, "DELETE", route + "/comments/" + commentId);
      assert.equal((await notices(a)).length, 0);
      // Plus de 20 événements : chaque page est stable, sans doublon.
      for (let i = 0; i < 22; i++) await request(b, "POST", route + "/comments", { text: "Message " + i }, 201);
      const page1 = await request(a, "GET", "/api/notifications");
      const page2 = await request(a, "GET", "/api/notifications?before=" + page1.next);
      assert.equal(page1.items.length, 20);
      assert.equal(page2.items.length, 2);
      assert.equal(page2.next, null);
      assert.equal(new Set([...page1.items, ...page2.items].map(n => n._id)).size, 22);
      assert.equal(await count(a), 22);
      await request(a, "DELETE", route);
      assert.equal(await count(a), 0);
      assert.equal((await notices(a)).length, 0);
    });

    await check("Recherche avancee : texte, filtres, decouverte et utilisateurs", async () => {
      const id = (await request(a, "POST", "/api/posts", { content: "Café Rabat MiniBook", tags: "voyage" }, 201))._id;
      const mediaId = (await request(a, "POST", "/api/media?name=cafe.png", png, 201, true)).fileId;
      const image = (await request(a, "POST", "/api/posts", { content: "Café Rabat", tags: "photo", mediaId }, 201))._id;
      const search = async query => (await request(b, "GET", "/api/posts/search?" + query)).items;
      assert.deepEqual(new Set((await search("q=CAFE")).map(p => p._id)), new Set([id, image]));
      assert.deepEqual((await search("q=cafe&media=image")).map(p => p._id), [image]);
      assert.deepEqual((await search("q=cafe&media=text")).map(p => p._id), [id]);
      assert.equal((await search("q=cafe&media=video")).length, 0);
      assert.deepEqual((await search("q=cafe&tag=%23voyage&sort=recent")).map(p => p._id), [id]);
      assert.deepEqual((await search("q=cafe&sort=recent")).map(p => p._id), [image, id]);
      assert.equal((await search("q=introuvablesansresultat")).length, 0);
      const one = await request(b, "GET", "/api/posts/search?q=publication&page=1&sort=recent");
      const two = await request(b, "GET", "/api/posts/search?q=publication&page=2&sort=recent");
      assert.equal(one.items.length, 10);
      assert.equal(two.items.length, 1);
      assert.equal(one.hasMore, true);
      assert.equal(two.hasMore, false);
      assert.equal(new Set([...one.items, ...two.items].map(p => p._id)).size, 11);
      assert.equal((await request(b, "GET", "/api/posts/discover")).items[0]._id, image);
      await request(b, "GET", "/api/posts/search?q=%20", undefined, 400);
      await request(b, "GET", "/api/posts/search?q=cafe&media=bad", undefined, 400);
      await request(b, "GET", "/api/posts/search?q=cafe&sort=bad", undefined, 400);
      const people = await request(b, "GET", "/api/users?q=SALE&page=1");
      assert.equal(people.items.length, 1);
      assert.equal(people.items[0]._id, alice);
      assert.equal(people.items[0].email, undefined);
      assert.equal(people.items[0].passwordHash, undefined);
      assert.equal(people.items[0].gender, undefined);
      assert.equal(people.hasMore, false);
      assert.equal((await request(b, "GET", "/api/users?q=alice")).length, 1);
      assert.equal((await request(b, "GET", "/api/users?q=%5B&page=1")).items.length, 0);
      await request(b, "GET", "/api/users?q=" + "x".repeat(51), undefined, 400);
      await request(a, "DELETE", "/api/posts/" + image);
      await request(a, "DELETE", "/api/posts/" + id);
    });

    await check("Favoris : confidentialite, idempotence, pagination et cascade", async () => {
      const ids = [];
      for (let i = 0; i < 12; i++)
        ids.push((await request(a, "POST", "/api/posts", { content: "Favori " + i, tags: "" }, 201))._id);
      const url = id => "/api/posts/" + id + "/saved";
      const saved = (s, page = 1) => request(s, "GET", "/api/saved?page=" + page);
      await request({}, "GET", "/api/saved", undefined, 401);
      await request({}, "PUT", url(ids[0]), undefined, 401);
      await request(b, "PUT", url(new ObjectId()), undefined, 404);
      await request(b, "PUT", url("bad"), undefined, 400);
      const before = (await request(a, "GET", "/api/notifications/unread")).count;
      for (const id of ids) assert.equal((await request(b, "PUT", url(id))).saved, true);
      // Reenregistrer n'ajoute pas une ligne et ne change pas l'ordre.
      await request(b, "PUT", url(ids[0]), { userId: alice });
      await request(c, "PUT", url(ids[0]));
      const bookmark = db.collection("bookmarks");
      assert.equal(await bookmark.countDocuments({ userId: new ObjectId(bob) }), 12);
      assert.equal((await saved(a)).items.length, 0);
      assert.equal((await saved(c)).items.length, 1);
      const first = await saved(b), second = await saved(b, 2);
      assert.equal(first.items.length, 10);
      assert.equal(second.items.length, 2);
      assert.equal(first.hasMore, true);
      assert.equal(second.hasMore, false);
      assert.deepEqual([...first.items, ...second.items].map(p => p._id), ids.slice().reverse());
      assert.ok([...first.items, ...second.items].every(p => p.saved && p.likesCount === 0));
      assert.equal((await request(b, "GET", "/api/posts/" + ids[0])).saved, true);
      assert.equal((await request(a, "GET", "/api/posts/" + ids[0])).saved, false);
      assert.equal((await request(a, "GET", "/api/notifications/unread")).count, before);
      await request(b, "DELETE", url(ids[0]));
      await request(b, "DELETE", url(ids[0]));
      assert.equal((await request(b, "GET", "/api/posts/" + ids[0])).saved, false);
      assert.equal((await request(c, "GET", "/api/posts/" + ids[0])).saved, true);
      await request(a, "DELETE", "/api/posts/" + ids[0]);
      assert.equal((await saved(c)).items.length, 0);
      assert.equal(await bookmark.countDocuments({ postId: new ObjectId(ids[0]) }), 0);
      for (const id of ids.slice(1)) await request(a, "DELETE", "/api/posts/" + id);
      assert.equal((await saved(b)).items.length, 0);
      assert.equal(await bookmark.countDocuments({}), 0);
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

    await check("Couverture GridFS : acces, validation, remplacement et nettoyage", async () => {
      const route = "/api/users/me/cover";
      await request({}, "PUT", route, png, 401, true);
      await request(a, "PUT", route, { invalid: true }, 415);
      await request(a, "PUT", route, Buffer.from("not an image"), 400, true);
      await request(a, "PUT", route, Buffer.alloc(5 * 1024 * 1024 + 1), 413, true);
      const first = (await request(a, "PUT", route, png, 200, true)).coverFileId;
      assert.ok(first);
      assert.equal((await request(b, "GET", "/api/users/" + alice)).coverFileId, first);
      assert.equal((await request(b, "GET", "/api/auth/me")).coverFileId, null);
      await request({}, "GET", "/api/media/" + first, undefined, 401);
      assert.deepEqual(await request(b, "GET", "/api/media/" + first), png);
      const personal = (await request(a, "PUT", "/api/users/me/avatar", png, 200, true)).avatarFileId;
      const second = (await request(a, "PUT", route, png, 200, true)).coverFileId;
      assert.notEqual(second, first);
      await request(b, "GET", "/api/media/" + first, undefined, 404);
      assert.deepEqual(await request(b, "GET", "/api/media/" + second), png);
      assert.equal((await request(b, "DELETE", route)).coverFileId, null);
      assert.equal((await request(b, "GET", "/api/users/" + alice)).coverFileId, second);
      assert.equal((await request(a, "DELETE", route)).coverFileId, null);
      assert.equal((await request(b, "GET", "/api/users/" + alice)).coverFileId, null);
      await request(b, "GET", "/api/media/" + second, undefined, 404);
      assert.deepEqual(await request(b, "GET", "/api/media/" + personal), png);
      await request(a, "DELETE", "/api/users/me/avatar");
      assert.equal(await db.collection("media.files").countDocuments(), 0);
      assert.equal(await db.collection("media.chunks").countDocuments(), 0);
      await assert.rejects(db.collection("users").updateOne({ _id: new ObjectId(alice) }, { $set: { coverFileId: "invalid" } }), e => e.code === 121);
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

    await check("Historique prive : pagination stable, curseur et lecture", async () => {
      const route = "/api/messages/" + alice;
      for (let i = 0; i < 51; i++) await request(a, "POST", "/api/messages", { to: bob, text: "History " + i }, 201);
      const first = await request(b, "GET", route);
      assert.equal(first.messages.length, 50);
      assert.equal(first.hasOlder, true);
      const older = await request(b, "GET", route + "?before=" + first.messages[0]._id);
      assert.equal(older.messages.length, 3);
      assert.equal(older.hasOlder, false);
      assert.equal(new Set([...older.messages, ...first.messages].map(m => m._id)).size, 53);
      await request(b, "GET", route + "?before=invalid", undefined, 400);
      await request(c, "GET", "/api/messages/" + alice + "?before=" + first.messages[0]._id, undefined, 400);
      assert.equal((await request(b, "GET", "/api/messages/unread")).count, 0);
      const recent = await request(a, "GET", "/api/messages/" + bob);
      assert.ok(recent.messages.filter(m => m.fromMe).every(m => m.readAt));
    });

    await check("SSE : notifications, messages, confidentialite et revocation", async () => {
      await request({}, "GET", "/api/events", undefined, 401);
      async function open(session) {
        const abort = new AbortController();
        let reader;
        try {
          const res = await fetch(base + "/api/events", { headers: { Cookie: session.cookie }, signal: abort.signal });
          assert.equal(res.status, 200);
          assert.match(res.headers.get("content-type"), /^text\/event-stream/);
          reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          async function next() {
            for (;;) {
              const end = buffer.indexOf("\n\n");
              if (end >= 0) {
                const frame = buffer.slice(0,end); buffer = buffer.slice(end+2);
                const event = /^event: (.+)$/m.exec(frame)?.[1];
                const data = /^data: (.+)$/m.exec(frame)?.[1];
                if (event) return { event, data: JSON.parse(data) };
                continue;
              }
              const chunk = await reader.read();
              assert.ok(!chunk.done, "Flux SSE ferme");
              buffer += decoder.decode(chunk.value, { stream: true });
            }
          }
          const read = async () => {
            let timeout;
            try { return await Promise.race([next(), new Promise((_, reject) => { timeout = setTimeout(() => { abort.abort(); reject(new Error("Evenement SSE absent")); }, 5000); })]); }
            finally { clearTimeout(timeout); }
          };
          return { read, close: () => { abort.abort(); reader.cancel().catch(() => {}); } };
        } catch (e) { abort.abort(); throw e; }
      }
      const streams = [];
      try {
        const sa = await open(a); streams.push(sa);
        const sb = await open(b); streams.push(sb);
        const sc = await open(c); streams.push(sc);
        for (const s of streams) assert.deepEqual(await s.read(), { event: "ready", data: {} });
        await request(b, "POST", "/api/users/" + alice + "/follow");
        assert.deepEqual(await sa.read(), { event: "update", data: { resource: "notifications" } });
        await request(a, "POST", "/api/messages", { to: bob, text: "Secret SSE test" }, 201);
        assert.deepEqual(await sb.read(), { event: "update", data: { resource: "messages" } });
        assert.deepEqual(await sa.read(), { event: "update", data: { resource: "messages" } });
        // Le premier évènement de Charlie doit provenir d'une action qui LE concerne,
        // et non du message privé ou du follow précédent.
        const charlie = (await request(c, "GET", "/api/auth/me"))._id;
        await request(a, "POST", "/api/users/" + charlie + "/follow");
        assert.deepEqual(await sc.read(), { event: "update", data: { resource: "notifications" } });
        await request(a, "POST", "/api/users/" + charlie + "/follow");
        await request(b, "POST", "/api/users/" + alice + "/follow");
        const other = {};
        await request(other, "POST", "/api/auth/login", { identifier: "alice_test", password });
        const revoked = await open(other); streams.push(revoked);
        assert.deepEqual(await revoked.read(), { event: "ready", data: {} });
        await request(a, "DELETE", "/api/account/sessions/others");
        assert.deepEqual(await revoked.read(), { event: "session-expired", data: {} });
        await request(other, "GET", "/api/auth/me", undefined, 401);
      } finally { for (const s of streams) s.close(); }
    });

    await check("Blocage : isolation mutuelle, messages, recherche, medias et deblocage", async () => {
      const route = "/api/users/" + bob + "/block";
      const mediaId = (await request(b, "POST", "/api/media?name=block.png", png, 201, true)).fileId;
      const id = (await request(b, "POST", "/api/posts", { content: "Test blocage", tags: "blocktest", mediaId }, 201))._id;
      await request(a, "PUT", "/api/posts/" + id + "/saved");
      const ensureFollow = async (session, other) => {
        if (!(await request(session, "GET", "/api/users/" + other)).isFollowing)
          await request(session, "POST", "/api/users/" + other + "/follow");
      };
      await ensureFollow(a, bob); await ensureFollow(b, alice);
      assert.deepEqual(await request(a, "GET", "/api/media/" + mediaId), png);
      await request({}, "PUT", route, undefined, 401);
      await request(a, "PUT", "/api/users/" + alice + "/block", undefined, 400);
      await request(a, "PUT", route); await request(a, "PUT", route);
      assert.equal(await db.collection("blocks").countDocuments(), 1);
      assert.equal((await request(a, "GET", "/api/account/blocks"))[0]._id, bob);
      assert.equal((await request(b, "GET", "/api/account/blocks")).length, 0);
      for (const [session, other] of [[a, bob], [b, alice]]) {
        await request(session, "GET", "/api/users/" + other, undefined, 404);
        await request(session, "GET", "/api/messages/" + other, undefined, 404);
        await request(session, "POST", "/api/messages", { to: other, text: "blocked" }, 404);
        await request(session, "POST", "/api/users/" + other + "/follow", undefined, 404);
        await request(session, "GET", "/api/users/" + other + "/connections?kind=followers", undefined, 404);
        assert.ok(!(await request(session, "GET", "/api/conversations")).some(x => x.other._id === other));
        const doc = await db.collection("users").findOne({ _id: new ObjectId(other) });
        assert.ok(!(doc.following || []).some(x => x.equals(session === a ? alice : bob)));
      }
      await request(a, "GET", "/api/posts/" + id, undefined, 404);
      await request(a, "POST", "/api/posts/" + id + "/like", undefined, 404);
      await request(a, "POST", "/api/posts/" + id + "/comments", { text: "blocked" }, 404);
      await request(a, "PUT", "/api/posts/" + id + "/saved", undefined, 404);
      assert.equal((await request(a, "GET", "/api/posts/search?tag=blocktest")).items.length, 0);
      assert.ok(!(await request(a, "GET", "/api/users?q=bob_test")).some(x => x._id === bob));
      assert.ok(!(await request(a, "GET", "/api/saved")).items.some(x => x._id === id));
      await request(a, "GET", "/api/media/" + mediaId, undefined, 403);
      assert.equal((await request(c, "GET", "/api/posts/" + id))._id, id);
      assert.deepEqual(await request(c, "GET", "/api/media/" + mediaId), png);
      await request(b, "DELETE", "/api/users/" + alice + "/block");
      await request(a, "GET", "/api/users/" + bob, undefined, 404);
      await request(a, "DELETE", route); await request(a, "DELETE", route);
      assert.equal(await db.collection("blocks").countDocuments(), 0);
      assert.equal((await request(a, "GET", "/api/users/" + bob)).isFollowing, false);
      assert.equal((await request(a, "GET", "/api/posts/" + id))._id, id);
      await request(a, "GET", "/api/messages/" + bob);
      await request(b, "DELETE", "/api/posts/" + id);
    });

    let moderatedPost, moderatedMedia;
    await check("Signalements : validation, unicite, confidentialite et roles", async () => {
      moderatedMedia = (await request(b, "POST", "/api/media?name=moderation.png", png, 201, true)).fileId;
      moderatedPost = (await request(b, "POST", "/api/posts", { content: "Moderation test", mediaId: moderatedMedia }, 201))._id;
      await request(a, "POST", "/api/posts/" + moderatedPost + "/like");
      await request(a, "POST", "/api/posts/" + moderatedPost + "/comments", { text: "Test" }, 201);
      await request(a, "PUT", "/api/posts/" + moderatedPost + "/saved");
      const payload = { targetType: "post", targetId: moderatedPost, reason: "spam", details: "Test" };
      await request({}, "POST", "/api/reports", payload, 401);
      await request(a, "POST", "/api/reports", { ...payload, reason: "invalid" }, 400);
      await request(b, "POST", "/api/reports", payload, 400);
      await request(a, "POST", "/api/reports", payload, 201);
      assert.equal((await request(a, "POST", "/api/reports", payload)).duplicate, true);
      await request(c, "POST", "/api/reports", payload, 201);
      await request(a, "POST", "/api/reports", { targetType: "user", targetId: bob, reason: "other" }, 201);
      assert.equal((await request(a, "GET", "/api/account/reports")).length, 2);
      assert.equal((await request(b, "GET", "/api/account/reports")).length, 0);
      assert.equal((await request(c, "GET", "/api/account/reports")).length, 1);
      await request(a, "PATCH", "/api/users/me/profile", { role: "admin", city: "Sale" });
      assert.equal((await request(a, "GET", "/api/auth/me")).role, "member");
      assert.equal((await request(b, "GET", "/api/users/" + alice)).role, undefined);
      await request(a, "GET", "/api/admin/reports", undefined, 403);
      const report = (await request(a, "GET", "/api/account/reports"))[0];
      assert.equal(report.reporterId, undefined);
      await request(a, "PATCH", "/api/admin/reports/" + report._id, { action: "remove" }, 403);
    });

    await check("Administration : traitement autorise, audit, cascade et revocation", async () => {
      const charlie = (await request(c, "GET", "/api/auth/me"))._id;
      await db.collection("users").updateOne({ _id: new ObjectId(charlie) }, { $set: { role: "admin" } });
      assert.equal((await request(c, "GET", "/api/auth/me")).role, "admin");
      assert.equal((await request(a, "GET", "/api/users/" + charlie)).role, undefined);
      const list = await request(c, "GET", "/api/admin/reports");
      assert.equal(list.pending, 3);
      const first = list.items.find(r => r.targetType === "post" && r.reporterId === alice);
      const second = list.items.find(r => r.targetType === "post" && r.reporterId === charlie);
      const user = list.items.find(r => r.targetType === "user");
      assert.ok(first && second && user);
      const decide = (r, action, status = 200) => request(c, "PATCH", "/api/admin/reports/" + r._id, { action }, status);
      await decide(user, "remove", 409);
      assert.equal((await decide(first, "remove")).status, "resolved");
      await decide(first, "remove", 409);
      await request(a, "GET", "/api/posts/" + moderatedPost, undefined, 404);
      await request(a, "GET", "/api/media/" + moderatedMedia, undefined, 404);
      for (const coll of ["likes", "comments", "bookmarks", "notifications"]) {
        assert.equal(await db.collection(coll).countDocuments({ postId: new ObjectId(moderatedPost) }), 0);
      }
      assert.equal((await decide(second, "dismiss")).status, "dismissed");
      assert.equal((await decide(user, "review")).status, "resolved");
      const after = await request(c, "GET", "/api/admin/reports?status=all");
      assert.equal(after.pending, 0); assert.equal(after.resolved, 2); assert.equal(after.dismissed, 1);
      assert.ok(after.items.every(r => r.reviewedBy === charlie && r.reviewedAt && !r.reviewToken));
      assert.ok((await request(a, "GET", "/api/account/reports")).every(r => r.status === "resolved" && !r.reviewedBy));
      await db.collection("users").updateOne({ _id: new ObjectId(charlie) }, { $set: { role: "member" } });
      await request(c, "GET", "/api/admin/reports", undefined, 403);
    });

    await check("Sessions du compte : confidentialite et deconnexion des autres sessions", async () => {
      const route = "/api/account/sessions";
      await request({}, "GET", route, undefined, 401);
      await request({}, "DELETE", route + "/others", undefined, 401);
      const other1 = {}, other2 = {};
      const loginAlice = session => request(session, "POST", "/api/auth/login", { identifier: "alice_test", password });
      await loginAlice(other1); await loginAlice(other2);
      const list = await request(a, "GET", route);
      assert.equal(list.count, 3);
      assert.equal(list.items.length, 3);
      assert.equal(list.items[0].current, true);
      assert.equal(list.items.filter(item => item.current).length, 1);
      assert.ok(list.items.every(item => item.createdAt && item.expiresAt &&
        Object.keys(item).sort().join(",") === "createdAt,current,expiresAt"));
      assert.equal((await request(b, "GET", route)).count, 1);
      assert.equal((await request(a, "DELETE", route + "/others")).revoked, 2);
      assert.equal((await request(a, "GET", route)).count, 1);
      assert.equal((await request(a, "DELETE", route + "/others")).revoked, 0);
      await request(other1, "GET", "/api/auth/me", undefined, 401);
      await request(other2, "GET", "/api/auth/me", undefined, 401);
      assert.equal((await request(a, "GET", "/api/auth/me"))._id, alice);
      assert.equal((await request(b, "GET", "/api/auth/me"))._id, bob);
    });

    await check("Mot de passe : verification, limitation, rotation et invalidation des sessions", async () => {
      const route = "/api/account/password";
      const newPassword = "Next-" + randomBytes(12).toString("hex");
      const change = (s, body, expected = 200) => request(s, "PATCH", route, body, expected);
      await change({}, { currentPassword: password, newPassword }, 401);
      await change(a, { currentPassword: password, newPassword: "short" }, 400);
      await change(a, { currentPassword: password, newPassword: password }, 400);
      await change(a, { currentPassword: { $ne: "" }, newPassword }, 400);
      await change(a, { currentPassword: "wrong-password", newPassword }, 403);
      assert.equal((await request(a, "GET", "/api/auth/me"))._id, alice);

      const others = {};
      await request(others, "POST", "/api/auth/login", { identifier: "alice_test", password });
      const oldCookie = { cookie: a.cookie };
      const tokenHash = createHash("sha256").update(others.cookie.split("=")[1]).digest("hex");
      const oldDoc = await db.collection("sessions").findOne({ tokenHash });
      assert.ok(oldDoc);
      const before = await db.collection("users").findOne({ _id: new ObjectId(alice) });
      const response = await change(a, { currentPassword: password, newPassword, userId: bob });
      assert.deepEqual(response, { ok: true });
      assert.equal(a.cookie, "sid=");
      const after = await db.collection("users").findOne({ _id: new ObjectId(alice) });
      assert.notEqual(after.passwordHash, before.passwordHash);
      assert.notEqual(after.passwordHash, newPassword);
      assert.match(after.passwordHash, /^scrypt\$/);
      assert.match(after.credentialVersion, /^[0-9a-f]{32}$/);
      assert.ok(after.passwordChangedAt instanceof Date);
      await request(oldCookie, "GET", "/api/auth/me", undefined, 401);
      await request(others, "GET", "/api/auth/me", undefined, 401);
      // Simuler une connexion tardive emise sur l'ancienne version : meme si le
      // document reapparait apres le nettoyage, le jeton n'est plus autorise.
      const late = { ...oldDoc }; delete late._id;
      const inserted = await db.collection("sessions").insertOne(late);
      await request(others, "GET", "/api/auth/me", undefined, 401);
      await db.collection("sessions").deleteOne({ _id: inserted.insertedId });
      await request({}, "POST", "/api/auth/login", { identifier: "alice_test", password }, 401);
      const logged = await request(a, "POST", "/api/auth/login", { identifier: "alice_test", password: newPassword });
      assert.equal(logged._id, alice);
      assert.equal(logged.passwordHash, undefined);
      assert.equal(logged.credentialVersion, undefined);
      assert.equal((await request(a, "GET", "/api/account/sessions")).count, 1);
      assert.equal((await request(b, "GET", "/api/auth/me"))._id, bob);
      assert.equal((await request(b, "GET", "/api/users/" + alice)).credentialVersion, undefined);
      // Un utilisateur ne peut pas modifier le mot de passe d'un autre et
      // les cinq essais invalides verrouillent temporairement la route.
      for (let i = 0; i < 5; i++) await change(b, { currentPassword: "wrong-password", newPassword }, 403);
      await change(b, { currentPassword: password, newPassword }, 429);
      assert.equal((await request(b, "GET", "/api/auth/me"))._id, bob);
    });

    await check("MongoDB : index compose, unicite, TTL et schema", async () => {
      const indexes = await db.collection("posts").indexes();
      assert.deepEqual((await db.collection("messages").indexes()).find(i => i.name === "idx_messages_history")?.key, { conversationKey: 1, createdAt: -1, _id: -1 });
      assert.deepEqual((await db.collection("users").indexes()).find(i => i.name === "idx_users_followers_cursor")?.key, { following: 1, _id: 1 });
      assert.deepEqual(indexes.find(i => i.name === "idx_posts_tags_date")?.key, { tags: 1, createdAt: -1, _id: -1 });
      assert.ok((await db.collection("likes").indexes()).some(i => i.unique && i.key.postId === 1 && i.key.userId === 1));
      const sessionIndexes = await db.collection("sessions").indexes();
      assert.ok(sessionIndexes.some(i => i.key.expiresAt === 1 && i.expireAfterSeconds === 0));
      assert.deepEqual(sessionIndexes.find(i => i.name === "idx_sessions_owner_version_date")?.key, { userId: 1, credentialVersion: 1, createdAt: -1 });
      await assert.rejects(db.collection("sessions").insertOne({ tokenHash: "invalid" }), e => e.code === 121);
      await assert.rejects(db.collection("comments").insertOne({ text: "Invalide" }), e => e.code === 121);
      assert.equal(indexes.find(i => i.name === "idx_posts_content_text")?.weights?.content, 1);
      const savedIndexes = await db.collection("bookmarks").indexes();
      assert.ok(savedIndexes.some(i => i.unique && i.key.userId === 1 && i.key.postId === 1));
      assert.ok(savedIndexes.some(i => i.key.userId === 1 && i.key.savedAt === -1 && i.key._id === -1));
      assert.ok(savedIndexes.some(i => i.key.postId === 1 && !i.key.userId));
      await assert.rejects(db.collection("bookmarks").insertOne({ postId: new ObjectId() }), e => e.code === 121);
      assert.ok((await db.collection("blocks").indexes()).some(i => i.unique && i.key.blockerId === 1 && i.key.blockedId === 1));
      assert.ok((await db.collection("reports").indexes()).some(i => i.unique && i.key.reporterId === 1 && i.key.targetType === 1 && i.key.targetId === 1));
      await assert.rejects(db.collection("blocks").insertOne({ blockerId: new ObjectId() }), e => e.code === 121);
      await assert.rejects(db.collection("reports").insertOne({ status: "invalid" }), e => e.code === 121);
      await assert.rejects(db.collection("users").updateOne({ _id: new ObjectId(alice) }, { $set: { role: "owner" } }), e => e.code === 121);
      const noticeIndexes = await db.collection("notifications").indexes();
      assert.ok(noticeIndexes.some(i => i.unique && i.key.eventKey === 1));
      assert.ok(noticeIndexes.some(i => i.key.recipientId === 1 && i.key._id === -1));
      assert.ok(noticeIndexes.some(i => i.key.recipientId === 1 && i.key.readAt === 1));
      await assert.rejects(db.collection("notifications").insertOne({ type: "invalid" }), e => e.code === 121);
    });
    console.log("\nRESULTAT : " + passed + "/24 groupes de tests reussis.");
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
