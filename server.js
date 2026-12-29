const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { MongoClient, ObjectId, GridFSBucket } = require("mongodb");

const { URI, DB_NAME, PORT, COOKIE_SECURE } = require("./config");
const PAGE_SIZE = 10;
const GENDERS = new Set(["male", "female", "unspecified"]);
const DEMO_AVATAR = /^portrait-(0[1-9]|1[0-2])$/;
const genderOf = (value) => GENDERS.has(value) ? value : "unspecified";
const validGender = (value) => typeof value === "string" && GENDERS.has(value);
const avatarKey = (u) => {
  if (typeof u?.demoAvatar === "string" && DEMO_AVATAR.test(u.demoAvatar)) return u.demoAvatar;
  const gender = genderOf(u?.gender);
  return gender === "unspecified" ? "neutral" : gender;
};
// Les projections de jointure lisent le genre uniquement pour calculer l'avatar.
// Seul le propriétaire reçoit la valeur du champ gender (pour le formulaire).
function publicAvatar(row) {
  const { gender, demoAvatar, ...view } = row;
  return { ...view, avatarKey: avatarKey(row) };
}
const SESSION_MS = 7 * 24 * 60 * 60 * 1000; // une session dure 7 jours

const app = express();
app.use(express.json({ limit: "20kb" }));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  next();
});

// Seul le dossier d'avatars statiques est public, jamais le répertoire du projet.
app.use("/avatars", express.static(path.join(__dirname, "assets", "avatars"), { index: false, maxAge: "7d" }));

const client = new MongoClient(URI);
let users, posts, sessions, messages, mediaFiles, bucket, likes, comments, notifications, bookmarks, blocks, reports;
// SSE : un flux par onglet, évènements sans contenu privé (simple invalidation).
const liveClients = new Map();
const LIVE_PER_USER = 8;
const LIVE_TOTAL = 500;
let liveTotal = 0;
function liveWrite(client, event, data) {
  if (client.res.destroyed || client.res.writableEnded) return client.close();
  try {
    // Un onglet trop lent ne doit pas accumuler une file sans limite.
    if (!client.res.write("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n")) client.close();
  } catch (_) { client.close(); }
}
function publishLive(userId, resource) {
  for (const c of [...(liveClients.get(String(userId)) || [])]) {
    if (c.expiresAt <= Date.now()) c.expire();
    else liveWrite(c, "update", { resource });
  }
}
function closeLiveSessions(userId, predicate) {
  for (const c of [...(liveClients.get(String(userId)) || [])]) if (predicate(c)) c.expire();
}
let DUMMY_HASH; // sert à garder le même temps de réponse quand l'utilisateur n'existe pas

// =====================================================================
// 1. Outils
// =====================================================================
const oid = (v) => {
  try {
    return new ObjectId(String(v));
  } catch {
    return null;
  }
};

const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => {
    console.error(e);
    res.status(500).json({ error: "Server error" });
  });

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pageNumber = (q) => Math.min(10000, Math.max(1, parseInt(q, 10) || 1));
const hiddenIds = u => u.hiddenIds || [];
const isHidden = (u, id) => !!id && hiddenIds(u).some(v => v.equals(id));
const visiblePost = (u, filter = {}) => ({ ...filter, $and: [{ authorId: { $nin: hiddenIds(u) } }] });
const REPORT_REASONS = new Set(["spam", "harassment", "inappropriate", "other"]);
async function blockIds(userId) {
  const rows = await blocks.find({ $or: [{ blockerId: userId }, { blockedId: userId }] },
    { projection: { blockerId: 1, blockedId: 1 } }).toArray();
  return [...new Map(rows.map(b => {
    const id = b.blockerId.equals(userId) ? b.blockedId : b.blockerId;
    return [String(id), id];
  })).values()];
}
function requireAdmin(req, res, next) {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Administrator access required." });
  next();
}

// Ce que le navigateur a le droit de savoir sur un utilisateur (jamais le hash du mot de passe)
const userView = (u, me) => ({
  _id: u._id,
  username: u.username,
  city: u.city,
  bio: u.bio,
  avatarFileId: u.avatarFileId || null,
  coverFileId: u.coverFileId || null,
  avatarKey: avatarKey(u),
  ...(me && me._id.equals(u._id) ? { gender: genderOf(u.gender), role: u.role === "admin" ? "admin" : "member" } : {}),
  createdAt: u.createdAt,
  followersCount: u.followersCount || 0,
  followingCount: (u.following || []).length,
  isFollowing: !!me && (me.following || []).some((f) => f.equals(u._id)),
  isMe: !!me && me._id.equals(u._id),
});

// Les commentaires ne stockent que userId : on ajoute le nom pour l'affichage
async function addUsernames(comments) {
  const ids = [...new Set(comments.map((c) => String(c.userId)))].map(
    (id) => new ObjectId(id)
  );
  if (!ids.length) return comments;
  const found = await users
    .find({ _id: { $in: ids } }, { projection: { username: 1, avatarFileId: 1, gender: 1, demoAvatar: 1 } })
    .toArray();
  const authors = Object.fromEntries(found.map((u) => [String(u._id), u]));
  comments.forEach((c) => {
    const author = authors[String(c.userId)];
    c.username = author?.username || "unknown";
    c.avatarFileId = author?.avatarFileId || null;
    c.avatarKey = avatarKey(author);
  });
  return comments;
}

