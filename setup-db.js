// À lancer UNE FOIS (et à chaque fois que vous voulez remettre les règles à jour) :
//   node setup-db.js
// Met à jour les règles de validation ($jsonSchema), crée la collection "messages" et les index.
const { MongoClient } = require("mongodb");
const { URI, DB_NAME } = require("./config");

const usersValidator = {
  $jsonSchema: {
    bsonType: "object",
    required: ["username", "email", "createdAt"],
    properties: {
      username: { bsonType: "string", minLength: 3, maxLength: 30 },
      email: { bsonType: "string", maxLength: 100 },
      passwordHash: { bsonType: "string" },
      role: { enum: ["member", "admin"] },
      credentialVersion: { bsonType: "string", pattern: "^[0-9a-f]{32}$" },
      passwordChangedAt: { bsonType: "date" },
      bio: { bsonType: "string", maxLength: 200 },
      avatarFileId: { bsonType: "objectId" },
      coverFileId: { bsonType: "objectId" },
      gender: { enum: ["male", "female", "unspecified"] },
      demoAvatar: { bsonType: "string", pattern: "^portrait-(0[1-9]|1[0-2])$" },
      demoAvatarOptOut: { bsonType: "bool" },
      city: { bsonType: "string", maxLength: 50 },
      createdAt: { bsonType: "date" },
      following: { bsonType: "array", items: { bsonType: "objectId" } },
      followersCount: { bsonType: ["int", "long", "double"], minimum: 0 },
    },
  },
};

// Les anciennes sessions sans credentialVersion restent valides avant changement de mot de passe.
const sessionsValidator = {
  $jsonSchema: {
    bsonType: "object",
    required: ["tokenHash", "userId", "createdAt", "expiresAt"],
    properties: {
      tokenHash: { bsonType: "string", pattern: "^[0-9a-f]{64}$" },
      userId: { bsonType: "objectId" },
      credentialVersion: { oneOf: [{ bsonType: "null" }, { bsonType: "string", pattern: "^[0-9a-f]{32}$" }] },
      createdAt: { bsonType: "date" },
      expiresAt: { bsonType: "date" },
    },
  },
};

const mediaSchema = {
  bsonType: "object",
  required: ["fileId", "kind"],
  properties: {
    fileId: { bsonType: "objectId" },
    kind: { enum: ["image", "video"] },
  },
};

const postsValidator = {
  $jsonSchema: {
    bsonType: "object",
    required: ["authorId", "content", "createdAt"],
    properties: {
      authorId: { bsonType: "objectId" },
      editedAt: { bsonType: "date" },
      content: { bsonType: "string", maxLength: 500 }, // peut être vide si le post contient une photo/vidéo
      tags: { bsonType: "array", items: { bsonType: "string" } },
      likesCount: { bsonType: ["int", "long", "double"], minimum: 0 },
      commentsCount: { bsonType: ["int", "long", "double"], minimum: 0 },
      media: mediaSchema,
      createdAt: { bsonType: "date" },
    },
  },
};

const likesValidator = {
  $jsonSchema: {
    bsonType: "object",
    required: ["postId", "userId", "createdAt"],
    properties: {
      postId: { bsonType: "objectId" },
      userId: { bsonType: "objectId" },
      createdAt: { bsonType: "date" },
    },
  },
};

const commentsValidator = {
  $jsonSchema: {
    bsonType: "object",
    required: ["postId", "userId", "text", "createdAt"],
    properties: {
      postId: { bsonType: "objectId" },
      userId: { bsonType: "objectId" },
      text: { bsonType: "string", minLength: 1, maxLength: 500 },
      createdAt: { bsonType: "date" },
      editedAt: { bsonType: "date" },
    },
  },
};

