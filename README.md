# Alliance — rencontres chrétiennes pour le mariage (version Cloudflare)

Application complète : inscription vérifiée (acte de naissance + pasteur), formation obligatoire,
profils et rencontres entre hommes et femmes, espace d'administration avec collaborateurs et droits.
Elle tourne sur **Cloudflare Workers** avec une base **D1**, déployée automatiquement depuis **GitHub**.

## Mise en ligne en 5 étapes

1. **GitHub** : créez un dépôt (privé de préférence) et envoyez-y tout le contenu de ce dossier
   (sur github.com : *Add file → Upload files*, puis glissez les fichiers, sans `node_modules`).
2. **Cloudflare** : *Workers & Pages → Create → Import a repository*, choisissez GitHub puis votre dépôt.
   Laissez *Build command* vide et *Deploy command* sur `npx wrangler deploy`, puis cliquez sur **Deploy**.
3. **Base de données** : la base D1 `alliance-db` est créée et liée automatiquement au premier déploiement.
   *(Si vous préférez la créer vous-même : Storage & databases → D1 → Create `alliance-db`, puis ajoutez son
   identifiant dans `wrangler.jsonc` sous la forme `"database_id": "..."`.)*
4. **Mot de passe administrateur** : Worker `alliance` → *Settings → Variables and Secrets → Add*,
   nom `ADMIN_PASSWORD`, type *Secret*, puis *Deploy*. (Facultatif : `ADMIN_EMAIL`.)
5. Ouvrez l'adresse `https://alliance.<votre-sous-domaine>.workers.dev` et connectez-vous avec le nom
   d'utilisateur `admin` et ce mot de passe.

Ensuite, chaque modification envoyée sur la branche principale de GitHub redéploie le site toute seule.
Le contenu de la formation se modifie dans `content/formation.json`.

## À savoir

- **Fichiers** : l'acte de naissance et la photo sont stockés dans la base D1 (700 Ko maximum chacun).
  Les photos sont réduites automatiquement avant l'envoi ; un PDF doit faire moins de 700 Ko.
  Le plan gratuit de D1 offre environ 500 Mo : prévoir R2 (stockage de fichiers) si les inscriptions montent.
- **Mots de passe** : PBKDF2, 50 000 itérations par défaut pour tenir dans les 10 ms de calcul du plan gratuit.
  Avec le plan Workers Paid, ajoutez la variable `PBKDF2_ITERATIONS` = `100000` (maximum autorisé par Cloudflare).
- **E-mails** : aucun e-mail n'est encore envoyé. Pour « mot de passe oublié », le lien apparaît dans les journaux
  du Worker, et l'administrateur peut générer un lien de 24 h depuis la fiche du membre.
- **Test en local** : `npm install`, copiez `.dev.vars.example` vers `.dev.vars`, puis `npm run dev`
  (la base est simulée sur votre machine).
