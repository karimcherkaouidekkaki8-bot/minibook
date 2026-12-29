# MiniBook — réseau social (projet MongoDB n°9, 4IIR EMSI)

Application web de type Facebook : comptes et connexion, fil d'actualité, profils, abonnements, posts avec photos/vidéos,
likes, commentaires et messagerie privée avec pièces jointes. Tout est stocké dans MongoDB.

**Dépôt :** https://github.com/karimcherkaouidekkaki8-bot/minibook

La version développée et testée avant intégration se trouve sur la branche `feature/ilyas`. Après validation et fusion, utiliser la branche de livraison retenue par l'équipe.

## Technologies et versions

| Outil | Version |
|---|---|
| Node.js | 24.x recommandé (minimum déclaré : 20.19.0) |
| npm | celui fourni avec Node |
| Express | 4.x (version exacte dans `package-lock.json`) |
| Driver MongoDB pour Node (`mongodb`) | 7.x (au moins 7.9.1, version exacte dans `package-lock.json`) |
| MongoDB Server | Community 7.x ou 8.x (vérifier la version installée avec `mongod --version` ou Compass) |
| Interface | HTML + CSS + JavaScript pur (pas de framework) |
| Mots de passe / sessions | module `crypto` de Node (scrypt, jeton de session hashé SHA-256) |
| Photos / vidéos | GridFS (collections `media.files` et `media.chunks`) |

## Installation et lancement

Prérequis : Git, Node.js avec npm et un serveur MongoDB démarré (Compass est facultatif).
Depuis un terminal, pour reproduire la version avant fusion :

```bash
git clone -b feature/ilyas https://github.com/karimcherkaouidekkaki8-bot/minibook.git
cd minibook
npm ci
```

Après fusion, cloner la branche de livraison à la place. `npm ci` installe les versions exactes du fichier de verrouillage ; conserver ce fichier dans Git.

Pour une première installation locale, les paramètres par défaut de `config.js` suffisent.
Si nécessaire, copier `.env.example` en `.env` s'il existe ou créer un fichier `.env` contenant :

```dotenv
MONGO_URI=mongodb://localhost:27017
MONGO_DB=social
PORT=3000
COOKIE_SECURE=false
```

Ne pas écraser un fichier .env existant. Utiliser une base vide distincte (par exemple `minibook_demo`) et un port libre pour une répétition sur un ordinateur qui possède déjà MiniBook.

```bash
npm run setup-db
npm test
npm start
```

Ouvrir http://localhost:3000 (ou le port configuré) et créer un compte. L'import des données de démonstration ci-dessous est facultatif. Ne pas réimporter sur la base de travail.
Sous Windows PowerShell, remplacer `npm` par `npm.cmd` si l'exécution des scripts PowerShell est bloquée.
Arrêter le serveur avec Ctrl+C.

## Configuration MongoDB

**Local (par défaut)** : installez MongoDB Community + Compass, laissez `MONGO_URI=mongodb://localhost:27017` dans `.env`.
Base utilisée : `social`.

**Atlas** : créez un cluster gratuit, un utilisateur de base de données, autorisez votre IP (Network Access), copiez la
chaîne de connexion dans `MONGO_URI` du `.env`. Ne la mettez jamais dans Git.

### Même données que Karim (export / import)

Les données de test sont dans `db-export/*.json` (users, posts, likes, comments, messages). Les mots de passe et les
sessions ne sont pas exportés. Sur une base vide :

```bash
npm run import-db       # importe les collections vides
npm run setup-db        # règles de validation ($jsonSchema) + index
npm run set-passwords   # mot de passe Test1234 pour tous les comptes importés
```

Pour mettre à jour l'export après avoir modifié vos données : `npm run export-db` (ajoutez `-- --with-media` pour inclure
photos/vidéos, fichier lourd non versionné), puis commit des fichiers `db-export/`.

## Structure