const notificationsValidator = {
  $jsonSchema: {
    bsonType: "object",
    required: ["type", "recipientId", "actorId", "eventKey", "createdAt", "readAt"],
    properties: {
      type: { enum: ["follow", "like", "comment"] },
      recipientId: { bsonType: "objectId" },
      actorId: { bsonType: "objectId" },
      postId: { bsonType: "objectId" },
      eventKey: { bsonType: "string", maxLength: 128 },
      createdAt: { bsonType: "date" },
      readAt: { bsonType: ["date", "null"] },
    },
    oneOf: [
      { properties: { type: { enum: ["follow"] } } },
      { required: ["postId"], properties: { type: { enum: ["like", "comment"] } } },
    ],
  },
};

const bookmarksValidator = {
  $jsonSchema: {
    bsonType: "object",
    required: ["userId", "postId", "savedAt"],
    properties: {
      userId: { bsonType: "objectId" },
      postId: { bsonType: "objectId" },
      savedAt: { bsonType: "date" },
    },
  },
};

const blocksValidator = { $jsonSchema: {
  bsonType: "object", required: ["blockerId", "blockedId", "createdAt"],
  properties: { blockerId: { bsonType: "objectId" }, blockedId: { bsonType: "objectId" }, createdAt: { bsonType: "date" } }
} };
const reportsValidator = { $jsonSchema: {
  bsonType: "object", required: ["reporterId", "targetType", "targetId", "ownerId", "targetName", "excerpt", "reason", "details", "status", "createdAt"],
  properties: {
    reporterId: { bsonType: "objectId" }, ownerId: { bsonType: "objectId" }, targetId: { bsonType: "objectId" },
    targetType: { enum: ["post", "user"] }, targetName: { bsonType: "string", maxLength: 30 },
    excerpt: { bsonType: "string", maxLength: 500 }, details: { bsonType: "string", maxLength: 500 },
    reason: { enum: ["spam", "harassment", "inappropriate", "other"] },
    status: { enum: ["pending", "processing", "resolved", "dismissed"] }, createdAt: { bsonType: "date" },
    reviewedAt: { bsonType: "date" }, reviewedBy: { bsonType: "objectId" },
    decision: { enum: ["dismiss", "review", "remove"] },
    reviewToken: { bsonType: "string", pattern: "^[a-f0-9]{32}$" }, reviewUntil: { bsonType: "date" }
  }
} };

const messagesValidator = {
  $jsonSchema: {
    bsonType: "object",
    required: ["conversationKey", "senderId", "recipientId", "text", "createdAt"],
    properties: {
      conversationKey: { bsonType: "string" },
      senderId: { bsonType: "objectId" },
      recipientId: { bsonType: "objectId" },
      text: { bsonType: "string", maxLength: 1000 },
      media: { oneOf: [{ bsonType: "null" }, mediaSchema] },
      createdAt: { bsonType: "date" },
      readAt: { bsonType: ["date", "null"] },
    },
  },
};

