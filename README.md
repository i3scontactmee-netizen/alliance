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

## E-mails (facultatif, à brancher quand vous voulez)

Le site envoie : lien de « mot de passe oublié », accusé d'inscription, résultat de la vérification, fin de formation,
blocage / déblocage, mot de passe modifié, suppression de compte. Les e-mails ne donnent jamais le motif d'un refus ou d'un blocage.
Tant que rien n'est configuré, ces messages (et les liens) apparaissent seulement dans les journaux du Worker, et
l'administrateur peut générer un lien de 24 h depuis la fiche du membre.

Pour activer l'envoi, ajoutez dans *Worker → Settings → Variables and Secrets* (puis *Deploy*) :

| Nom | Type | Valeur |
|---|---|---|
| `MAIL_FROM` | Variable | `Alliance <noreply@votredomaine.com>` (adresse d'un domaine vérifié chez le fournisseur) |

… puis **un seul** de ces trois jeux de variables :

- **Resend** : `RESEND_API_KEY` (Secret). Offre gratuite ; il faut vérifier votre domaine (deux enregistrements DNS).
- **Brevo** : `BREVO_API_KEY` (Secret). Offre gratuite ; vous pouvez valider une simple adresse d'expéditeur, mais
  la délivrabilité est meilleure avec un domaine à vous.
- **Cloudflare Email Service** (bêta) : `CF_ACCOUNT_ID` (Variable) et `CF_EMAIL_TOKEN` (Secret, jeton avec la permission
  « Email Sending Write »). Nécessite le plan Workers Paid et un domaine géré par Cloudflare.

Dans tous les cas il faut un nom de domaine à vous pour que les messages arrivent dans la boîte de réception.
Un échec d'envoi n'interrompt jamais l'action du membre ; il est simplement noté dans les journaux (`[E-MAIL] échec`).

## Profil des membres

Le profil guide la rédaction : situation matrimoniale et nombre d'enfants (obligatoires), niveau d'études, ancienneté dans la foi,
ouverture à déménager, tranche d'âge recherchée, et une présentation de 150 caractères minimum avec une aide à la rédaction (« Composer ma présentation »).
Le serveur refuse tout numéro de téléphone, e-mail ou lien dans les textes du profil : les contacts passent par le site.
La tranche d'âge recherchée s'applique dans les deux sens : un profil n'est montré (profil, photo, contact) qu'aux personnes dont l'âge est dans la tranche qu'il recherche.
Les recherches se filtrent par âge, pays, ville, situation, enfants, études, ancienneté dans la foi et ouverture à déménager.

## Compatibilité rhésus

Chaque membre renseigne son groupe sanguin et son facteur rhésus **dès l'inscription** (consentement obligatoire) ; il peut les corriger dans son profil.
Ces informations ne sont **jamais** affichées aux autres membres ; l'administrateur les voit dans la fiche du compte.
Un homme Rh+ et une femme Rh− sont considérés comme incompatibles. La variable `RHESUS_MODE` (*Settings → Variables and Secrets*) règle le comportement :

- `filter` (par défaut) : ces deux profils ne se voient pas dans les recherches, et leurs photos et contacts sont bloqués ;
- `warn` : ils se voient, avec un avertissement « à vérifier avec un médecin » ;
- `off` : aucun contrôle.

Les informations sont déclaratives (aucun justificatif n'est demandé). Un groupe sanguin est une donnée de santé :
elle est supprimée avec le compte.

## À savoir

- **Fichiers** : l'acte de naissance et la photo sont stockés dans la base D1 (700 Ko maximum chacun).
  Les photos sont réduites automatiquement avant l'envoi ; un PDF doit faire moins de 700 Ko.
  Le plan gratuit de D1 offre environ 500 Mo : prévoir R2 (stockage de fichiers) si les inscriptions montent.
- **Mots de passe** : PBKDF2, 50 000 itérations par défaut pour tenir dans les 10 ms de calcul du plan gratuit.
  Avec le plan Workers Paid, ajoutez la variable `PBKDF2_ITERATIONS` = `100000` (maximum autorisé par Cloudflare).
- **Test en local** : `npm install`, copiez `.dev.vars.example` vers `.dev.vars`, puis `npm run dev`
  (la base est simulée sur votre machine).
