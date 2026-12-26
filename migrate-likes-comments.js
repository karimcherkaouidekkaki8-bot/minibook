// À lancer UNE FOIS, après "node setup-db.js" :
//   node migrate-likes-comments.js
// Déplace les likes et commentaires qui étaient DANS chaque post (tableaux posts.likes / posts.comments)
// vers leurs propres collections "likes" et "comments". Sans danger si on le relance (aucun doublon).
const { MongoClient, ObjectId } = require("mongodb");
const { URI, DB_NAME } = require("./config");

(async () => {
  const client = new MongoClient(URI);
  await client.connect();
  const db = client.db(DB_NAME);
  const posts = db.collection("posts");
  const likes = db.collection("likes");
  const comments = db.collection("comments");

  await likes.createIndex({ postId: 1, userId: 1 }, { unique: true });
  await comments.createIndex({ postId: 1, createdAt: 1 });

  let nPosts = 0, nLikes = 0, nComments = 0, skipped = 0;
  const cursor = posts.find({ $or: [{ likes: { $exists: true } }, { comments: { $exists: true } }] });
  for await (const post of cursor) {
    nPosts++;
    for (const userId of post.likes || []) {
      await likes.updateOne(
        { postId: post._id, userId },
        { $setOnInsert: { createdAt: post.createdAt || new Date() } },
        { upsert: true }
      );
      nLikes++;
    }
    for (const c of post.comments || []) {
      if (!c.userId || !c.text) { skipped++; continue; }
      await comments.updateOne(
        { _id: c._id || new ObjectId() },
        { $setOnInsert: { postId: post._id, userId: c.userId, text: String(c.text).slice(0, 500), createdAt: c.createdAt || post.createdAt || new Date() } },
        { upsert: true }
      );
      nComments++;
    }
    // Compteurs recalculés à partir des nouvelles collections, puis on retire les anciens tableaux
    const likesCount = await likes.countDocuments({ postId: post._id });
    const commentsCount = await comments.countDocuments({ postId: post._id });
    await posts.updateOne(
      { _id: post._id },
      { $set: { likesCount, commentsCount }, $unset: { likes: "", comments: "" } }
    );
  }
  console.log("Posts migrated: " + nPosts + " | likes: " + nLikes + " | comments: " + nComments + (skipped ? " | skipped: " + skipped : ""));
  console.log("Total now -> likes: " + (await likes.countDocuments()) + ", comments: " + (await comments.countDocuments()));
  await client.close();
})().catch((e) => {
  console.error("migration failed:", e.message);
  process.exit(1);
});