// Normalisation commune à la création et à la modification.
function normalizeTags(value) {
  if (typeof value !== "string" || value.length > 1000) return null;
  const tags = [...new Set(value.split(",").map(t => t.trim().toLowerCase().replace(/^#+/, "")).filter(Boolean))];
  if (tags.length > 5 || tags.some(t => t.length > 100 || /[\s#]/u.test(t))) return null;
  return tags;
}

// Notifications dérivées des actions réellement enregistrées. Une panne du service
// de notifications ne doit pas transformer un like déjà enregistré en échec HTTP.
async function notify(type, recipientId, actorId, eventKey, postId) {
  if (recipientId.equals(actorId)) return;
  try {
    const doc = { type, recipientId, actorId, eventKey, createdAt: new Date(), readAt: null };
    if (postId) doc.postId = postId;
    const result = await notifications.updateOne({ eventKey }, { $setOnInsert: doc }, { upsert: true });
    if (result.upsertedCount) publishLive(recipientId, "notifications");
  } catch (e) {
    if (e.code !== 11000) console.error("Notification write:", e.message);
  }
}
async function clearNotifications(filter) {
  try {
    let recipients = [];
    if (liveTotal) {
      try { recipients = await notifications.distinct("recipientId", filter); }
      catch (e) { console.error("Notification event lookup:", e.message); }
    }
    const deleted = await notifications.deleteMany(filter);
    if (deleted.deletedCount) for (const id of recipients) publishLive(id, "notifications");
  }
  catch (e) { console.error("Notification cleanup:", e.message); }
}

// Utilisé par le fil d'actualité et par le mur d'un profil
// Les likes et les commentaires sont dans leurs propres collections ("likes" et "comments") :
// le post ne garde que les compteurs (likesCount, commentsCount).
async function getPosts(match, me, page, options = {}) {
  const pagination = [{ $skip: (page - 1) * PAGE_SIZE }, { $limit: PAGE_SIZE + 1 }];
  const prefix = options.saved ? [
    { $match: { userId: me._id } },
    { $sort: { savedAt: -1, _id: -1 } },
    { $lookup: { from: "posts", localField: "postId", foreignField: "_id", as: "post" } },
    { $unwind: "$post" },
    { $match: { "post.authorId": { $nin: hiddenIds(me) } } },
    ...pagination,
    { $replaceRoot: { newRoot: "$post" } },
  ] : [
    { $match: visiblePost(me, match) },
    ...(options.relevance ? [
      { $addFields: { searchScore: { $meta: "textScore" } } },
      { $sort: { searchScore: -1, createdAt: -1, _id: -1 } },
    ] : [{ $sort: { createdAt: -1, _id: -1 } }]),
    ...pagination,
  ];
  const rows = await (options.saved ? bookmarks : posts)
    .aggregate([
      ...prefix,
      {
        $lookup: {
          from: "users",
          localField: "authorId",
          foreignField: "_id",
          as: "author",
        },
      },
      { $unwind: "$author" },
      {
        $project: {
          content: 1,
          tags: 1,
          createdAt: 1,
          editedAt: 1,
          media: 1,
          likesCount: { $ifNull: ["$likesCount", 0] },
          commentsCount: { $ifNull: ["$commentsCount", 0] },
          canDelete: { $eq: ["$authorId", me._id] },
          "author._id": 1,
          "author.username": 1,
          "author.avatarFileId": 1,
          "author.gender": 1,
          "author.demoAvatar": 1,
        },
      },
    ])
    .toArray();

  const hasMore = rows.length > PAGE_SIZE;
  const items = rows.slice(0, PAGE_SIZE);
  const ids = items.map((p) => p._id);

  // Quels posts ai-je aimés ? Une seule requête sur la collection likes (index postId + userId)
  const mine = await likes.find({ userId: me._id, postId: { $in: ids } }, { projection: { postId: 1 } }).toArray();
  const likedSet = new Set(mine.map((l) => String(l.postId)));
  const saved = await bookmarks.find({ userId: me._id, postId: { $in: ids } }, { projection: { postId: 1 } }).toArray();
  const savedSet = new Set(saved.map(b => String(b.postId)));

  // Les 3 derniers commentaires de chaque post (collection comments, index postId + createdAt)
  const lastComments = await Promise.all(
    ids.map((id) => comments.find({ postId: id, userId: { $nin: hiddenIds(me) } }).sort({ createdAt: -1 }).limit(3).toArray())
  );
  items.forEach((p, i) => {
    p.author = publicAvatar(p.author);
    p.liked = likedSet.has(String(p._id));
    p.saved = savedSet.has(String(p._id));
    p.comments = lastComments[i].reverse();
  });
  await addUsernames(items.flatMap((p) => p.comments));
  return { items, hasMore };
}

// =====================================================================
// 2. Mots de passe : on ne stocke JAMAIS le mot de passe, seulement son hash
//    scrypt = fonction de hachage lente, faite pour les mots de passe.
//    Le "sel" (salt) aléatoire rend deux hash différents pour le même mot de passe.
// =====================================================================
const scrypt = (password, salt) =>
  new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key)))
  );

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt);
  return "scrypt$" + salt.toString("hex") + "$" + key.toString("hex");
}

async function verifyPassword(password, stored) {
  const [alg, saltHex, keyHex] = String(stored || "").split("$");
  if (alg !== "scrypt" || !saltHex || !keyHex) return false;
  const expected = Buffer.from(keyHex, "hex");
  const key = await scrypt(password, Buffer.from(saltHex, "hex"));
  // timingSafeEqual : comparaison en temps constant (évite de deviner le hash par le temps de réponse)
  return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

// =====================================================================
// 3. Sessions : après la connexion, le navigateur reçoit un jeton aléatoire
//    dans un cookie. MongoDB garde le HASH du jeton (comme pour un mot de passe).
//    Un index TTL supprime automatiquement les sessions expirées.
// =====================================================================
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

function parseCookies(header) {
  const out = {};
  String(header || "")
    .split(";")
    .forEach((part) => {
      const i = part.indexOf("=");
      if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    });
  return out;
}

// HttpOnly : le JavaScript de la page ne peut pas lire le cookie (protège contre le vol par XSS)
// SameSite=Lax : le cookie n'est pas envoyé par les requêtes POST venant d'un autre site (protège contre le CSRF)
// En production avec HTTPS, il faudrait ajouter "; Secure"
const cookieFlags = "; HttpOnly; SameSite=Lax; Path=/" + (COOKIE_SECURE ? "; Secure" : "");

// Une version opaque lie la session aux identifiants valables lors de la connexion.
// Les comptes/sessions historiques sans version restent compatibles (null).
const credentialVersion = u => u.credentialVersion || null;

async function startSession(res, userId, version) {
  const token = crypto.randomBytes(32).toString("hex");
  await sessions.insertOne({
    tokenHash: sha256(token),
    userId,
    credentialVersion: version || null,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + SESSION_MS),
  });
  res.setHeader(
    "Set-Cookie",
    "sid=" + token + cookieFlags + "; Max-Age=" + Math.floor(SESSION_MS / 1000)
  );
}

function clearSessionCookie(res) {
  res.setHeader("Set-Cookie", "sid=" + cookieFlags + "; Max-Age=0");
}

async function endSession(req, res) {
  const token = parseCookies(req.headers.cookie).sid;
  if (token) {
    const ended = await sessions.findOneAndDelete({ tokenHash: sha256(token) });
    if (ended) closeLiveSessions(ended.userId, c => c.id === String(ended._id));
  }
  clearSessionCookie(res);
}

// Middleware : retrouve l'utilisateur à partir du cookie. Le serveur ne fait JAMAIS
// confiance à un userId envoyé par le navigateur.
const requireAuth = async (req, res, next) => {
  try {
    const token = parseCookies(req.headers.cookie).sid;
    if (!token) return res.status(401).json({ error: "Not logged in" });
    const s = await sessions.findOne({
      tokenHash: sha256(token),
      expiresAt: { $gt: new Date() },
    });
    if (!s) return res.status(401).json({ error: "Not logged in" });
    const u = await users.findOne({ _id: s.userId });
    if (!u || credentialVersion(u) !== credentialVersion(s))
      return res.status(401).json({ error: "Not logged in" });
    req.user = u;
    req.session = s;
    next();
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Server error" });
  }
};

// Limite les essais de connexion : 5 échecs maximum par 15 minutes (par IP et identifiant)
const attempts = new Map();
const MAX_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60 * 1000;
function isLimited(key) {
  const a = attempts.get(key);
  if (!a) return false;
  if (a.resetAt < Date.now()) {
    attempts.delete(key);
    return false;
  }
  return a.count >= MAX_ATTEMPTS;
}
function recordFailure(key) {
  const a = attempts.get(key);
  if (!a || a.resetAt < Date.now()) attempts.set(key, { count: 1, resetAt: Date.now() + WINDOW_MS });
  else a.count += 1;
}

// =====================================================================
// 4. Routes d'authentification (publiques)
// =====================================================================
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
// Favicon public : un seul fichier expose, jamais le dossier du projet.
app.get("/favicon.svg", (req, res) => res.sendFile(path.join(__dirname, "assets", "favicon.svg")));

app.post(
  "/api/auth/register",
  wrap(async (req, res) => {
    const username = String(req.body.username || "").trim().toLowerCase();
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const city = String(req.body.city || "").trim().slice(0, 50);
    const bio = String(req.body.bio || "").trim().slice(0, 200);
    const gender = req.body.gender === undefined ? "unspecified" : req.body.gender;
    if (!validGender(gender)) return res.status(400).json({ error: "Choose a valid gender option." });

    // Toujours valider côté serveur : la validation du navigateur peut être contournée
    if (!/^[a-z0-9_]{3,30}$/.test(username))
      return res.status(400).json({ error: "Username: 3 to 30 characters (letters, digits, _)" });
    if (email.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      return res.status(400).json({ error: "Invalid email address" });
    if (password.length < 8 || password.length > 128)
      return res.status(400).json({ error: "Password must have 8 to 128 characters" });

    const doc = {
      username,
      email,
      passwordHash: await hashPassword(password),
      bio,
      city,
      gender,
      role: "member", // Aucune valeur de rôle provenant du navigateur.
      createdAt: new Date(),
      following: [],
      followersCount: 0,
    };
    try {
      const r = await users.insertOne(doc);
      doc._id = r.insertedId;
    } catch (e) {
      // 11000 = violation d'un index unique (username ou email déjà pris)
      if (e.code === 11000) {
        const field = e.keyPattern && e.keyPattern.email ? "email" : "username";
        return res.status(409).json({ error: "This " + field + " is already taken" });
      }
      throw e;
    }
    await startSession(res, doc._id, credentialVersion(doc)); // on connecte directement le nouveau compte
    res.status(201).json({ ...userView(doc, doc), email: doc.email });
  })
);

app.post(
  "/api/auth/login",
  wrap(async (req, res) => {
    const identifier = String(req.body.identifier || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    if (!identifier || !password || password.length > 128)
      return res.status(400).json({ error: "Username/email and password are required" });

    const key = req.ip + "|" + identifier;
    if (isLimited(key))
      return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });

    const u = await users.findOne({ $or: [{ username: identifier }, { email: identifier }] });
    // On calcule toujours un hash, même si l'utilisateur n'existe pas : même temps de réponse
    const ok = await verifyPassword(password, u ? u.passwordHash : DUMMY_HASH);
    if (!u || !ok) {
      recordFailure(key);
      // Même message dans les deux cas : on ne révèle pas si le compte existe
      return res.status(401).json({ error: "Wrong username/email or password" });
    }
    attempts.delete(key);
    await startSession(res, u._id, credentialVersion(u));
    res.json({ ...userView(u, u), email: u.email });
  })
);

app.post(
  "/api/auth/logout",
  wrap(async (req, res) => {
    await endSession(req, res);
    res.json({ ok: true });
  })
);

app.get("/api/auth/me", requireAuth, (req, res) =>
  res.json({ ...userView(req.user, req.user), email: req.user.email })
);

// =====================================================================
// 5. Toutes les routes ci-dessous exigent d'être connecté (req.user)
// =====================================================================
app.use("/api", requireAuth);
app.use("/api", (req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
app.use("/api", async (req, res, next) => {
  try { req.user.hiddenIds = await blockIds(req.user._id); next(); }
  catch (e) { console.error(e); res.status(500).json({ error: "Server error" }); }
});

// Blocages : la relation est privée, mais rend les interactions indisponibles dans les deux sens.
app.get("/api/account/blocks", wrap(async (req, res) => {
  const rows = await blocks.aggregate([
    { $match: { blockerId: req.user._id } },
    { $sort: { _id: -1 } },
    { $lookup: { from: "users", localField: "blockedId", foreignField: "_id", as: "target" } },
    { $unwind: { path: "$target", preserveNullAndEmptyArrays: true } },
    { $project: { blockedId: 1, createdAt: 1, "target.username": 1, "target.avatarFileId": 1,
      "target.gender": 1, "target.demoAvatar": 1 } }
  ]).toArray();
  res.json(rows.map(row => ({ _id: row.blockedId, createdAt: row.createdAt,
    ...publicAvatar(row.target || { username: "Unavailable account" }) })));
}));
async function removeFollow(from, to) {
  const result = await users.updateOne({ _id: from, following: to }, { $pull: { following: to } });
  if (result.modifiedCount) await users.updateOne({ _id: to, followersCount: { $gt: 0 } }, { $inc: { followersCount: -1 } });
}
function blockRefresh(a, b) {
  for (const id of [a,b]) {
    publishLive(id, "messages"); publishLive(id, "notifications");
  }
}
app.put("/api/users/:id/block", wrap(async (req, res) => {
  const id = oid(req.params.id), me = req.user._id;
  if (!id || id.equals(me)) return res.status(400).json({ error: "Invalid account" });
  if (!await users.findOne({ _id: id }, { projection: { _id: 1 } })) return res.status(404).json({ error: "User not found" });
  const filter = { blockerId: me, blockedId: id };
  try {
    await blocks.updateOne(filter, { $setOnInsert: { ...filter, createdAt: new Date() } }, { upsert: true });
  } catch (e) { if (e.code !== 11000) throw e; }
  await removeFollow(me, id); await removeFollow(id, me);
  await clearNotifications({ $or: [{ recipientId: me, actorId: id }, { recipientId: id, actorId: me }] });
  blockRefresh(me, id);
  res.json({ blocked: true });
}));
app.delete("/api/users/:id/block", wrap(async (req, res) => {
  const id = oid(req.params.id);
  if (!id || id.equals(req.user._id)) return res.status(400).json({ error: "Invalid account" });
  await blocks.deleteOne({ blockerId: req.user._id, blockedId: id });
  blockRefresh(req.user._id, id);
  res.json({ blocked: false });
}));

// Signalements de publications et profils publics uniquement (jamais de messages privés).
app.post("/api/reports", wrap(async (req, res) => {
  const { targetType, targetId, reason, details = "" } = req.body || {};
  const id = oid(targetId);
  if (!id || !["post", "user"].includes(targetType) || !REPORT_REASONS.has(reason) ||
      typeof details !== "string" || details.trim().length > 500)
    return res.status(400).json({ error: "Choose a valid reason and enter at most 500 characters." });
  const post = targetType === "post" ? await posts.findOne(visiblePost(req.user, { _id: id })) : null;
  const ownerId = targetType === "post" ? post?.authorId : id;
  if (!ownerId || isHidden(req.user, ownerId)) return res.status(404).json({ error: "Content not available" });
  if (ownerId.equals(req.user._id)) return res.status(400).json({ error: "You cannot report your own content." });
  const target = await users.findOne({ _id: ownerId }, { projection: { username: 1, bio: 1 } });
  if (!target) return res.status(404).json({ error: "Content not available" });
  const filter = { reporterId: req.user._id, targetType, targetId: id };
  try {
    const saved = await reports.updateOne(filter, { $setOnInsert: {
      ...filter, ownerId, targetName: target.username,
      excerpt: String(targetType === "post" ? post.content || (post.media ? "[Media publication]" : "") : target.bio || "").slice(0, 500),
      reason, details: details.trim(), status: "pending", createdAt: new Date()
    } }, { upsert: true });
    res.status(saved.upsertedCount ? 201 : 200).json({ reported: true, duplicate: !saved.upsertedCount });
  } catch (e) {
    if (e.code === 11000) return res.json({ reported: true, duplicate: true });
    throw e;
  }
}));
app.get("/api/account/reports", wrap(async (req, res) => {
  const items = await reports.find({ reporterId: req.user._id }, { projection: {
    targetName: 1, targetType: 1, reason: 1, status: 1, createdAt: 1, reviewedAt: 1
  } }).sort({ _id: -1 }).limit(50).toArray();
  res.json(items);
}));

app.get("/api/admin/reports", requireAdmin, wrap(async (req, res) => {
  const status = req.query.status || "pending";
  const before = req.query.before === undefined ? null : oid(req.query.before);
  if (!["pending", "resolved", "dismissed", "all"].includes(status) || (req.query.before !== undefined && !before))
    return res.status(400).json({ error: "Invalid report filter" });
  const filter = status === "all" ? {} : status === "pending" ? { status: { $in: ["pending", "processing"] } } : { status };
  if (before) filter._id = { $lt: before };
  const [items, pending, resolved, dismissed] = await Promise.all([
    reports.find(filter, { projection: { reviewToken: 0 } }).sort({ _id: -1 }).limit(21).toArray(),
    reports.countDocuments({ status: { $in: ["pending", "processing"] } }),
    reports.countDocuments({ status: "resolved" }), reports.countDocuments({ status: "dismissed" })
  ]);
  res.setHeader("Cache-Control", "no-store");
  res.json({ pending, resolved, dismissed, items: items.slice(0,20).map(x => ({ ...x,
    canReview: x.status === "pending" || (x.status === "processing" && x.reviewUntil <= new Date())
  })), next: items.length > 20 ? items[19]._id : null });
}));
app.patch("/api/admin/reports/:id", requireAdmin, wrap(async (req, res) => {
  const id = oid(req.params.id), action = req.body?.action;
  if (!id || !["dismiss", "review", "remove"].includes(action)) return res.status(400).json({ error: "Invalid moderation action" });
  const filter = { _id: id, $or: [{ status: "pending" }, { status: "processing", reviewUntil: { $lte: new Date() } }] };
  if (action === "remove") filter.targetType = "post";
  const token = crypto.randomBytes(16).toString("hex");
  const report = await reports.findOneAndUpdate(filter,
    { $set: { status: "processing", reviewToken: token, reviewUntil: new Date(Date.now() + 5*60*1000) } },
    { returnDocument: "after" });
  if (!report) return res.status(409).json({ error: "Report already reviewed, busy or incompatible action." });
  try {
    if (action === "remove") {
      const removed = await posts.findOneAndDelete({ _id: report.targetId, authorId: report.ownerId });
      // Idempotent : même si la publication a déjà été retirée, nettoyer les relations.
      await cleanupPost(report.targetId);
      if (removed?.media?.fileId && await mediaFiles.findOne({ _id: removed.media.fileId })) await bucket.delete(removed.media.fileId).catch(e => console.error("GridFS delete:", e.message));
    }
    const status = action === "dismiss" ? "dismissed" : "resolved";
    const result = await reports.updateOne({ _id: id, reviewToken: token },
      { $set: { status, decision: action, reviewedAt: new Date(), reviewedBy: req.user._id },
        $unset: { reviewToken: "", reviewUntil: "" } });
    if (!result.matchedCount) return res.status(409).json({ error: "Review lease expired." });
    res.json({ status, decision: action });
  } catch (e) {
    await reports.updateOne({ _id: id, reviewToken: token },
      { $set: { status: "pending" }, $unset: { reviewToken: "", reviewUntil: "" } }).catch(() => {});
    throw e;
  }
}));


// Flux authentifié par le même cookie HttpOnly que les requêtes HTTP.
app.get("/api/events", (req, res) => {
  const key = String(req.user._id);
  const group = liveClients.get(key) || new Set();
  if (group.size >= LIVE_PER_USER || liveTotal >= LIVE_TOTAL) {
    return res.status(429).json({ error: "Too many live connections. Automatic refresh remains available." });
  }
  res.status(200).set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-store, no-transform",
    "X-Accel-Buffering": "no"
  });
  res.flushHeaders();
  let closed = false, checking = false, heartbeat;
  const c = {
    id: String(req.session._id), version: credentialVersion(req.session),
    expiresAt: req.session.expiresAt.getTime(), res,
    close() {
      if (closed) return;
      closed = true; clearInterval(heartbeat);
      group.delete(c); liveTotal--;
      if (!group.size) liveClients.delete(key);
      if (!res.writableEnded && !res.destroyed) res.end();
    },
    expire() {
      if (!closed) liveWrite(c, "session-expired", {});
      c.close();
    }
  };
  group.add(c); liveClients.set(key, group); liveTotal++;
  res.on("close", c.close);
  res.on("error", c.close);
  heartbeat = setInterval(async () => {
    if (closed || checking) return;
    checking = true;
    try {
      const current = await sessions.findOne({ _id: req.session._id, expiresAt: { $gt: new Date() } });
      const user = current && await users.findOne({ _id: req.user._id }, { projection: { credentialVersion: 1 } });
      if (closed) return;
      if (!current || !user || credentialVersion(user) !== credentialVersion(current)) return c.expire();
      if (!res.write(": heartbeat\n\n")) c.close();
    } catch (_) { c.close(); }
    finally { checking = false; }
  }, 15000);
  liveWrite(c, "ready", {});
});


// Parametres du compte : aucune information privee d'un autre utilisateur.
app.get("/api/account/sessions", wrap(async (req, res) => {
  const filter = { userId: req.user._id, credentialVersion: credentialVersion(req.user), expiresAt: { $gt: new Date() } };
  const otherFilter = { ...filter, _id: { $ne: req.session._id } };
  const [count, others] = await Promise.all([
    sessions.countDocuments(filter),
    sessions.find(otherFilter, { projection: { createdAt: 1, expiresAt: 1 } })
      .sort({ createdAt: -1, _id: -1 }).limit(19).toArray(),
  ]);
  const sessionView = (s, current) => ({ createdAt: s.createdAt, expiresAt: s.expiresAt, current });
  res.setHeader("Cache-Control", "no-store");
  res.json({ count, items: [sessionView(req.session, true), ...others.map(s => sessionView(s, false))] });
}));

app.delete("/api/account/sessions/others", wrap(async (req, res) => {
  // L'identifiant du compte et de la session courante proviennent uniquement du cookie.
  const result = await sessions.deleteMany({
    userId: req.user._id, _id: { $ne: req.session._id },
    credentialVersion: credentialVersion(req.user), expiresAt: { $gt: new Date() },
  });
  if (result.deletedCount) closeLiveSessions(req.user._id,
    c => c.id !== String(req.session._id) && c.version === credentialVersion(req.user));
  res.json({ revoked: result.deletedCount });
}));

app.patch("/api/account/password", wrap(async (req, res) => {
  if (!req.is("application/json")) return res.status(415).json({ error: "JSON body required." });
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== "string" || !currentPassword || currentPassword.length > 128 ||
      typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 128)
    return res.status(400).json({ error: "Enter your current password and a new password of 8 to 128 characters." });
  if (currentPassword === newPassword)
    return res.status(400).json({ error: "Choose a different password." });

  // Meme limitation temporelle que la connexion, par compte (pas par IP).
  // Reserver l'essai avant le calcul couteux, y compris en cas de requetes concurrentes.
  const key = "password-change:" + req.user._id;
  if (isLimited(key)) return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
  recordFailure(key);
  if (!await verifyPassword(currentPassword, req.user.passwordHash))
    return res.status(403).json({ error: "Current password is incorrect." });

  const passwordHash = await hashPassword(newPassword);
  const version = crypto.randomBytes(16).toString("hex");
  // Comparaison atomique : une requete concurrente ne peut pas ecraser un mot de passe deja modifie.
  const updated = await users.updateOne(
    { _id: req.user._id, passwordHash: req.user.passwordHash, credentialVersion: credentialVersion(req.user) },
    { $set: { passwordHash, credentialVersion: version, passwordChangedAt: new Date() } }
  );
  if (!updated.matchedCount)
    return res.status(409).json({ error: "Your credentials changed. Please sign in again." });
  attempts.delete(key);

  // La nouvelle version invalide IMMEDIATEMENT les anciens jetons via requireAuth.
  // Le nettoyage est secondaire, y compris si une connexion tardive cree un ancien jeton.
  try { await sessions.deleteMany({ userId: req.user._id, credentialVersion: credentialVersion(req.user) }); }
  catch (e) { console.error("Old session cleanup:", e.message); }
  closeLiveSessions(req.user._id, c => c.version === credentialVersion(req.user));
  clearSessionCookie(res);
  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: true });
}));