| Fichier | Rôle |
|---|---|
| `server.js` | API Express : auth, posts, likes, commentaires, médias GridFS, messagerie |
| `index.html` | Interface (page unique, routage par `#/...`) |
| `config.js` | Lecture de `.env` |
| `setup-db.js` | Validateurs `$jsonSchema`, collections et index |
| `migrate-likes-comments.js` | Ancienne version : déplace likes/commentaires des posts vers leurs collections (inutile sur une base neuve) |
| `set-passwords.js` | Donne un mot de passe aux comptes de test |
| `export-db.js` / `import-db.js` | Export et import JSON de la base |

Collections : `users`, `posts`, `likes`, `comments`, `messages`, `notifications`, `bookmarks`, `sessions`, `blocks`, `reports`, `media.files`, `media.chunks`.

## Fonctionnalités

**Terminé**
- Création de compte, connexion, déconnexion (scrypt, cookie HttpOnly, session TTL 7 jours, limite d'essais)
- Fil d'actualité paginé, profils, suivre / ne plus suivre, suggestions, recherche de personnes
- Posts avec texte, tags, photo ou vidéo (JPG/PNG/GIF/WEBP ≤ 8 Mo, MP4/WEBM ≤ 50 Mo, lecture vidéo par Range)
- Likes et commentaires dans leurs propres collections, avec compteurs dans `posts`
- Messagerie privée avec photos/vidéos, historique paginé, état de lecture et notifications en temps réel par SSE (actualisation HTTP de secours)
- Validation `$jsonSchema`, index (dont TTL sur `sessions`, unique sur `likes`)
- Explore : recherche paginée par texte et hashtag, filtres de média, tri, hashtags cliquables et classement des plus populaires
- Saved : collection personnelle de publications enregistrées, indépendante des likes
- Statistics : compteurs publics, publications par mois, auteurs les plus actifs et publications classées selon leurs interactions
- Modification de la ville et de la biographie du profil connecté ; édition et suppression de ses propres commentaires
- Photo de profil ajoutable, remplaçable et supprimable ; affichage des avatars dans les publications, commentaires, profils et messages
- Modification des publications, notifications privées, liste des abonnés et abonnements, couverture GridFS
- Paramètres du compte, changement du mot de passe et révocation des sessions
- Blocage, signalements et modération réservée aux administrateurs
- Interface responsive personnalisée (clair/sombre, préférence locale, navigation mobile, tableaux statistiques et messagerie)

**Reste à faire / idées**
- Tests de charge et tests de bout en bout dans un navigateur
- Compléter les mesures de performance avec des tests de charge reproductibles
- Supprimer / modifier un message
- Diffusion SSE distribuée pour un éventuel déploiement multi-instance
- Protection CSRF dédiée, vérification d'email, HTTPS (`COOKIE_SECURE=true`)
- Nettoyage des anciens fichiers médias orphelins plus fin, limites de débit sur les routes d'envoi

## Module Explore et statistiques

Routes réservées aux utilisateurs connectés :

| Route GET | Rôle |
|---|---|
| `/api/posts/search?tag=mongodb&page=1` | Publications par hashtag, pagination existante |
| `/api/posts/trending-tags` | Dix hashtags ayant le plus de publications distinctes |
| `/api/stats` | Statistiques publiques, sans accès aux messages privés ni aux sessions |

L'index composé multikey `idx_posts_tags_date` sur `{ tags: 1, createdAt: -1, _id: -1 }` est créé par `setup-db.js` et au démarrage du serveur. Il facilite le filtrage par tag et l'ordre chronologique.

Test local du 28 décembre 2026 sur 65 publications, recherche du tag `mongodb` avec tri décroissant et une limite de 11 :

| Mesure | Avant | Après |
|---|---:|---:|
| Plan | COLLSCAN + SORT | IXSCAN + FETCH + LIMIT |
| Documents examinés | 65 | 11 |
| Documents retournés | 11 | 11 |
| Clés examinées | 0 | 11 |
| Temps mesuré | 2 ms | 10 ms |

La réduction observée du nombre de documents examinés est de 83,1 %. Les temps sont variables sur un jeu de données aussi petit et ne démontrent pas une amélioration de la latence à eux seuls. La page Statistics utilise `$facet`, `$group`, `$dateToString`, `$lookup`, `$sort` et `$project`.

## Modification du profil et des commentaires

| Méthode et route | Rôle |
|---|---|
| `PATCH /api/users/me/profile` | Mise à jour de `city` et `bio` du compte connecté |
| `PATCH /api/posts/:postId/comments/:commentId` | Mise à jour du texte et de `editedAt` d'un commentaire de son auteur |
| `DELETE /api/posts/:postId/comments/:commentId` | Suppression de son propre commentaire et décrément du compteur de la publication |

Les opérations utilisent `$set`, `findOneAndUpdate`, `findOneAndDelete` et `$inc`. Pour les commentaires, le filtre inclut l'identifiant de la publication, du commentaire et de l'utilisateur connecté, ce qui empêche de modifier ou de supprimer le commentaire d'un autre compte. Le champ optionnel `editedAt` est un BSON Date et figure dans le validateur de `comments`. Exécuter `npm run setup-db` après la mise à jour pour actualiser les validateurs.

## Photo de profil avec GridFS

Le document utilisateur contient le champ optionnel `avatarFileId` (ObjectId). Il référence un fichier dans `media.files` ; ses données binaires sont stockées dans `media.chunks`. Pas de fichier image dans Git ni de chaîne Base64 dans le document utilisateur.

- `PUT /api/users/me/avatar` : envoi direct d'une image JPG, PNG ou WEBP (2 Mio maximum, format déclaré et signature vérifiés).
- `DELETE /api/users/me/avatar` : retrait de la référence via `$unset`, puis suppression du fichier GridFS.
- `GET /api/media/:id` : lecture de la photo actuelle par les utilisateurs connectés, sans modifier les règles des messages privés.
- Le changement utilise `findOneAndUpdate` pour récupérer l'ancienne référence et supprimer l'ancien fichier ; le compte est identifié par sa session.
- Les résultats API et les jointures `$lookup` exposent l'identifiant de la photo pour afficher un avatar cohérent. Sans photo personnelle, un portrait de démonstration ou un avatar par défaut est affiché ; l'initiale sert de secours en cas d'erreur de chargement.

Lancer `npm run setup-db` pour actualiser le validateur des utilisateurs. Le contrôle de signature ne remplace pas un décodage complet ou une analyse antivirus. Un nettoyage périodique des fichiers de profil orphelins après une interruption reste à améliorer.

## Interface responsive

Le thème visuel de MiniBook est indépendant de la base de données : variables CSS, mode clair/sombre et préférence dans `localStorage`. Sur petits écrans, la navigation affiche quatre rubriques principales et un menu More ; la messagerie s'adapte à une colonne. Les photos PNG transparentes utilisent une surface opaque et masquent l'initiale après chargement réussi, avec un retour à l'initiale si l'image ne charge pas.

## Avatars de profil et données de démonstration

Le champ optionnel `users.gender` est validé par le schéma MongoDB (`male`, `female`, `unspecified`). Il peut être choisi à l’inscription ou modifié dans le profil. Les anciens comptes restent compatibles. Les vues publiques exposent la clé d’avatar calculée plutôt que la valeur du champ genre elle-même.

Priorité d’affichage : photo personnelle GridFS, portrait fictif de démonstration, avatar par défaut (masculin, féminin ou neutre), initiale de secours en cas d’erreur. Les fichiers WEBP sont des ressources locales générées, sans dépendance à un service externe. Les portraits sont fictifs et identifiés sur la page de profil.

Pour habiller la base locale de démonstration `social`, exécuter d’abord :

```bash
node scripts/seed-demo-avatars.cjs
```

Le script lit les noms du fichier `db-export/users.json`, propose des genres pour les personnages fictifs connus et prévoit des portraits pour environ la moitié des comptes sélectionnés sans photo personnelle. La liste est affichée sans écriture. **Vérifier que les comptes sélectionnés sont fictifs et corriger les propositions dans le script avant validation.** Si le fichier d’export ne correspond pas à la liste des comptes de démonstration, indiquer explicitement leurs noms avec `--users=nom1,nom2`.

Après vérification :

```bash
node scripts/seed-demo-avatars.cjs --apply
```

Si une liste explicite a été utilisée, conserver le même paramètre `--users` pour l’application. La commande ne remplace pas les photos personnelles, les genres déjà renseignés ou les portraits existants ; le choix de retirer un portrait est mémorisé. Elle ne déduit pas le genre des nouveaux comptes. Les modifications restent locales ; le dossier d’export n’est pas réécrit automatiquement.

Lancer `npm run setup-db` avant la première utilisation pour mettre à jour le validateur.

## Compatibilité avec le pilote MongoDB 7

Les nouveaux fichiers GridFS enregistrent leur type MIME dans `metadata.contentType`. La lecture accepte aussi l’ancien champ `contentType` pour préserver les photos et vidéos déjà présentes. Le passage au pilote 7 ne nécessite donc pas de réécriture des fichiers GridFS existants.

## Recherche avancée et publications enregistrées

- `GET /api/posts/search?q=cafe&tag=voyage&media=image&sort=relevance&page=1` : recherche MongoDB `$text` sur le contenu, filtre de hashtag exact normalisé (facultatif), média (`all`, `text`, `image`, `video`), tri (`recent`, `relevance`). Au moins un mot-clé ou hashtag est nécessaire.
- `GET /api/posts/discover` : découverte des publications publiques les plus récentes, mêmes filtres.
- `GET /api/users?q=Sale&page=1` : recherche par nom ou ville, pagination de 20 utilisateurs ; sans paramètre page, l'ancien format tableau reste disponible. Le texte est échappé avant utilisation comme expression régulière.
- `GET /api/saved?page=1` : favoris privés, 10 publications, tri par date d'enregistrement décroissante.
- `PUT /api/posts/:id/saved` et `DELETE /api/posts/:id/saved` : ajouter/retirer un favori, opérations idempotentes, uniquement pour le compte authentifié. Aucun like ni notification n'est créé.
- Chaque publication expose `saved` uniquement pour la session courante. La suppression d'une publication nettoie ses favoris. Les favoris ne stockent aucune copie du texte ou des médias.

L'index `idx_posts_content_text` utilise `default_language: "none"` : recherche par mots, insensible à la casse et aux accents avec l'index texte de version 3, sans racinisation ni autocomplétion. Le score textuel est calculé par MongoDB et les résultats sont départagés par date et identifiant. L'index composé des hashtags reste en place. La collection `bookmarks` possède un validateur JSON et trois index (couple utilisateur/publication unique, utilisateur/date/identifiant, publication). Lancer `npm run setup-db` avant de redémarrer. La pagination par décalage peut se déplacer lorsqu'une publication est ajoutée, supprimée ou enregistrée pendant la navigation. Les écritures inter-collections ne sont pas transactionnelles sur MongoDB standalone.

## Publications modifiables et notifications

- `PATCH /api/posts/:id` : le propriétaire modifie le texte (500 caractères) et les hashtags (5 maximum, normalisés, dédupliqués). Le filtre MongoDB inclut `authorId`. L'opération met à jour `editedAt` sans remplacer le média GridFS, les compteurs ou la date de publication.
- `GET /api/posts/:id` : lien direct vers une publication (route `#/post/:id`).
- Les nouveaux likes, commentaires et abonnements génèrent une notification pour le destinataire, jamais pour soi-même. Les notifications de likes retirés, commentaires supprimés, abonnements annulés et publications supprimées sont nettoyées.
- `GET /api/notifications?before=<id>` : liste privée, pagination par curseur ObjectId (20 éléments), jointure avec les utilisateurs et avatars.
- `GET /api/notifications/unread` : compteur privé ; actualisation côté navigateur par SSE et requêtes HTTP de secours.
- `PATCH /api/notifications/:id/read` : marquer une notification lue (idempotent), uniquement par le destinataire.
- `POST /api/notifications/read-all` : marquer toutes ses notifications lues.

La collection `notifications` utilise un schéma JSON et quatre index : clé d'événement unique, destinataire + identifiant descendant, destinataire + statut de lecture, et identifiant de publication pour le nettoyage. Lancer `npm run setup-db` avant de redémarrer après la mise à jour. Les événements anciens ne sont pas reconstitués. La diffusion temps réel utilise SSE, et non WebSocket. Les actions et les notifications sont écrites séparément (compatible MongoDB standalone) ; une interruption ou une écriture secondaire défaillante peut nécessiter une réconciliation ultérieure. Les erreurs de notification sont journalisées sans faire échouer une interaction déjà enregistrée.

Le flux de publications protège aussi les requêtes de pagination contre les doubles clics, ne fait avancer la page qu'après une réponse réussie et propose de réessayer en cas d'erreur.

## Paramètres du compte et sécurité des sessions

La rubrique **Settings** (roue dentée dans l'en-tête) affiche le nom d'utilisateur, l'email privé, un lien vers le profil public, le thème du navigateur, le changement de mot de passe et les sessions actives. L'email et le nom d'utilisateur sont en lecture seule dans cette version ; aucun mécanisme de vérification d'email ni de récupération par email n'est simulé.

- `GET /api/account/sessions` : compte et liste des sessions actives du compte authentifié (au maximum 20 lignes, session courante en premier), sans identifiant de session, jeton, hash, adresse IP ni historique de navigation.
- `DELETE /api/account/sessions/others` : déconnecte uniquement les autres sessions actives du compte authentifié ; la session courante reste valable. Une nouvelle connexion effectuée après la déconnexion reste possible.
- `PATCH /api/account/password` : JSON `{ currentPassword, newPassword }`. Le serveur exige le mot de passe actuel, valide la longueur (8 à 128 caractères), refuse un mot de passe identique, limite les essais à cinq par compte sur une fenêtre de quinze minutes et calcule un nouveau hash scrypt avec sel aléatoire.
- Une mise à jour conditionnelle atomique de l'utilisateur change le hash et une version opaque des identifiants (`credentialVersion`). Chaque session est associée à la version valable lors de sa création. Toutes les anciennes sessions sont refusées, même si leur suppression physique est retardée ou si une ancienne connexion se termine tardivement. Le cookie courant est effacé ; l'utilisateur doit se reconnecter.
- Les anciennes sessions sans version sont compatibles jusqu'au premier changement de mot de passe. La collection `sessions` est validée par MongoDB ; index unique sur le hash du jeton, index TTL sur l'expiration et index composé `idx_sessions_owner_version_date` sur le propriétaire, la version et la date de création.
- Les préférences de thème restent locales au navigateur. Le limiteur est en mémoire du processus Node, et non partagé entre plusieurs instances ; les sessions expirées et les anciens documents résiduels sont nettoyés par le TTL. Il faut configurer HTTPS et les cookies Secure lors d'un déploiement public. Ce mécanisme n'est pas un audit de sécurité complet.

Exécuter `npm run setup-db` avant le redémarrage pour appliquer le schéma et les index ; aucune migration destructive n'est requise.

## Relations et couverture du profil

Les compteurs Followers et Following sont des liens vers deux listes paginées (20 comptes maximum par requête), avec accès aux profils, au suivi et à la messagerie. `GET /api/users/:id/connections?kind=followers|following&after=<curseur>` utilise un curseur ObjectId, et un index multikey composé `idx_users_followers_cursor` pour les abonnés. Les listes sont visibles seulement aux comptes connectés et ne renvoient ni email ni hash de mot de passe.

Le propriétaire peut ajouter, remplacer ou retirer une couverture JPG, PNG ou WEBP (5 Mo maximum, signature MIME vérifiée). La couverture a une référence `users.coverFileId` séparée de la photo personnelle et un fichier GridFS de type `cover` ; seules les couvertures actuelles sont accessibles aux autres utilisateurs connectés. Les anciens fichiers sont supprimés après remplacement ou retrait. Sans couverture, le dégradé MiniBook est conservé. L'image est recadrée dans le navigateur (sans outil de cadrage manuel dans cette version). Les suggestions sont masquées dans Settings. Exécuter `npm run setup-db` pour le nouveau schéma et l'index.

## Messagerie et notifications en temps réel

Le serveur Express expose `GET /api/events` (Server-Sent Events) derrière le middleware de session. Le cookie HttpOnly authentifie le flux ; aucun identifiant de compte, contenu de message ou notification ne transite par les évènements, seulement une indication `messages` ou `notifications`. Le navigateur relit les API correspondantes. Les sessions révoquées ferment leurs flux ; un heartbeat de 15 secondes revérifie également la session. Huit connexions maximum par compte, 500 au total, et actualisation HTTP de secours toutes les cinq secondes si SSE est indisponible (resynchronisation de sécurité toutes les 30 secondes lorsque connecté). Aucun nouveau package ; cette diffusion est en mémoire et suppose un seul processus Node. Pour plusieurs instances, prévoir un bus d'évènements partagé. En production, désactiver la mise en tampon SSE dans le proxy.

La messagerie affiche les messages lus/non lus (Sent/Read), empêche le double envoi concurrent et permet de charger l'historique par pages de 50. Le curseur `before=<messageId>` est validé dans la conversation concernée, avec tri stable date + ObjectId et index `idx_messages_history`. La lecture ne marque pas un message arrivé après le dernier message récupéré. Le centre de notifications réactualise sa première page automatiquement ; les anciennes pages restent accessibles via Load more. Le mode dégradé et la reconnexion synchronisent les messages récents sans doublon.

## Blocage, signalements et administration

Depuis un profil, **Block** masque les profils, publications, commentaires, médias et conversations entre les deux comptes et retire les deux abonnements éventuels. Les messages et favoris existants ne sont pas supprimés ; ils redeviennent accessibles après déblocage, mais les abonnements ne sont pas restaurés. Les compteurs globaux restent des agrégats de la plateforme. Settings permet de consulter et débloquer ses propres comptes bloqués. Les fichiers protégés et réponses API ne sont pas mis en cache. Les opérations concurrentes déjà en cours au moment du blocage peuvent se terminer.

**Report** permet de signaler une publication ou un profil avec motif et complément facultatif. Un compte ne peut pas signaler son propre contenu ni créer plusieurs signalements identiques. Settings affiche les cinquante derniers signalements du compte, avec leur statut. Les schémas MongoDB et index uniques garantissent la structure et l'unicité des collections `blocks` et `reports`.

Après `npm run setup-db`, un responsable ayant accès au serveur peut attribuer ou retirer le rôle d'administrateur à un compte existant, avec son nom exact :

```bash
node scripts/set-admin.cjs --grant mon_compte
node scripts/set-admin.cjs --revoke mon_compte
```

Vérifier la base configurée avant d'exécuter ces commandes. Les comptes existants sans rôle et les nouveaux inscrits sont membres ordinaires. Aucun formulaire public n'autorise l'élévation de privilèges. La rubrique **Moderation**, visible aux administrateurs, utilise des routes contrôlées côté serveur : file paginée, compteurs par statut, classement sans suite, traitement et retrait de publication (suppression en cascade des interactions, favoris, notifications et média). Les décisions conservent l'identifiant du modérateur et l'horodatage ; la prise en charge conditionnelle limite les conflits entre modérateurs. Les messages privés ne sont pas accessibles par ces routes. Cette version ne suspend pas les comptes et ne comporte pas de recours ; un signalement de profil peut être examiné ou classé sans suite. Le traitement n'est pas transactionnel sur plusieurs collections, et les fichiers déjà téléchargés ne peuvent pas être rappelés.

## Interface adaptative et finitions UX

Le thème clair/sombre est conservé ; les icônes de navigation sont dessinées localement sans bibliothèque externe. En dessous de 800 px, une barre fixe affiche Home, Explore, Notifications, Messages et More. More donne accès aux autres rubriques, au compte et à la modération si le rôle le permet. La messagerie mobile sépare la liste et le fil, avec retour aux conversations. Les liens restent des routes hash et les autorisations restent contrôlées côté serveur.

L'interface initialise un état de chargement, indique les erreurs de connexion, affiche une page de contenu indisponible, ajoute les notifications d'état, améliore la navigation clavier (lien d'évitement, fermeture Escape du menu, focus visible), le compteur de caractères, les libellés d'actions, le titre des pages, et prévient les doubles soumissions d'authentification. Une déconnexion qui échoue n'est plus annoncée comme réussie.

Recette visuelle conseillée : tester les dimensions 360 × 800, 768 × 1024 et 1440 × 900 dans les outils de développement, les deux thèmes, l'accès à chaque rubrique depuis More, le clavier (Tab, Entrée, Escape), le changement de conversation, les erreurs réseau et le chargement des médias. Le test automatisé de livraison HTML vérifie la structure et la syntaxe du script, pas le rendu visuel ni la conformité complète WCAG.

## Tests d'intégration locaux

Avec MongoDB local démarré et les dépendances installées, lancer :

```bash
npm test
```

Le script `tests/integration.cjs` démarre un second serveur sur un port disponible. Il utilise **uniquement** MongoDB local (127.0.0.1:27017) et une base aléatoire `minibook_test_...`, sans lire le fichier `.env` du projet. Il prépare les collections, crée des utilisateurs fictifs, exécute vingt-quatre groupes de tests automatisés (HTML, API et MongoDB), puis arrête ce serveur et supprime uniquement cette base temporaire (même en cas d'échec ordinaire). La base de travail `social` reste intacte. En cas d'arrêt brutal du processus, la base temporaire peut rester présente.

Les vérifications couvrent l'authentification, le profil, les hashtags et leur pagination, les likes et commentaires, les agrégations statistiques, les photos GridFS, la messagerie privée, les index, la validation MongoDB, l'édition des publications, la confidentialité des notifications, les favoris privés, la recherche avancée, la révocation de sessions, le changement de mot de passe, les relations, la gestion des couvertures, SSE, le blocage, les signalements, la modération et la syntaxe JavaScript de l'interface. Elles ne remplacent pas les tests visuels du navigateur ni un audit de sécurité complet.

## Recette de livraison

- Sur une installation indépendante : `npm ci`, puis `npm run setup-db`, `npm test` et `npm start`.
- Vérifier que les 24 groupes de tests passent sur le dernier commit. Mesurer les dépendances installées avec `npm audit` ; un résultat sans vulnérabilité connue ne constitue pas un audit de sécurité complet.
- Avec deux comptes de démonstration, vérifier inscription, connexion, publication avec média, commentaire, recherche, favori, abonnement, notification et réception de message sans rechargement manuel.
- Vérifier le signalement et son traitement avec un compte administrateur de démonstration ; un membre ordinaire ne doit pas accéder aux routes de modération.
- Contrôler l'interface sur mobile et ordinateur, dans les thèmes clair et sombre. Tester la navigation au clavier et les erreurs dans la console avec les extensions de navigateur désactivées.
- Avant la fusion : vérifier `git status --short --branch`, conserver le code et le fichier de verrouillage versionnés, et s'assurer qu'aucun secret ni fichier .env n'est suivi par Git.

La livraison est une application locale de projet académique. Le déploiement public, la récupération de mot de passe par email, les tests de charge, les tests navigateur automatisés complets et un audit de sécurité exhaustif ne sont pas inclus.

## Travailler à plusieurs avec Git

Règle d'or : **personne ne travaille directement sur `main`**. Chacun a sa branche, puis ouvre une Pull Request.

```bash
git checkout main && git pull                 # partir de la dernière version
git checkout -b feature/ma-fonctionnalite     # ma branche (ex. feature/notifications, fix/login-bug)
# ... modifications ...
git add .
git commit -m "Message clair de ce qui a changé"
git push -u origin feature/ma-fonctionnalite  # envoie MA branche sur GitHub
```

Sur GitHub : **Compare & pull request** → l'autre relit → **Merge**. Ensuite chacun fait `git checkout main && git pull`.
Si `main` a avancé pendant que vous travailliez : `git checkout feature/ma-fonctionnalite && git merge main`, résolvez les
conflits éventuels, puis `git push`.

Ne jamais commiter : `.env`, `node_modules/`, mots de passe, chaînes de connexion Atlas.