(async () => {
  const client = new MongoClient(URI);
  await client.connect();
  const db = client.db(DB_NAME);
  const existing = (await db.listCollections().toArray()).map((c) => c.name);

  for (const c of ["users", "posts"]) if (!existing.includes(c)) await db.createCollection(c);
  await db.command({ collMod: "users", validator: usersValidator, validationLevel: "moderate" });
  await db.collection("users").createIndex({ following: 1, _id: 1 }, { name: "idx_users_followers_cursor" });
  console.log("users: validator + followers index ready");
  if (existing.includes("sessions")) await db.command({ collMod: "sessions", validator: sessionsValidator, validationLevel: "moderate" });
  else await db.createCollection("sessions", { validator: sessionsValidator });
  const sessions = db.collection("sessions");
  await sessions.createIndex({ tokenHash: 1 }, { unique: true });
  await sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await sessions.createIndex({ userId: 1, credentialVersion: 1, createdAt: -1 }, { name: "idx_sessions_owner_version_date" });
  console.log("sessions: validator + 3 indexes ready");
  await db.command({ collMod: "posts", validator: postsValidator, validationLevel: "moderate" });
  console.log("posts: validator updated (empty content allowed when there is media, media field added)");

  if (existing.includes("messages")) {
    await db.command({ collMod: "messages", validator: messagesValidator });
  } else {
    await db.createCollection("messages", { validator: messagesValidator });
  }
  console.log("messages: collection ready with validator");

  for (const [name, validator] of [["likes", likesValidator], ["comments", commentsValidator]]) {
    if (existing.includes(name)) await db.command({ collMod: name, validator, validationLevel: "moderate" });
    else await db.createCollection(name, { validator });
    console.log(name + ": collection ready with validator");
  }
  // Index composé pour la recherche par hashtag et le tri chronologique.
// Contribution : Ilyas Rajad
await db.collection("posts").createIndex(
  { tags: 1, createdAt: -1, _id: -1 },
  { name: "idx_posts_tags_date" }
);

console.log("posts: hashtag search index ready");
  await db.collection("posts").createIndex({ content: "text" }, { name: "idx_posts_content_text", default_language: "none" });
  console.log("posts: full-text search index ready");
  await db.collection("likes").createIndex({ postId: 1, userId: 1 }, { unique: true });
  await db.collection("likes").createIndex({ userId: 1 });
  await db.collection("comments").createIndex({ postId: 1, createdAt: 1 });
  await db.collection("comments").createIndex({ userId: 1 });
  console.log("likes + comments: indexes ready");

  const m = db.collection("messages");
  await m.createIndex({ conversationKey: 1, createdAt: -1 });
  await m.createIndex({ recipientId: 1, readAt: 1 });
  await m.createIndex({ senderId: 1, createdAt: -1 });
  await m.createIndex({ conversationKey: 1, createdAt: -1, _id: -1 }, { name: "idx_messages_history" });
  console.log("messages: 4 indexes ready");

  if (existing.includes("notifications")) await db.command({ collMod: "notifications", validator: notificationsValidator });
  else await db.createCollection("notifications", { validator: notificationsValidator });
  const n = db.collection("notifications");
  await n.createIndex({ eventKey: 1 }, { unique: true });
  await n.createIndex({ recipientId: 1, _id: -1 });
  await n.createIndex({ recipientId: 1, readAt: 1 });
  await n.createIndex({ postId: 1 });
  console.log("notifications: validator + 4 indexes ready");

  if (existing.includes("bookmarks")) await db.command({ collMod: "bookmarks", validator: bookmarksValidator });
  else await db.createCollection("bookmarks", { validator: bookmarksValidator });
  const bookmarks = db.collection("bookmarks");
  await bookmarks.createIndex({ userId: 1, postId: 1 }, { unique: true });
  await bookmarks.createIndex({ userId: 1, savedAt: -1, _id: -1 });
  await bookmarks.createIndex({ postId: 1 });
  console.log("bookmarks: validator + 3 indexes ready");

  for (const [name, validator] of [["blocks", blocksValidator], ["reports", reportsValidator]]) {
    if (existing.includes(name)) await db.command({ collMod: name, validator });
    else await db.createCollection(name, { validator });
  }
  const blocks = db.collection("blocks"), reports = db.collection("reports");
  await blocks.createIndex({ blockerId: 1, blockedId: 1 }, { unique: true });
  await blocks.createIndex({ blockedId: 1, blockerId: 1 });
  await reports.createIndex({ reporterId: 1, targetType: 1, targetId: 1 }, { unique: true });
  await reports.createIndex({ status: 1, _id: -1 });
  await reports.createIndex({ reporterId: 1, _id: -1 });
  console.log("blocks + reports: validators and indexes ready");

  // GridFS crée media.files / media.chunks tout seul au premier envoi ; on prépare ses index
  await db.collection("media.files").createIndex({ filename: 1, uploadDate: 1 });
  await db.collection("media.chunks").createIndex({ files_id: 1, n: 1 }, { unique: true });
  console.log("media (GridFS): indexes ready");

  await client.close();
  console.log("Done. You can start the server: npm start");
})().catch((e) => {
  console.error("setup-db failed:", e.message);
  process.exit(1);
});
