// Envoi d'e-mails : Resend, Brevo ou Cloudflare Email Service, selon les variables définies
const APP = "Alliance";
const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));

// « Alliance <noreply@exemple.com> » ou « noreply@exemple.com »
export function parseFrom(s) {
  const m = /^\s*"?(.*?)"?\s*<([^>]+)>\s*$/.exec(String(s || ""));
  return m ? { name: m[1], email: m[2].trim() } : { name: "", email: String(s || "").trim() };
}

export function render({ title, paragraphs, action }) {
  const text = [title, "", ...paragraphs, ...(action ? ["", `${action.label} : ${action.url}`] : []), "", `— ${APP}`].join("\n");
  const html = `<div style="font-family:Georgia,serif;max-width:34rem;margin:0 auto;padding:1.5rem;color:#1e2433;line-height:1.6">
<h2 style="color:#6e1f3a;margin:0 0 1rem">${esc(title)}</h2>${paragraphs.map((p) => `<p>${esc(p)}</p>`).join("")}${action
    ? `<p style="margin:1.5rem 0"><a href="${esc(action.url)}" style="background:#6e1f3a;color:#fff;padding:.7rem 1.3rem;border-radius:4px;text-decoration:none">${esc(action.label)}</a></p>
<p style="font-size:.85rem;color:#56607a">Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :<br>${esc(action.url)}</p>` : ""}
<p style="color:#56607a">${APP}</p></div>`;
  return { html, text };
}

// Renvoie false si aucun fournisseur n'est configuré, lève une erreur si le fournisseur refuse le message
export async function deliver(env, to, subject, html, text) {
  if (!env.MAIL_FROM || !to) return false;
  const f = parseFrom(env.MAIL_FROM), from = f.name ? `${f.name} <${f.email}>` : f.email, json = { "Content-Type": "application/json" };
  let r;
  if (env.RESEND_API_KEY)
    r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { ...json, Authorization: `Bearer ${env.RESEND_API_KEY}` }, body: JSON.stringify({ from, to: [to], subject, html, text }) });
  else if (env.BREVO_API_KEY)
    r = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { ...json, accept: "application/json", "api-key": env.BREVO_API_KEY },
      body: JSON.stringify({ sender: f.name ? { name: f.name, email: f.email } : { email: f.email }, to: [{ email: to }], subject, htmlContent: html, textContent: text }) });
  else if (env.CF_EMAIL_TOKEN && env.CF_ACCOUNT_ID)
    r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/email/sending/send`, { method: "POST", headers: { ...json, Authorization: `Bearer ${env.CF_EMAIL_TOKEN}` },
      body: JSON.stringify({ from: f.name ? { address: f.email, name: f.name } : f.email, to, subject, html, text }) });
  else return false;
  if (!r.ok) throw new Error(`refusé par le fournisseur (${r.status}) : ${(await r.text()).slice(0, 300)}`);
  return true;
}

// Messages envoyés aux membres (sans jamais indiquer le motif d'un refus ou d'un blocage)
export const MAILS = {
  inscription: () => ({ title: "Inscription reçue", paragraphs: ["Merci, votre inscription a bien été enregistrée.", "Notre équipe va vérifier votre acte de naissance et prendre contact avec votre pasteur. Vous serez prévenu(e) par e-mail dès que votre dossier aura été traité."] }),
  verifie: (site) => ({ title: "Votre identité est vérifiée", paragraphs: ["Votre dossier est validé. Vous pouvez maintenant suivre la formation sur le mariage, étape obligatoire avant l’ouverture des rencontres."], action: { label: "Commencer la formation", url: site } }),
  refuse: () => ({ title: "Votre dossier n’a pas pu être validé", paragraphs: ["Nous n’avons pas pu valider votre dossier pour le moment. Contactez l’équipe pour en savoir plus et le corriger."] }),
  formation: (site) => ({ title: "Formation terminée", paragraphs: ["Félicitations, vous avez validé toute la formation. Complétez votre profil pour apparaître dans les recherches et ouvrir les rencontres."], action: { label: "Compléter mon profil", url: site } }),
  bloque: () => ({ title: "Votre compte a été bloqué", paragraphs: ["Votre compte est bloqué et vous ne pouvez plus vous connecter. Contactez l’équipe pour en savoir plus."] }),
  debloque: (site) => ({ title: "Votre compte est débloqué", paragraphs: ["Vous pouvez de nouveau vous connecter."], action: { label: "Me connecter", url: site } }),
  reset: (site, link) => ({ title: "Réinitialisation du mot de passe", paragraphs: ["Vous avez demandé à réinitialiser votre mot de passe. Ce lien est valable 1 heure et ne peut servir qu’une fois.", "Si vous n’êtes pas à l’origine de cette demande, ignorez ce message : votre mot de passe reste inchangé."], action: { label: "Choisir un nouveau mot de passe", url: link } }),
  motdepasse: () => ({ title: "Mot de passe modifié", paragraphs: ["Votre mot de passe vient d’être modifié. Si ce n’est pas vous, contactez l’équipe immédiatement."] }),
  supprime: () => ({ title: "Compte supprimé", paragraphs: ["Votre compte et toutes vos données (profil, photo, acte de naissance, historique) ont été supprimés définitivement."] }),
  supprimeAdmin: () => ({ title: "Compte supprimé", paragraphs: ["Votre compte a été supprimé par l’administration et vos données ont été effacées. Pour toute question, contactez l’équipe."] }),
};
