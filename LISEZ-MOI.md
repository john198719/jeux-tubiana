# Tubiana Battle (version temps réel)

Jeu de famille : chacun joue sur son téléphone, sans compte. Un petit serveur relie tous les téléphones.
Il n'y a **pas de base de données** : tout reste en mémoire pendant la partie.

## Mettre le jeu en ligne (environ 10 minutes, gratuit)

Il faut un hébergeur qui fait tourner un programme Node. Exemple avec **Render** :

1. Crée un compte gratuit sur **github.com**. Clique sur **New repository**, donne-lui un nom (par exemple `family-neon`), puis clique sur **Create repository**.
2. Sur la page du dépôt, clique sur **uploading an existing file**. Glisse dedans **tout le contenu du dossier décompressé** (`server.js`, `package.json`, `render.yaml` et le dossier `public`). Clique sur **Commit changes**.
3. Crée un compte gratuit sur **render.com** (connexion avec GitHub possible). Clique sur **New +**, puis **Web Service**, et choisis ton dépôt.
4. Réglages à vérifier : *Runtime* = Node, *Build Command* = `npm install`, *Start Command* = `npm start`, *Instance Type* = Free.
5. Dans **Environment**, ajoute la variable `ADMIN_CODE` avec **un mot de passe de ton choix** (c'est ton code administrateur). Clique sur **Create Web Service**.
6. Au bout de quelques minutes, Render te donne une adresse du type `https://family-neon.onrender.com`.

## Liens à utiliser

- **Pour ta famille** : l'adresse telle quelle, par exemple `https://family-neon.onrender.com`
- **Pour toi (administrateur)** : l'adresse suivie de `/?admin=TON_CODE`, par exemple `https://family-neon.onrender.com/?admin=monsecret`

Si tu ne définis pas `ADMIN_CODE`, le code par défaut est `jonathan` (à éviter : tout le monde pourrait le deviner).

## Déroulé d'une partie

1. Chacun ouvre le lien et touche son portrait. On voit en direct qui est connecté et qui a choisi.
2. L'administrateur (toi) clique sur **COMMENCER LA PARTIE**. Tu peux aussi ajouter des robots pour les absents.
3. Étapes : image floue (5 images), les 12 coups (tour à tour, 2 vies), réflexe (5 manches), duel de doigts. À la fin de chaque étape, le dernier est éliminé (écran ÉLIMINÉ). Le dernier survivant gagne.
4. Après la victoire, l'administrateur clique sur **REJOUER**. Les portraits restent choisis.

## À savoir

- Avec l'offre gratuite de Render, le serveur s'endort après environ 15 minutes sans visite. Ouvre le lien 1 à 2 minutes avant de jouer pour le réveiller.
- Si le serveur redémarre pendant une partie, la partie est perdue : on revient simplement au salon.
- Pour tester sur ton ordinateur : installe Node, puis `npm install` et `npm start` dans ce dossier, et ouvre http://localhost:3000.

## Changer de thème rapidement

Dans le salon, fais défiler vers le bas : l'administrateur voit les boutons **MANCHES** et **THÈMES DES QUESTIONS**. Touche un bouton pour l'activer ou le désactiver (au moins un reste toujours actif), puis lance la partie. Les autres joueurs voient la sélection mais ne peuvent pas la changer.

## Mettre à jour le jeu sur Render

Sur GitHub, dans ton dépôt : **Add file → Upload files**, glisse les fichiers modifiés (`server.js` et `public/index.html`), puis **Commit changes**. Render se met à jour tout seul en 2 minutes environ.

## Studio de création (admin)

Dans le salon, appuie sur **🎨 STUDIO DE CRÉATION** (visible seulement pour l'admin).
- **Questions** : écris un thème (le tien apparaît ensuite dans la liste des thèmes), la question, les 4 réponses, et coche la bonne.
- **Photos** : choisis une photo, écris les 4 propositions, coche la bonne. La manche IMAGE FLOUE utilise alors tes photos (5 par manche au maximum).
- Dans le salon, désactive les thèmes du jeu si tu veux jouer uniquement avec tes questions.
- Tes créations sont gardées **dans le navigateur de l'admin** et renvoyées au serveur à chaque connexion. Utilise l'onglet 💾 pour exporter une sauvegarde.
- Si le serveur redémarre, ouvre ton lien admin : tes créations sont renvoyées automatiquement.

## Nouveautés

- **Manches mélangées** : Questions éclair (4 réponses A B C D), Les 12 coups (1 question, 10 propositions, chacun son tour, 2 erreurs = éliminé), Image floue, Réflexe. Elles sont tirées au hasard, sans répéter la même deux fois de suite. L'admin choisit lesquelles sont actives dans le salon.
- **Arrêter la partie** : le bouton ⏹ en haut (admin seulement). Il faut l'appuyer deux fois pour confirmer.
- **Studio → Personnages** : créer un personnage (photo avec zoom/cadrage, nom, couleur néon, phrase d'élimination, phrase de victoire), modifier ou supprimer n'importe quel personnage (même ceux d'origine), et restaurer ceux d'origine. 2 personnages minimum, 10 maximum.
- **Voix** : à l'élimination, une voix dit « t'es nul ! » (ou la phrase du personnage). À la victoire, la phrase de victoire est dite.
- **Chat vocal en direct** : dès que la partie commence, ceux qui jouent peuvent se parler, sans rien maintenir. Chaque joueur a un bouton pour couper son micro (🎙 / 🔇) et un bouton pour couper les voix des autres (🔊 / 🔇). Les autres personnes connectées (qui ne jouent pas) n'entendent rien. L'admin peut désactiver le chat vocal avec le bouton « 🎙 CHAT VOCAL » dans le salon. Le micro demande une connexion **https** : sur Render c'est automatique, mais pas en réseau local (http://192.168…). Si plusieurs joueurs sont dans la même pièce, mieux vaut un casque pour éviter l'écho.
- **Sauvegarde automatique** : les créations (thèmes, questions, photos, personnages) sont aussi écrites dans le dossier `data` du serveur. Sur Render gratuit, ce dossier est effacé à chaque redémarrage : ouvre ton lien admin, tes créations sont alors renvoyées par ton navigateur. Utilise 💾 pour exporter une copie.

## Inviter des proches

Dans le salon, « 📲 INVITER SUR WHATSAPP » ouvre WhatsApp avec un message prêt à envoyer et le lien du jeu. « 🔗 COPIER LE LIEN » copie le lien, et « ↗ PARTAGER… » (sur téléphone) ouvre le partage du système. Le lien partagé ne contient jamais ton code admin.

## Sons

Les sons sont des fichiers dans `public/snd`. Tu peux les remplacer par les tiens en gardant les mêmes noms (ok, ko, go, slam, boom, fan, pop, tick en .mp3).

## Studio : choisir le type de jeu et le thème

Dans chaque thème, trois onglets correspondent aux types de jeu :
- **❓ 4 réponses** : une question avec 4 réponses A B C D (une bonne). Utilisé par « Questions éclair ».
- **🎯 12 coups** : une question avec 6 à 10 propositions. Tu coches les bonnes (au moins 3) et il faut au moins 3 fausses.
- **🖼️ Image floue** : une photo avec 4 propositions (une bonne).

Chaque formulaire a un menu **Thème** pour choisir où ranger ce que tu crées. Dans le salon, coche les thèmes à utiliser : si un thème n'a pas de questions 4 réponses, la manche « Questions éclair » est ignorée automatiquement (idem pour les 12 coups sans liste).

## Nouveautés

- Le nom du joueur est annoncé à chaque tour (voix + bannière à l'écran + petit son).
- Sons de transition et musique d'ambiance pendant la partie (bouton 🔊 pour couper).
- Les questions déjà posées ne reviennent pas tant que toutes celles du thème n'ont pas été vues.
- La manche « Image floue » n'est jouée que si tu as ajouté tes propres photos dans le studio (thème coché dans le salon).

## Image floue : vrais monuments

La manche « Image floue » mélange tes photos du studio et de vraies photos de monuments (Tour Eiffel, Colisée…) récupérées sur Wikipédia au moment de la partie (le serveur doit avoir accès à internet, c'est le cas sur Render). Si internet est indisponible, seules tes photos sont utilisées.

## Image cachée (20 cases)

Une photo (tes photos du studio ou un monument Wikipédia) est cachée derrière 20 cases. À son tour, le joueur ouvre une case puis propose une réponse : à voix haute (c'est toi, l'administrateur, qui valides avec ✔ ou ✘ ; la bonne réponse s'affiche pour toi) ou par écrit (vérifié automatiquement, les petites fautes sont tolérées). Si tu joues toi-même, tu réponds par écrit. Fausse réponse = un ♥ en moins, deux et tu es éliminé.

## Démarrage

Au début de chaque partie, une voix d'annonceur présente « Tubiana Battle » et les joueurs.

## Ajouter plein de photos d'un coup

Studio → un thème → onglet « 🖼️ Image floue » → « Ajouter plusieurs photos (juste les noms) ». Tu choisis toutes tes photos, tu vérifies le nom de chacune, tu enregistres. Les 3 fausses propositions sont générées automatiquement à chaque partie (avec les noms de tes autres photos et des monuments connus).

## Tester l'accès aux photos Wikipédia

Ouvre `https://TON-SITE/photos-test` : « OK » = le serveur peut récupérer des photos de monuments, « ECHEC » = il n'y a que tes photos.

## Les 12 coups (règle actuelle)

Une question, 10 propositions : 9 bonnes et UN seul piège. Chacun son tour choisit une proposition. Celui qui tombe sur le piège est éliminé tout de suite. Si toutes les bonnes sont trouvées, celui dont c'est le tour doit prendre le piège. Dans le studio, une liste doit avoir au moins 3 bonnes propositions et une seule fausse.

## Studio pour tous les joueurs

Chaque joueur a son propre studio (même bouton dans le salon) : il crée ses thèmes, questions, listes 12 coups et photos. Il ne voit et ne modifie que ses créations ; tout le monde peut jouer avec les créations de tous (l'administrateur coche les thèmes dans le salon). Seul l'administrateur gère les personnages et peut supprimer n'importe quelle création.

## Explication avant chaque manche

Avant chaque manche, un écran de présentation de 10 secondes explique les règles (lues à voix haute).

## Dernières nouveautés
- **Base de questions** : plus de 440 questions à 4 réponses (13 thèmes) et 65 listes pour les 12 coups.
- **Studio** : on peut ajouter ses questions dans un thème existant (ex. SPORT) : si seul SPORT est coché, tu auras les questions du jeu + les tiennes.
- **Image cachée** : on parle dans le micro (ou on écrit), on clique VALIDER, le jeu dit tout de suite si c’est bon ou faux. Petit jingle de victoire quand l’image est trouvée.
- **Éliminé** : bouton 🍅 pour lancer des tomates sur la photo.
- **Explication de chaque jeu** : une seule fois par partie, durée adaptée au texte.
- **Questions par étape** : l’administrateur choisit de 5 à 15 dans le salon.
- **Chat vocal** : actif dès le salon pour tous les connectés, puis pendant la partie entre joueurs.
- **Sauvegarde** : sur Render gratuit, le disque du serveur est effacé à chaque redémarrage. Les questions/photos reviennent depuis le navigateur de leur créateur quand il se reconnecte. Les personnages créés ne sont gardés que sur le serveur (pour les garder à coup sûr : disque persistant Render payant, variable DATA_DIR).

## Sauvegarde / restauration (important)
Studio → **💾 TÉLÉCHARGER LA SAUVEGARDE** (admin) : télécharge un fichier `tubiana-battle-sauvegarde.json` avec toutes les questions, listes, photos et personnages.
Si le serveur Render redémarre et que tout est vide : Studio → **📂 RESTAURER UNE SAUVEGARDE** et choisis ce fichier. Pense à télécharger une sauvegarde après chaque grosse création.

## Mettre en ligne (Render)
1. GitHub : dans ton dépôt, remplace/ajoute les fichiers du zip (`server.js`, `package.json`, `package-lock.json`, `render.yaml`, `.gitignore`, `LISEZ-MOI.md`, tout le dossier `public`). Dézippe d’abord, puis « Add file » → « Upload files », glisse tout, « Commit changes ».
2. Render se redéploie tout seul (2-3 min). Variable `ADMIN_CODE` = ton code secret (Environment).
3. Ouvre `https://TON-SITE.onrender.com/photos-test` : doit afficher OK.
4. Admin : `https://TON-SITE.onrender.com/?admin=TON_CODE`. Famille : `https://TON-SITE.onrender.com`.
5. Avant la soirée, ouvre le lien 1 minute plus tôt (le serveur gratuit s’endort).

## Sauvegarde dans le jeu (cloud)
Studio → ☁ SAUVEGARDER / ☁ RESTAURER. Enregistre tout dans la branche `backup` de ton dépôt GitHub (sans redéployer le jeu). Sauvegarde automatique ~45 s après chaque modification, et restauration automatique si le serveur redémarre vide.
Configuration (une fois) : créer un jeton GitHub (Settings → Developer settings → Personal access tokens → Fine-grained → seul le dépôt jeux-tubiana → Contents : Read and write), puis dans Render → Environment : `GITHUB_TOKEN` = le jeton, `GITHUB_REPO` = `john198719/jeux-tubiana`.

## Nouveautés (dernière version)
- Historique des exports/imports avec date et heure : dans le Studio (en bas) ou `/history?code=TON_CODE`.
- Images floue/cachée : les images suivent les thèmes cochés (ex. années 90 = Game Boy, Tamagotchi, Nokia 3310…). Plus de 570 images possibles.
- 625 questions, 132 listes "12 coups".
- Le nom du joueur ne se recopie plus sur un autre personnage ; musique plus basse, voix plus forte.
- Niveau des questions (menu dans le lobby, admin) : Mélange, Facile, Moyen, Difficile, Progressif (facile → difficile pendant l'étape). 236 faciles, 389 moyennes, 144 difficiles.
- Studio : bouton « Générer » (titre + nombre de questions) avec une clé gratuite Google Gemini : variable GEMINI_API_KEY sur Render.
- Sauvegarde cloud : chaque sauvegarde est datée ; « Restaurer » propose la liste et restaure celle choisie (les 25 dernières sont gardées).
- Présentation des joueurs au début : écran « VS » plein écran (2 = gauche/droite, 3 = colonnes, 4 et plus = lignes avec un VS chacune).
- Volume : l'admin règle la musique et la voix pour tout le monde (curseurs dans le lobby, et bouton 🔊 en bas à gauche pendant la partie).

## Chef de partie (jouer sans l'administrateur)
- Dans le salon, un joueur coche **« Je suis le chef de cette partie »** : le premier qui coche devient chef (un seul à la fois, les autres voient son nom).
- Le chef peut tout faire comme l'admin (thèmes, manches, niveau, nombre de questions, volume, robots, lancer, arrêter, rejouer) **sauf** gérer les personnages et supprimer les créations des autres.
- L'administrateur (avec son code) voit la partie en cours. Bouton **👑 PRENDRE LA MAIN** (salon ou en haut pendant la partie) : le chef perd ses droits immédiatement et personne ne peut le redevenir. **RENDRE LA MAIN AUX JOUEURS** les réactive. Si l'admin se déconnecte, la main est rendue automatiquement.
- Si le chef quitte (plus connecté), un autre joueur peut cocher à sa place.

## Images floues / cachées : toujours aléatoires
- Si le serveur ne peut pas joindre Wikipédia (`/photos-test` affiche ECHEC et la cause), ce sont maintenant les **navigateurs des joueurs connectés** qui retrouvent les adresses des photos (Wikipédia est accessible depuis leurs téléphones). Les 536 sujets restent donc utilisables, tirés au hasard sans répétition.
- Les 6 photos intégrées (café, chat, fleur, fusée, raton, temple) ne servent plus qu'en tout dernier recours.

## 🎤 Manche « Imite le son » et crédits sonores
- Chacun entend un vrai son (lion, vache, coq, rire de bébé…), puis a un décompte 3‑2‑1 pour le reproduire avec sa voix (3 s). Pendant ce temps personne n'entend les autres. Ensuite chaque joueur « marche » jusqu'au micro et sa voix est rejouée à tous, avec un score /100 (hauteur de la voix + rythme + forme du son). Les enregistrements ne sont pas gardés. Il faut autoriser le micro.
- Sons d'animaux et de la vie : ESC‑50 (Karol Piczak, Freesound, CC BY‑NC 3.0, usage privé) ; lion, éléphant, singe, ours, cheval, canard, chouette, poussin : Wikimedia Commons / SoundBible / freesoundslibrary (CC BY, domaine public).
- Cris de créatures (loup, cri, monstre, rot) : « 80 CC0 Creature SFX » de Rubberduck (OpenGameArt, CC0).
- Bruitages du jeu : packs CC0 de Kenney (Interface, Impact, Digital, Sci‑fi, Music Jingles), GUI Sound Effects de Lokif et Rubberduck (OpenGameArt, CC0).

- Sons d’interface (changement de joueur, « à toi », VS, bulle) : SFX Kit by Wyzowl (CC0, github.com/wyzowl/sfx-kit). Huée de l’élimination (`v_boo.mp3`) : synthétisée pour ce projet. Pour la remplacer par une vraie foule, garde le nom `v_boo.mp3`.

## 🔊 Volumes par défaut, grisage et création de tous les jeux
- **Volumes** : au démarrage, musique **10 %** et voix **150 %** (toujours modifiables dans le salon ou avec le bouton 🔊 en jeu). 10 % est le niveau de référence : les effets et la musique de fond y sont à un niveau discret.
- **Grisage** : dans le salon, un thème est grisé quand aucune manche cochée ne peut l’utiliser (ex. aucune photo pour l’image floue), et une manche est grisée quand aucun thème coché ne lui convient. Dans le Studio, quand on crée un contenu, les thèmes qui n’ont pas encore de contenu pour ce jeu sont grisés (on peut quand même y créer).
- **Studio** : on peut créer tous les jeux : 4 réponses, 12 coups, image floue, image cachée, l’intrus (formulaire complet ou IA), dessine-moi, et **imite le son** (enregistre ta voix ou choisis un fichier, 5 s maximum).
- **Ajouter un futur jeu** : une ligne dans `RDEF`/`RFN` et `RSUP` (serveur, `server.js`) et une entrée dans `GAMES` (Studio, `index.html`). Les cartes, onglets, grisages et thèmes suivent automatiquement.

## Manche GRIMACES 🤪

- À cocher dans le salon (« 🤪 GRIMACES (caméra) »). Il faut au moins 1 joueur humain et 2 joueurs vivants.
- Une grimace s'affiche (150 combinaisons dessinées : yeux × bouche, tirées sans répétition tant qu'elles ne sont pas toutes passées, même d'une partie à l'autre tant que le serveur ne redémarre pas).
- Chacun, sur son téléphone : « Tu es prêt ? 3, 2, 1 » puis photo automatique (caméra avant). Si la caméra est refusée, un bouton propose de prendre la photo avec l'appareil.
- Les photos s'affichent côte à côte, puis chacun vote (pas pour soi) pour la plus ressemblante. Le moins voté est éliminé ; égalité = tirage au sort ; sans photo = dernier.
- Les photos ne sont gardées qu'en mémoire pendant la manche (jamais enregistrées ni sauvegardées).
- Pour ajouter une grimace : `GR_EYES` / `GR_MOUTH` dans server.js et `faceSvg()` dans index.html.

### Grimaces dans le Studio

Studio → carte « 🤪 GRIMACES » : nom + photo (caméra du téléphone ou fichier). Elle sert de modèle dans la manche Grimaces, tirée une fois sur deux avec les 150 grimaces dessinées tant qu'il en reste d'inédites. Limite : 60 photos, sauvegardées comme les autres créations (export, sauvegarde GitHub).