// Lister / rechercher des utilisateurs : /api/users?q=texte
app.get(
  "/api/users",
  wrap(async (req, res) => {
    if (req.query.q !== undefined && (typeof req.query.q !== "string" || req.query.q.length > 50))
      return res.status(400).json({ error: "Search must contain at most 50 characters." });
    const q = (req.query.q || "").trim();
    const pattern = { $regex: escapeRegex(q), $options: "i" };
    const filter = { _id: { $nin: hiddenIds(req.user) }, ...(q ? { $or: [{ username: pattern }, { city: pattern }] } : {}) };
    const query = users.find(filter, { projection: { passwordHash: 0, email: 0 } }).sort({ username: 1, _id: 1 });
    if (req.query.page === undefined) return res.json((await query.limit(50).toArray()).map(u => userView(u, req.user)));
    const size = 20;
    const list = await query.skip((pageNumber(req.query.page) - 1) * size).limit(size + 1).toArray();
    res.json({ items: list.slice(0, size).map(u => userView(u, req.user)), hasMore: list.length > size });
  })
);

// Modifier son propre profil. L'identifiant provient de la session authentifiée.
app.patch(
  "/api/users/me/profile",
  wrap(async (req, res) => {
    const body = req.body || {};
    const changes = {};
    for (const [field, maxLength] of Object.entries({ city: 50, bio: 200 })) {
      if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
      if (typeof body[field] !== "string" || body[field].trim().length > maxLength) {
        return res.status(400).json({ error: field + " must be a string of at most " + maxLength + " characters" });
      }
      changes[field] = body[field].trim();
    }
    if (Object.prototype.hasOwnProperty.call(body, "gender")) {
      if (!validGender(body.gender)) return res.status(400).json({ error: "Choose a valid gender option." });
      changes.gender = body.gender;
    }
    if (!Object.keys(changes).length) return res.status(400).json({ error: "No editable profile fields supplied" });
    const update = { $set: changes };
    // Un changement volontaire de genre retire le portrait de démonstration, pas la photo personnelle.
    if ("gender" in changes && changes.gender !== genderOf(req.user.gender)) {
      update.$unset = { demoAvatar: "" };
      changes.demoAvatarOptOut = true;
    }
    const updated = await users.findOneAndUpdate(
      { _id: req.user._id }, update, { returnDocument: "after" }
    );
    if (!updated) return res.status(404).json({ error: "User not found" });
    res.json(userView(updated, updated));
  })
);

