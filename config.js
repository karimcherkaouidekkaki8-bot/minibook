// Configuration commune : lit le fichier .env (s'il existe) puis les variables d'environnement.
// process.loadEnvFile existe à partir de Node 20.12 / 21.7.
try { process.loadEnvFile(); } catch (e) { /* pas de fichier .env : on utilise les valeurs par défaut */ }

module.exports = {
  URI: process.env.MONGO_URI || "mongodb://localhost:27017",
  DB_NAME: process.env.MONGO_DB || "social",
  PORT: process.env.PORT || 3000,
  COOKIE_SECURE: process.env.COOKIE_SECURE === "true",
};