// Profil
app.get(
  "/api/users/:id",
  wrap(async (req, res) => {
    const id = oid(req.params.id);
    const u = id && !isHidden(req.user, id) ? await users.findOne({ _id: id }) : null;
    if (!u) return res.status(404).json({ error: "User not found" });
    const postsCount = await posts.countDocuments({ authorId: u._id });
    res.json({ ...userView(u, req.user), postsCount });
  })
);

// Relations publiques d'un profil, accessibles uniquement aux comptes connectés.
app.get("/api/users/:id/connections", wrap(async (req, res) => {
  const id = oid(req.params.id);
  const kind = req.query.kind;
  const after = req.query.after;
  const cursor = after === undefined ? null : oid(after);
  if (!id || !["followers", "following"].includes(kind) || (after !== undefined && !cursor)) {
    return res.status(400).json({ error: "Invalid connection list request" });
  }
  const target = !isHidden(req.user, id) && await users.findOne({ _id: id }, { projection: { username: 1, following: 1 } });
  if (!target) return res.status(404).json({ error: "User not found" });
    const filter = kind === "followers" ? { following: id, _id: { $nin: hiddenIds(req.user) } } : { _id: { $in: target.following || [], $nin: hiddenIds(req.user) } };
  if (cursor) {
    filter._id.$gt = cursor;
  }
  const size = 20;
  const list = await users.find(filter, { projection: {
    username: 1, city: 1, avatarFileId: 1, gender: 1, demoAvatar: 1,
    createdAt: 1, followersCount: 1, following: 1
  } }).sort({ _id: 1 }).limit(size + 1).toArray();
  const items = list.slice(0, size);
  res.json({ items: items.map(u => userView(u, req.user)),
    nextCursor: list.length > size ? String(items[items.length - 1]._id) : null });
}));

// Mur : posts d'un utilisateur
app.get(
  "/api/users/:id/posts",
  wrap(async (req, res) => {
    const id = oid(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid id" });
    if (isHidden(req.user, id)) return res.status(404).json({ error: "User not found" });
    res.json(await getPosts({ authorId: id }, req.user, pageNumber(req.query.page)));
  })
);

// Suivre / ne plus suivre (bascule)
app.post(
  "/api/users/:id/follow",
  wrap(async (req, res) => {
    const target = oid(req.params.id);
    const meId = req.user._id;
    if (!target || target.equals(meId)) return res.status(400).json({ error: "Invalid request" });
    if (isHidden(req.user, target)) return res.status(404).json({ error: "User not found" });
    const t0 = await users.findOne({ _id: target }, { projection: { _id: 1 } });
    if (!t0) return res.status(404).json({ error: "User not found" });

    const already = await users.findOne(
      { _id: meId, following: target },
      { projection: { _id: 1 } }
    );
    if (already) {
      const r = await users.updateOne({ _id: meId, following: target }, { $pull: { following: target } });
      if (r.modifiedCount) {
        await users.updateOne({ _id: target, followersCount: { $gt: 0 } }, { $inc: { followersCount: -1 } });
        await clearNotifications({ eventKey: "follow:" + meId + ":" + target });
      }
    } else {
      const r = await users.updateOne(
        { _id: meId, following: { $ne: target } },
        { $addToSet: { following: target } }
      );
      if (r.modifiedCount) {
        await users.updateOne({ _id: target }, { $inc: { followersCount: 1 } });
        await notify("follow", target, meId, "follow:" + meId + ":" + target);
      }
    }
    const t = await users.findOne({ _id: target }, { projection: { followersCount: 1 } });
    res.json({ isFollowing: !already, followersCount: t.followersCount || 0 });
  })
);

// Centre de notifications privé : curseur ObjectId stable, jointure vers l'acteur.
app.get("/api/notifications/unread", wrap(async (req, res) => {
  res.json({ count: await notifications.countDocuments({ recipientId: req.user._id, readAt: null, actorId: { $nin: hiddenIds(req.user) } }) });
}));
app.get("/api/notifications", wrap(async (req, res) => {
  const match = { recipientId: req.user._id, actorId: { $nin: hiddenIds(req.user) } };
  if (req.query.before !== undefined) {
    const before = oid(req.query.before);
    if (!before) return res.status(400).json({ error: "Invalid notification cursor" });
    match._id = { $lt: before };
  }
  const rows = await notifications.aggregate([
    { $match: match }, { $sort: { _id: -1 } }, { $limit: 21 },
    { $lookup: { from: "users", localField: "actorId", foreignField: "_id", as: "actor" } },
    { $unwind: { path: "$actor", preserveNullAndEmptyArrays: true } },
    { $project: { type: 1, postId: 1, readAt: 1, createdAt: 1,
      "actor._id": 1, "actor.username": 1, "actor.avatarFileId": 1,
      "actor.gender": 1, "actor.demoAvatar": 1 } }
  ]).toArray();
  const items = rows.slice(0, 20).map(row => ({
    ...row, actor: publicAvatar(row.actor || { username: "Unknown user" })
  }));
  res.json({ items, next: rows.length > 20 ? items[items.length - 1]._id : null });
}));
app.patch("/api/notifications/:id/read", wrap(async (req, res) => {
  const id = oid(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid id" });
  const filter = { _id: id, recipientId: req.user._id };
  const result = await notifications.updateOne({ ...filter, readAt: null }, { $set: { readAt: new Date() } });
  if (!result.matchedCount && !await notifications.findOne(filter, { projection: { _id: 1 } }))
    return res.status(404).json({ error: "Notification not found" });
  if (result.modifiedCount) publishLive(req.user._id, "notifications");
  res.json({ ok: true });
}));
app.post("/api/notifications/read-all", wrap(async (req, res) => {
  const result = await notifications.updateMany({ recipientId: req.user._id, readAt: null }, { $set: { readAt: new Date() } });
  if (result.modifiedCount) publishLive(req.user._id, "notifications");
  res.json({ ok: true, updated: result.modifiedCount });
}));

// Suggestions : 5 personnes au hasard que je ne suis pas encore
app.get(
  "/api/suggestions",
  wrap(async (req, res) => {
    const exclude = [...(req.user.following || []), req.user._id, ...hiddenIds(req.user)];
    const list = await users
      .aggregate([{ $match: { _id: { $nin: exclude } } }, { $sample: { size: 5 } }])
      .toArray();
    res.json(list.map((u) => userView(u, req.user)));
  })
);

// Fil d'actualité : posts des personnes suivies + les miens
app.get(
  "/api/feed",
  wrap(async (req, res) => {
    const authors = [...(req.user.following || []), req.user._id];
    res.json(await getPosts({ authorId: { $in: authors } }, req.user, pageNumber(req.query.page)));
  })
);

// Recherche par texte (index text), hashtag, type de media et ordre.
async function searchPublications(req, res, requireQuery) {
  const { q, tag, media, sort } = req.query;
  if ([q, tag, media, sort].some(v => v !== undefined && typeof v !== "string"))
    return res.status(400).json({ error: "Invalid search parameters." });
  const keyword = (q || "").trim();
  const hashtag = (tag || "").trim().toLowerCase().replace(/^#+/, "");
  if (keyword.length > 100 || (q !== undefined && (!keyword || !/[\p{L}\p{N}]/u.test(keyword))) ||
      (tag !== undefined && (!hashtag || hashtag.length > 100 || /[\s#]/u.test(hashtag))))
    return res.status(400).json({ error: "Enter a valid keyword or hashtag (up to 100 characters)." });
  if (requireQuery && !keyword && !hashtag)
    return res.status(400).json({ error: "A keyword or hashtag is required." });
  if (media !== undefined && !["all", "image", "video", "text"].includes(media))
    return res.status(400).json({ error: "Invalid media filter." });
  if (sort !== undefined && !["recent", "relevance"].includes(sort))
    return res.status(400).json({ error: "Invalid sort order." });
  const match = {};
  if (keyword) match.$text = { $search: keyword };
  if (hashtag) match.tags = hashtag;
  if (media === "image" || media === "video") match["media.kind"] = media;
  if (media === "text") match["media.fileId"] = { $exists: false };
  res.json(await getPosts(match, req.user, pageNumber(req.query.page),
    { relevance: !!keyword && sort !== "recent" }));
}
app.get("/api/posts/search", wrap((req, res) => searchPublications(req, res, true)));
app.get("/api/posts/discover", wrap((req, res) => searchPublications(req, res, false)));

// Collection personnelle : jamais de destinataire ni d'utilisateur choisi par le client.
app.get("/api/saved", wrap(async (req, res) => {
  res.json(await getPosts({}, req.user, pageNumber(req.query.page), { saved: true }));
}));
app.put("/api/posts/:id/saved", wrap(async (req, res) => {
  const postId = oid(req.params.id);
  if (!postId) return res.status(400).json({ error: "Invalid post id" });
  const filter = { userId: req.user._id, postId };
  if (!await posts.findOne(visiblePost(req.user, { _id: postId }), { projection: { _id: 1 } }))
    return res.status(404).json({ error: "Publication no longer available" });
  try {
    await bookmarks.updateOne(filter, { $setOnInsert: { ...filter, savedAt: new Date() } }, { upsert: true });
  } catch (e) { if (e.code !== 11000) throw e; }
  // Fermer la fenetre de concurrence avec une suppression de publication.
  if (!await posts.findOne(visiblePost(req.user, { _id: postId }), { projection: { _id: 1 } })) {
    await bookmarks.deleteOne(filter);
    return res.status(404).json({ error: "Publication no longer available" });
  }
  res.json({ saved: true });
}));
app.delete("/api/posts/:id/saved", wrap(async (req, res) => {
  const postId = oid(req.params.id);
  if (!postId) return res.status(400).json({ error: "Invalid post id" });
  await bookmarks.deleteOne({ userId: req.user._id, postId });
  res.json({ saved: false });
}));

// Classement des 10 hashtags les plus populaires
app.get(
  "/api/posts/trending-tags",
  wrap(async (req, res) => {
    const result = await posts.aggregate([
      { $match: visiblePost(req.user) },
      { $unwind: "$tags" },

      {
        $match: {
          tags: { $type: "string", $ne: "" }
        }
      },

      {
        $group: {
          _id: {
            tag: "$tags",
            postId: "$_id"
          }
        }
      },

      {
        $group: {
          _id: "$_id.tag",
          postsCount: { $sum: 1 }
        }
      },

      { $sort: { postsCount: -1, _id: 1 } },

      { $limit: 10 },

      {
        $project: {
          _id: 0,
          tag: "$_id",
          postsCount: 1
        }
      }
    ]).toArray();

    res.json(result);
  })
);

// Statistiques publiques : un facet calcule plusieurs indicateurs sur les publications.
// Les messages privés, les sessions et les identifiants de connexion restent exclus.
app.get(
  "/api/stats",
  wrap(async (req, res) => {
    const [usersCount, likesCount, commentsCount, reports] = await Promise.all([
      users.countDocuments({}),
      likes.countDocuments({}),
      comments.countDocuments({}),
      posts.aggregate([
        {
          $facet: {
            total: [{ $count: "count" }],
            monthly: [
              { $match: { createdAt: { $type: "date" } } },
              { $group: {
                _id: { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: "UTC" } },
                postsCount: { $sum: 1 }
              } },
              { $sort: { _id: -1 } },
              { $limit: 6 },
              { $sort: { _id: 1 } },
              { $project: { _id: 0, month: "$_id", postsCount: 1 } }
            ],
            activeAuthors: [
              { $match: visiblePost(req.user) },
              { $group: { _id: "$authorId", postsCount: { $sum: 1 } } },
              { $lookup: { from: "users", localField: "_id", foreignField: "_id", as: "author" } },
              { $unwind: "$author" },
              { $sort: { postsCount: -1, _id: 1 } },
              { $limit: 5 },
              { $project: { _id: 0, authorId: "$_id", username: "$author.username", avatarFileId: "$author.avatarFileId", gender: "$author.gender", demoAvatar: "$author.demoAvatar", postsCount: 1 } }
            ],
            topPosts: [
              { $match: visiblePost(req.user) },
              { $addFields: {
                engagement: { $add: [ { $ifNull: ["$likesCount", 0] }, { $ifNull: ["$commentsCount", 0] } ] }
              } },
              { $lookup: { from: "users", localField: "authorId", foreignField: "_id", as: "author" } },
              { $unwind: "$author" },
              { $sort: { engagement: -1, createdAt: -1, _id: -1 } },
              { $limit: 5 },
              { $project: {
                _id: 0, authorId: 1, username: "$author.username", avatarFileId: "$author.avatarFileId", gender: "$author.gender", demoAvatar: "$author.demoAvatar", content: 1,
                likesCount: { $ifNull: ["$likesCount", 0] },
                commentsCount: { $ifNull: ["$commentsCount", 0] }, engagement: 1
              } }
            ]
          }
        }
      ]).toArray()
    ]);
    const report = reports[0] || {};
    res.json({
      usersCount, likesCount, commentsCount,
      postsCount: (report.total || [])[0]?.count || 0,
      monthly: report.monthly || [],
      activeAuthors: (report.activeAuthors || []).map(publicAvatar),
      topPosts: (report.topPosts || []).map(publicAvatar)
    });
  })
);

// Publier un post (l'auteur est toujours l'utilisateur connecté)
// Un post peut contenir du texte, une photo/vidéo (mediaId), ou les deux.
app.post(
  "/api/posts",
  wrap(async (req, res) => {
    const content = req.body.content === undefined ? "" : req.body.content;
    const mediaId = req.body.mediaId ? String(req.body.mediaId) : null;
    if (typeof content !== "string" || content.trim().length > 500)
      return res.status(400).json({ error: "Enter at most 500 characters." });
    if (!content.trim() && !mediaId) return res.status(400).json({ error: "Write something or add a photo/video" });
    const tags = normalizeTags(req.body.tags ?? "");
    if (!tags) return res.status(400).json({ error: "Use up to 5 comma-separated hashtags without spaces." });

    const postId = new ObjectId();
    let media = null;
    if (mediaId) {
      media = await claimMedia(mediaId, req.user._id, { type: "post", postId });
      if (!media) return res.status(400).json({ error: "Invalid or already used media" });
    }

    const doc = {
      _id: postId,
      authorId: req.user._id,
      content: content.trim(),
      tags,
      likesCount: 0,
      commentsCount: 0,
      createdAt: new Date(),
    };
    if (media) doc.media = media;
    try {
      await posts.insertOne(doc);
    } catch (e) {
      if (media) await releaseMedia(media.fileId);
      if (dbValidationError(e, res)) return;
      throw e;
    }
    res.status(201).json({ _id: postId });
  })
);

// Lien direct vers une publication (notamment depuis une notification).
app.get("/api/posts/:id", wrap(async (req, res) => {
  const id = oid(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid post id" });
  const result = await getPosts({ _id: id }, req.user, 1);
  if (!result.items.length) return res.status(404).json({ error: "Publication no longer available" });
  res.json(result.items[0]);
}));

// Modifier le texte et les tags sans toucher au média, à l'auteur ni aux compteurs.
app.patch("/api/posts/:id", wrap(async (req, res) => {
  const id = oid(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid post id" });
  const body = req.body || {};
  const filter = { _id: id, authorId: req.user._id };
  const current = await posts.findOne(filter, { projection: { content: 1, tags: 1, media: 1 } });
  if (!current) return res.status(404).json({ error: "Publication not found or not yours" });
  if (typeof body.content !== "string" || body.content.trim().length > 500)
    return res.status(400).json({ error: "Enter at most 500 characters." });
  if (!body.content.trim() && !current.media?.fileId)
    return res.status(400).json({ error: "A publication without media cannot be empty." });
  const tags = normalizeTags(body.tags);
  if (!tags) return res.status(400).json({ error: "Use up to 5 comma-separated hashtags without spaces." });
  const updated = await posts.findOneAndUpdate(filter,
    { $set: { content: body.content.trim(), tags, editedAt: new Date() } },
    { returnDocument: "after", projection: { content: 1, tags: 1, editedAt: 1 } });
  if (!updated) return res.status(404).json({ error: "Publication not found or not yours" });
  res.json(updated);
}));

// Nettoyage idempotent après retrait par l'auteur ou par la modération.
async function cleanupPost(postId) {
  await likes.deleteMany({ postId }); await comments.deleteMany({ postId });
  await bookmarks.deleteMany({ postId }); await clearNotifications({ postId });
  const files = await mediaFiles.find({ "metadata.attachedTo.type": "post", "metadata.attachedTo.postId": postId }, { projection: { _id: 1 } }).toArray();
  for (const file of files) await bucket.delete(file._id).catch(e => console.error("GridFS delete:", e.message));
}
// Supprimer mon post (le filtre authorId garantit qu'on ne supprime pas celui d'un autre)
// Si le post contient une photo/vidéo, le fichier GridFS est supprimé aussi.
app.delete(
  "/api/posts/:id",
  wrap(async (req, res) => {
    const postId = oid(req.params.id);
    if (!postId) return res.status(400).json({ error: "Invalid id" });
    const removed = await posts.findOneAndDelete({ _id: postId, authorId: req.user._id });
    if (!removed) return res.status(403).json({ error: "You can only delete your own posts" });
    await cleanupPost(postId);
    // Compatibilité avec les fichiers historiques sans postId dans metadata.
    if (removed.media?.fileId && await mediaFiles.findOne({ _id: removed.media.fileId })) await bucket.delete(removed.media.fileId).catch(e => console.error("GridFS delete:", e.message));
    res.json({ ok: true });
  })
);

// Aimer / ne plus aimer : un like = un document { postId, userId, createdAt } dans "likes".
// L'index unique (postId, userId) empêche de liker deux fois le même post.
app.post(
  "/api/posts/:id/like",
  wrap(async (req, res) => {
    const postId = oid(req.params.id);
    const userId = req.user._id;
    if (!postId) return res.status(400).json({ error: "Invalid id" });
    const exists = await posts.findOne(visiblePost(req.user, { _id: postId }), { projection: { authorId: 1 } });
    if (!exists) return res.status(404).json({ error: "Post not found" });

    const had = await likes.findOne({ postId, userId }, { projection: { _id: 1 } });
    let liked;
    if (had) {
      const r = await likes.deleteOne({ _id: had._id });
      if (r.deletedCount) {
        await posts.updateOne({ _id: postId, likesCount: { $gt: 0 } }, { $inc: { likesCount: -1 } });
        await clearNotifications({ eventKey: "like:" + had._id });
      }
      liked = false;
    } else {
      try {
        const result = await likes.insertOne({ postId, userId, createdAt: new Date() });
        await posts.updateOne({ _id: postId }, { $inc: { likesCount: 1 } });
        await notify("like", exists.authorId, userId, "like:" + result.insertedId, postId);
      } catch (e) {
        if (e.code !== 11000) throw e; // 11000 : déjà liké (double clic), on ignore
      }
      liked = true;
    }
    const p = await posts.findOne({ _id: postId }, { projection: { likesCount: 1 } });
    res.json({ liked, likesCount: Math.max(0, p?.likesCount || 0) });
  })
);

// Tous les commentaires d'un post (collection "comments")
app.get(
  "/api/posts/:id/comments",
  wrap(async (req, res) => {
    const postId = oid(req.params.id);
    if (!postId) return res.status(400).json({ error: "Invalid id" });
    const p = await posts.findOne(visiblePost(req.user, { _id: postId }), { projection: { _id: 1 } });
    if (!p) return res.status(404).json({ error: "Post not found" });
    const list = await comments.find({ postId, userId: { $nin: hiddenIds(req.user) } }).sort({ createdAt: 1 }).toArray();
    await addUsernames(list);
    res.json(list);
  })
);

// Ajouter un commentaire : un document dans "comments" + compteur du post
app.post(
  "/api/posts/:id/comments",
  wrap(async (req, res) => {
    const postId = oid(req.params.id);
    const text = String(req.body.text || "").trim().slice(0, 500);
    if (!postId || !text) return res.status(400).json({ error: "Invalid comment" });
    const p = await posts.findOne(visiblePost(req.user, { _id: postId }), { projection: { authorId: 1 } });
    if (!p) return res.status(404).json({ error: "Post not found" });

    const comment = { _id: new ObjectId(), postId, userId: req.user._id, text, createdAt: new Date() };
    try {
      await comments.insertOne(comment);
    } catch (e) {
      if (dbValidationError(e, res)) return;
      throw e;
    }
    await posts.updateOne({ _id: postId }, { $inc: { commentsCount: 1 } });
    await notify("comment", p.authorId, req.user._id, "comment:" + comment._id, postId);
    res.status(201).json({ ...comment, username: req.user.username, avatarFileId: req.user.avatarFileId || null, avatarKey: avatarKey(req.user) });
  })
);

// Modifier un commentaire : seul son auteur peut effectuer l'opération.
app.patch(
  "/api/posts/:postId/comments/:commentId",
  wrap(async (req, res) => {
    const postId = oid(req.params.postId);
    const commentId = oid(req.params.commentId);
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!postId || !commentId || !text || text.length > 500) {
      return res.status(400).json({ error: "Invalid comment: enter 1 to 500 characters" });
    }
    if (!await posts.findOne(visiblePost(req.user, { _id: postId }), { projection: { _id: 1 } })) return res.status(404).json({ error: "Post not found" });
    const updated = await comments.findOneAndUpdate(
      { _id: commentId, postId, userId: req.user._id },
      { $set: { text, editedAt: new Date() } },
      { returnDocument: "after" }
    );
    if (!updated) return res.status(404).json({ error: "Comment not found or not yours" });
    res.json({ ...updated, username: req.user.username, avatarFileId: req.user.avatarFileId || null, avatarKey: avatarKey(req.user) });
  })
);

// Supprimer un commentaire : le filtre garantit que l'auteur est le compte connecté.
app.delete(
  "/api/posts/:postId/comments/:commentId",
  wrap(async (req, res) => {
    const postId = oid(req.params.postId);
    const commentId = oid(req.params.commentId);
    if (!postId || !commentId) return res.status(400).json({ error: "Invalid comment id" });
    const removed = await comments.findOneAndDelete({ _id: commentId, postId, userId: req.user._id });
    if (!removed) return res.status(404).json({ error: "Comment not found or not yours" });
    // Le compteur est décrémenté uniquement lorsqu'un document a réellement été supprimé.
    await posts.updateOne({ _id: postId, commentsCount: { $gt: 0 } }, { $inc: { commentsCount: -1 } });
    await clearNotifications({ eventKey: "comment:" + removed._id });
    const post = await posts.findOne({ _id: postId }, { projection: { commentsCount: 1 } });
    res.json({ ok: true, commentsCount: Math.max(0, post?.commentsCount || 0) });
  })
);

// =====================================================================
// 5b. Photos et vidéos : stockées dans MongoDB avec GridFS
//     GridFS découpe un fichier en morceaux de 255 Ko :
//       media.files  = une ligne par fichier (nom, taille, type, metadata)
//       media.chunks = les morceaux binaires
//     Le navigateur envoie d'abord le fichier (POST /api/media), reçoit un fileId,
//     puis l'attache à un post ou à un message.
// =====================================================================
const MEDIA_TYPES = {
  "image/jpeg": "image",
  "image/png": "image",
  "image/gif": "image",
  "image/webp": "image",
  "video/mp4": "video",
  "video/webm": "video",
};
const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_VIDEO = 50 * 1024 * 1024;

// Réponse claire quand le validateur MongoDB refuse un document (code 121)
function dbValidationError(e, res) {
  if (e && e.code === 121) {
    res.status(500).json({ error: "Database rules are outdated. Stop the server and run: node setup-db.js" });
    return true;
  }
  return false;
}

// "Réclame" un fichier envoyé : il doit m'appartenir et ne pas être déjà utilisé.
// findOneAndUpdate est atomique : deux requêtes ne peuvent pas réclamer le même fichier.
async function claimMedia(rawId, userId, attachedTo) {
  const id = oid(rawId);
  if (!id) return null;
  const f = await mediaFiles.findOneAndUpdate(
    { _id: id, "metadata.ownerId": userId, "metadata.attachedTo": null },
    { $set: { "metadata.attachedTo": attachedTo } },
    { returnDocument: "after" }
  );
  return f ? { fileId: f._id, kind: f.metadata.kind } : null;
}

async function releaseMedia(fileId) {
  await bucket.delete(fileId).catch(() => {});
}

// Photos de profil : un fichier image dans GridFS, référencé par users.avatarFileId.
// Limite plus stricte que les médias de publication ; pas de SVG ni de vidéo.
const AVATAR_MAX = 2 * 1024 * 1024;
const AVATAR_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const parseAvatar = express.raw({ type: () => true, limit: AVATAR_MAX });
function avatarType(req) {
  return String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
}
function validAvatarSignature(data, type, max = AVATAR_MAX) {
  if (!Buffer.isBuffer(data) || !data.length || data.length > max) return false;
  if (type === "image/jpeg") return data.length >= 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (type === "image/png") return data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (type === "image/webp") return data.length >= 12 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP";
  return false;
}
function readAvatar(req, res, next) {
  if (!AVATAR_TYPES.has(avatarType(req))) {
    return res.status(415).json({ error: "Choose a JPG, PNG or WEBP image." });
  }
  parseAvatar(req, res, (err) => {
    if (err) return res.status(err.status === 413 ? 413 : 400).json({ error: err.status === 413 ? "Profile photo too large (max 2 MB)." : "Invalid image upload." });
    next();
  });
}
async function deleteOldAvatar(fileId, userId) {
  if (!fileId) return;
  // Ne supprimer que les fichiers de profil créés pour ce compte.
  const file = await mediaFiles.findOne({
    _id: fileId, "metadata.ownerId": userId, "metadata.attachedTo.type": "profile"
  });
  if (file) await bucket.delete(file._id);
}
async function cleanupAvatar(fileId, userId) {
  try { await deleteOldAvatar(fileId, userId); }
  catch (e) { console.error("Profile photo cleanup:", e.message); }
}

app.put(
  "/api/users/me/avatar",
  readAvatar,
  wrap(async (req, res) => {
    const type = avatarType(req);
    if (!validAvatarSignature(req.body, type)) return res.status(400).json({ error: "Invalid image file." });
    const userId = req.user._id;
    const stream = bucket.openUploadStream("avatar", {
      metadata: { contentType: type, ownerId: userId, kind: "image", attachedTo: { type: "profile", id: userId } }
    });
    try {
      await new Promise((resolve, reject) => {
        stream.once("finish", resolve);
        stream.once("error", reject);
        stream.end(req.body);
      });
    } catch (e) {
      await stream.abort().catch(() => {});
      throw e;
    }
    let previous;
    try {
      // Retourne l'ancienne référence, même si deux remplacements arrivent en même temps.
      previous = await users.findOneAndUpdate(
        { _id: userId }, { $set: { avatarFileId: stream.id, demoAvatarOptOut: true }, $unset: { demoAvatar: "" } }, { returnDocument: "before" }
      );
    } catch (e) {
      // En cas d'erreur réseau ambiguë, ne pas effacer une image potentiellement référencée.
      try {
        const current = await users.findOne({ _id: userId, avatarFileId: stream.id });
        if (!current) await cleanupAvatar(stream.id, userId);
      } catch (_) { /* un nettoyage ultérieur pourra traiter ce fichier */ }
      throw e;
    }
    if (!previous) {
      await cleanupAvatar(stream.id, userId);
      return res.status(404).json({ error: "User not found" });
    }
    await cleanupAvatar(previous.avatarFileId, userId);
    res.json({ avatarFileId: stream.id, avatarKey: avatarKey({ gender: previous.gender }) });
  })
);

app.delete(
  "/api/users/me/avatar",
  wrap(async (req, res) => {
    const previous = await users.findOneAndUpdate(
      { _id: req.user._id }, { $unset: { avatarFileId: "", demoAvatar: "" }, $set: { demoAvatarOptOut: true } }, { returnDocument: "before" }
    );
    if (!previous) return res.status(404).json({ error: "User not found" });
    await cleanupAvatar(previous.avatarFileId, req.user._id);
    res.json({ avatarFileId: null, avatarKey: avatarKey({ gender: previous.gender }) });
  })
);

// Couverture : stockage GridFS indépendant de la photo de profil.
const COVER_MAX = 5 * 1024 * 1024;
const parseCover = express.raw({ type: () => true, limit: COVER_MAX });
function readCover(req, res, next) {
  if (!AVATAR_TYPES.has(avatarType(req))) {
    return res.status(415).json({ error: "Choose a JPG, PNG or WEBP cover image." });
  }
  parseCover(req, res, err => {
    if (err) return res.status(err.status === 413 ? 413 : 400).json({
      error: err.status === 413 ? "Cover image too large (max 5 MB)." : "Invalid image upload."
    });
    next();
  });
}
async function cleanupCover(fileId, userId) {
  if (!fileId) return;
  try {
    const file = await mediaFiles.findOne({
      _id: fileId, "metadata.ownerId": userId, "metadata.attachedTo.type": "cover",
      "metadata.attachedTo.id": userId
    });
    if (file) await bucket.delete(file._id);
  } catch (e) { console.error("Cover image cleanup:", e.message); }
}

app.put("/api/users/me/cover", readCover, wrap(async (req, res) => {
  const type = avatarType(req);
  if (!validAvatarSignature(req.body, type, COVER_MAX)) return res.status(400).json({ error: "Invalid image file." });
  const userId = req.user._id;
  const stream = bucket.openUploadStream("cover", {
    metadata: { contentType: type, ownerId: userId, kind: "image", attachedTo: { type: "cover", id: userId } }
  });
  try {
    await new Promise((resolve, reject) => {
      stream.once("finish", resolve);
      stream.once("error", reject);
      stream.end(req.body);
    });
  } catch (e) {
    await stream.abort().catch(() => {});
    throw e;
  }
  let previous;
  try {
    previous = await users.findOneAndUpdate(
      { _id: userId }, { $set: { coverFileId: stream.id } }, { returnDocument: "before" }
    );
  } catch (e) {
    // Ne pas supprimer un fichier potentiellement référencé après une erreur réseau ambiguë.
    try {
      if (!await users.findOne({ _id: userId, coverFileId: stream.id })) await cleanupCover(stream.id, userId);
    } catch (_) {}
    throw e;
  }
  if (!previous) {
    await cleanupCover(stream.id, userId);
    return res.status(404).json({ error: "User not found" });
  }
  await cleanupCover(previous.coverFileId, userId);
  res.json({ coverFileId: stream.id });
}));

app.delete("/api/users/me/cover", wrap(async (req, res) => {
  const previous = await users.findOneAndUpdate(
    { _id: req.user._id }, { $unset: { coverFileId: "" } }, { returnDocument: "before" }
  );
  if (!previous) return res.status(404).json({ error: "User not found" });
  await cleanupCover(previous.coverFileId, req.user._id);
  res.json({ coverFileId: null });
}));

// Analyse l'en-tête "Range: bytes=0-1023" (les navigateurs l'utilisent pour lire/avancer dans une vidéo)
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null; // pas de Range : on envoie tout
  let start, end;
  if (m[1] === "") {
    const n = parseInt(m[2], 10); // "bytes=-500" = les 500 derniers octets
    if (!n) return "bad";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === "" ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
  }
  if (start > end || start >= size) return "bad";
  return { start, end };
}

// Envoi d'un fichier : le corps de la requête EST le fichier (pas de multipart, pas de librairie)
app.post("/api/media", (req, res) => {
  const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  const kind = MEDIA_TYPES[type];
  const fail = (code, error) => {
    if (!res.headersSent) res.status(code).json({ error });
    req.resume();
  };
  if (!kind) return fail(415, "Allowed: JPG, PNG, GIF, WEBP, MP4, WEBM");
  const max = kind === "image" ? MAX_IMAGE : MAX_VIDEO;
  const declared = parseInt(req.headers["content-length"], 10);
  if (declared > max) return fail(413, "File too large (max " + max / 1024 / 1024 + " MB for " + kind + "s)");

  const name = String(req.query.name || "file").replace(/[^\w.\- ]/g, "_").slice(0, 100);
  const up = bucket.openUploadStream(name, {
    metadata: { contentType: type, ownerId: req.user._id, kind, attachedTo: null },
  });
  let size = 0;
  let stopped = false;
  const stop = (code, error) => {
    if (stopped) return;
    stopped = true;
    req.unpipe(up);
    up.abort().catch(() => {});
    fail(code, error);
  };
  req.on("data", (c) => {
    size += c.length;
    if (size > max) stop(413, "File too large (max " + max / 1024 / 1024 + " MB for " + kind + "s)");
  });
  req.on("close", () => {
    if (!req.complete) stop(400, "Upload interrupted");
  });
  up.on("error", (e) => {
    console.error("GridFS upload:", e.message);
    stop(500, "Server error");
  });
  up.on("finish", () => {
    if (stopped) return;
    res.status(201).json({ fileId: up.id, kind });
  });
  req.pipe(up);
});

// Lecture d'un fichier (avec Range pour les vidéos). Contrôle d'accès :
//  - le propriétaire, ou
//  - tout utilisateur connecté si le fichier est dans un post ou est une photo de profil actuelle, ou
//  - les deux participants si le fichier est dans un message privé.
app.get(
  "/api/media/:id",
  wrap(async (req, res) => {
    const id = oid(req.params.id);
    const f = id ? await mediaFiles.findOne({ _id: id }) : null;
    if (!f) return res.status(404).json({ error: "Not found" });
    const meta = f.metadata || {};
    const att = meta.attachedTo;
    const mine = meta.ownerId && meta.ownerId.equals(req.user._id);
    const inPost = att?.type === "post" && await posts.findOne(visiblePost(req.user,
      { "media.fileId": f._id }), { projection: { _id: 1 } });
    const inMsg = att && att.type === "message" && (att.users || []).some((u) => u.equals(req.user._id));
    const inProfile = att?.type === "profile" && meta.ownerId && await users.findOne(
      { _id: meta.ownerId, avatarFileId: f._id }, { projection: { _id: 1 } }
    );
    const inCover = att?.type === "cover" && meta.ownerId && await users.findOne(
      { _id: meta.ownerId, coverFileId: f._id }, { projection: { _id: 1 } }
    );
    if (!mine && (isHidden(req.user, meta.ownerId) ||
        (att?.type === "message" && (att.users || []).some(id => isHidden(req.user, id))) ||
        (!inPost && !inMsg && !inProfile && !inCover))) return res.status(403).json({ error: "Forbidden" });

    const size = f.length;
    // Driver 7 : les nouveaux types MIME sont stockés dans metadata.
    // Les anciens fichiers restent lisibles grâce au champ GridFS historique.
    const contentType = meta.contentType || f.contentType;
    res.setHeader("Content-Type",
      Object.prototype.hasOwnProperty.call(MEDIA_TYPES, contentType) ? contentType : "application/octet-stream"
    );
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, no-store");
    if (size === 0) return res.status(200).end();

    const range = parseRange(req.headers.range, size);
    if (range === "bad") {
      res.setHeader("Content-Range", "bytes */" + size);
      return res.status(416).end();
    }
    let stream;
    if (range) {
      res.status(206);
      res.setHeader("Content-Range", "bytes " + range.start + "-" + range.end + "/" + size);
      res.setHeader("Content-Length", range.end - range.start + 1);
      stream = bucket.openDownloadStream(f._id, { start: range.start, end: range.end + 1 });
    } else {
      res.setHeader("Content-Length", size);
      stream = bucket.openDownloadStream(f._id);
    }
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  })
);

// =====================================================================
// 5c. Messagerie privée entre deux utilisateurs
//     Un message = un document dans "messages".
//     conversationKey = les deux ids triés ("idA_idB") : même clé dans les deux sens,
//     donc une seule requête indexée pour charger toute une conversation.
// =====================================================================
const conversationKey = (a, b) => [String(a), String(b)].sort().join("_");

const messageView = (m, me) => ({
  _id: m._id,
  fromMe: m.senderId.equals(me._id),
  text: m.text,
  media: m.media || null,
  createdAt: m.createdAt,
  readAt: m.readAt || null,
});

// Liste des conversations : dernier message + nombre de non-lus, par interlocuteur
app.get(
  "/api/conversations",
  wrap(async (req, res) => {
    const me = req.user._id;
    const rows = await messages
      .aggregate([
        { $match: { $or: [{ senderId: me }, { recipientId: me }], senderId: { $nin: hiddenIds(req.user) }, recipientId: { $nin: hiddenIds(req.user) } } },
        { $sort: { createdAt: -1, _id: -1 } },
        {
          $group: {
            _id: "$conversationKey",
            last: { $first: "$$ROOT" },
            unread: {
              $sum: {
                $cond: [{ $and: [{ $eq: ["$recipientId", me] }, { $eq: ["$readAt", null] }] }, 1, 0],
              },
            },
          },
        },
        { $sort: { "last.createdAt": -1 } },
        { $limit: 50 },
        {
          $addFields: {
            otherId: { $cond: [{ $eq: ["$last.senderId", me] }, "$last.recipientId", "$last.senderId"] },
          },
        },
        { $lookup: { from: "users", localField: "otherId", foreignField: "_id", as: "other" } },
        { $unwind: "$other" },
        {
          $project: {
            unread: 1,
            "other._id": 1,
            "other.username": 1,
            "other.avatarFileId": 1,
            "other.gender": 1,
            "other.demoAvatar": 1,
            last: {
              text: "$last.text",
              mediaKind: "$last.media.kind",
              fromMe: { $eq: ["$last.senderId", me] },
              createdAt: "$last.createdAt",
            },
          },
        },
      ])
      .toArray();
    res.json(rows.map(row => ({ ...row, other: publicAvatar(row.other) })));
  })
);

// Nombre total de messages non lus (pour la pastille du menu). Déclaré AVANT "/:userId".
app.get(
  "/api/messages/unread",
  wrap(async (req, res) => {
    const count = await messages.countDocuments({ recipientId: req.user._id, readAt: null, senderId: { $nin: hiddenIds(req.user) } });
    res.json({ count });
  })
);

// Conversation : 50 messages récents ou antérieurs (curseur date + ObjectId).
// Le paramètre after historique reste compatible. Le chargement d'historique ne
// marque pas de nouveaux messages comme lus.
app.get("/api/messages/:userId", wrap(async (req, res) => {
  const otherId = oid(req.params.userId);
  if (!otherId || otherId.equals(req.user._id)) return res.status(400).json({ error: "Invalid id" });
  if (isHidden(req.user, otherId)) return res.status(404).json({ error: "Conversation unavailable" });
  const other = await users.findOne({ _id: otherId }, { projection: { username: 1, avatarFileId: 1, gender: 1, demoAvatar: 1 } });
  if (!other) return res.status(404).json({ error: "User not found" });
  const key = conversationKey(req.user._id, otherId);
  const filter = { conversationKey: key };
  const before = req.query.before;
  const after = req.query.after !== undefined ? new Date(String(req.query.after)) : null;
  if (before !== undefined && req.query.after !== undefined) return res.status(400).json({ error: "Choose one message cursor" });
  if (before !== undefined) {
    const id = oid(before);
    const anchor = id && await messages.findOne({ _id: id, conversationKey: key }, { projection: { createdAt: 1 } });
    if (!anchor) return res.status(400).json({ error: "Invalid message cursor" });
    filter.$or = [{ createdAt: { $lt: anchor.createdAt } }, { createdAt: anchor.createdAt, _id: { $lt: anchor._id } }];
  }
  if (after && isNaN(after.getTime())) return res.status(400).json({ error: "Invalid message date" });
  if (after) filter.createdAt = { $gte: after };
  const size = after ? 100 : 50;
  const sort = after ? { createdAt: 1, _id: 1 } : { createdAt: -1, _id: -1 };
  const found = await messages.find(filter).sort(sort).limit(size + 1).toArray();
  const list = found.slice(0, size);
  if (!after) list.reverse();
  // L'ouverture marque la conversation lue jusqu'au dernier message effectivement
  // récupéré, pas un éventuel nouveau message arrivé après la requête.
  if (before === undefined && list.length) {
    const last = list[list.length - 1];
    const readAt = new Date();
    const result = await messages.updateMany({
      conversationKey: key, recipientId: req.user._id, readAt: null,
      $or: [{ createdAt: { $lt: last.createdAt } }, { createdAt: last.createdAt, _id: { $lte: last._id } }]
    }, { $set: { readAt } });
    if (result.modifiedCount) {
      for (const m of list) if (m.recipientId.equals(req.user._id) && !m.readAt) m.readAt = readAt;
      publishLive(otherId, "messages");
      publishLive(req.user._id, "messages");
    }
  }
  res.json({ other: publicAvatar(other), messages: list.map(m => messageView(m, req.user)),
    hasOlder: !after && found.length > size });
}));

// Envoyer un message (texte et/ou une photo/vidéo déjà envoyée via /api/media)
app.post(
  "/api/messages",
  wrap(async (req, res) => {
    const to = oid(req.body.to);
    const text = String(req.body.text || "").trim().slice(0, 1000);
    const mediaId = req.body.mediaId ? String(req.body.mediaId) : null;
    if (!to || to.equals(req.user._id)) return res.status(400).json({ error: "Invalid recipient" });
    if (isHidden(req.user, to)) return res.status(404).json({ error: "Conversation unavailable" });
    if (!text && !mediaId) return res.status(400).json({ error: "Write something or add a photo/video" });
    const target = await users.findOne({ _id: to }, { projection: { _id: 1 } });
    if (!target) return res.status(404).json({ error: "User not found" });

    let media = null;
    if (mediaId) {
      media = await claimMedia(mediaId, req.user._id, { type: "message", users: [req.user._id, to] });
      if (!media) return res.status(400).json({ error: "Invalid or already used media" });
    }
    const doc = {
      conversationKey: conversationKey(req.user._id, to),
      senderId: req.user._id,
      recipientId: to,
      text,
      media,
      createdAt: new Date(),
      readAt: null,
    };
    try {
      await messages.insertOne(doc);
    } catch (e) {
      if (media) await releaseMedia(media.fileId);
      if (dbValidationError(e, res)) return;
      throw e;
    }
    publishLive(to, "messages");
    publishLive(req.user._id, "messages");
    res.status(201).json(messageView(doc, req.user));
  })
);

// =====================================================================
// 6. Démarrage
// =====================================================================
async function main() {
  await client.connect();
  const db = client.db(DB_NAME);
  users = db.collection("users");
  posts = db.collection("posts");
  sessions = db.collection("sessions");
  messages = db.collection("messages");
  likes = db.collection("likes");
  comments = db.collection("comments");
  notifications = db.collection("notifications");
  bookmarks = db.collection("bookmarks");
  blocks = db.collection("blocks");
  reports = db.collection("reports");
  mediaFiles = db.collection("media.files");
  bucket = new GridFSBucket(db, { bucketName: "media" });

  await users.createIndex({ username: 1 }, { unique: true });
  await users.createIndex({ email: 1 }, { unique: true });
  await posts.createIndex(
  { tags: 1, createdAt: -1, _id: -1 },
  { name: "idx_posts_tags_date" }
);
  await sessions.createIndex({ tokenHash: 1 }, { unique: true });
  await sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }); // index TTL
  await sessions.createIndex({ userId: 1, credentialVersion: 1, createdAt: -1 }, { name: "idx_sessions_owner_version_date" });
  await likes.createIndex({ postId: 1, userId: 1 }, { unique: true });
  await likes.createIndex({ userId: 1 });
  await comments.createIndex({ postId: 1, createdAt: 1 });
  await comments.createIndex({ userId: 1 });
  await messages.createIndex({ conversationKey: 1, createdAt: -1 });
  await messages.createIndex({ recipientId: 1, readAt: 1 });
  await messages.createIndex({ senderId: 1, createdAt: -1 });
  await notifications.createIndex({ eventKey: 1 }, { unique: true });
  await notifications.createIndex({ recipientId: 1, _id: -1 });
  await notifications.createIndex({ recipientId: 1, readAt: 1 });
  await notifications.createIndex({ postId: 1 });
  await bookmarks.createIndex({ userId: 1, postId: 1 }, { unique: true });
  await bookmarks.createIndex({ userId: 1, savedAt: -1, _id: -1 });
  await bookmarks.createIndex({ postId: 1 });
  await blocks.createIndex({ blockerId: 1, blockedId: 1 }, { unique: true });
  await blocks.createIndex({ blockedId: 1, blockerId: 1 });
  await reports.createIndex({ reporterId: 1, targetType: 1, targetId: 1 }, { unique: true });
  await reports.createIndex({ status: 1, _id: -1 });
  await reports.createIndex({ reporterId: 1, _id: -1 });
  await posts.createIndex({ content: "text" }, { name: "idx_posts_content_text", default_language: "none" });

  // Ménage : fichiers envoyés mais jamais attachés (plus d'1 jour) = orphelins, on les supprime
  try {
    const old = await mediaFiles
      .find({ "metadata.attachedTo": null, uploadDate: { $lt: new Date(Date.now() - 24 * 3600 * 1000) } })
      .toArray();
    for (const f of old) await bucket.delete(f._id).catch(() => {});
    if (old.length) console.log("Removed " + old.length + " orphan upload(s)");
  } catch (e) {
    console.error("Orphan cleanup skipped:", e.message);
  }

  DUMMY_HASH = await hashPassword(crypto.randomBytes(16).toString("hex"));

  app.listen(PORT, () => console.log("minibook running on http://localhost:" + PORT));
}

main().catch((e) => {
  console.error("Cannot connect to MongoDB:", e.message);
  process.exit(1);
});
