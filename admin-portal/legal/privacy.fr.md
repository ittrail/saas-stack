# Politique de confidentialité

La présente politique explique comment **{{legalName}}** traite les données personnelles lorsque vous utilisez la plateforme **{{brandName}}** (« la Plateforme ») : le compte central avec lequel vous vous connectez, les preuves de consentement que la Plateforme conserve pour vous, et la gestion des abonnements, crédits et licences des applications énumérées à la section 3. Elle est rédigée de manière à satisfaire aux articles 13 et 14 du règlement général sur la protection des données (RGPD).

## 1. Responsable du traitement

{{legalName}}  
{{address}}  
{{#email}}E-mail : [{{email}}](mailto:{{email}})  {{/email}}
{{#phone}}Téléphone : {{phone}}  {{/phone}}

Nos mentions légales complètes se trouvent à l’adresse [{{imprintUrl}}]({{imprintUrl}}). Pour toute question relative à la présente politique et pour exercer vos droits, écrivez à {{#email}}[{{email}}](mailto:{{email}}){{/email}}{{^email}}l’adresse ci-dessus{{/email}}.

## 2. Ce que couvre la présente politique, et ce qu’elle ne couvre pas

La Plateforme est la couche commune à plusieurs applications. La présente politique couvre ce que traite la **Plateforme** : votre compte, la manière dont vous vous connectez, ce à quoi vous avez consenti et ce que vous payez. Ce qu’une **application** fait de vos données en son sein — les contenus que vous y créez, les fonctionnalités que vous utilisez — est décrit dans la politique de confidentialité propre à cette application, vers laquelle l’application renvoie et que la Plateforme vous présente avant votre première utilisation de l’application. Lorsque la même entité juridique exploite les deux, les deux politiques s’appliquent conjointement.

## 3. Les applications

{{#apps}}- **{{name}}**{{#domain}}, [{{domain}}]({{url}}){{/domain}}
{{/apps}}
{{^apps}}- les applications accessibles depuis la page d’accueil de la Plateforme à l’adresse [{{portalUrl}}]({{portalUrl}}).
{{/apps}}

## 4. Ce que nous traitons, pourquoi, et sur quelle base juridique

### 4.1 Votre compte

**Données :** adresse e-mail, prénom et nom, une empreinte (hash) du mot de passe (jamais le mot de passe lui-même), la langue que vous utilisez, le fait que votre adresse e-mail soit vérifiée ou non, les seconds facteurs que vous configurez (le secret d’une application d’authentification ou la clé publique d’une clé d’accès, jamais une clé privée), les fournisseurs d’identité que vous avez liés et l’identifiant qu’ils nous ont transmis, la date d’inscription, et les applications auxquelles vous vous êtes connecté.

**Finalité et base juridique :** créer et gérer le compte que vous avez demandé et vous connecter aux applications — exécution d’un contrat, art. 6.1.b) du RGPD. Les seconds facteurs, la vérification de l’adresse e-mail et l’enregistrement des applications que vous utilisez servent également à la sécurité du compte et de la Plateforme — notre intérêt légitime, art. 6.1.f) du RGPD.

### 4.2 Connexion par l’intermédiaire d’un fournisseur d’identité

Si vous vous connectez par l’intermédiaire d’un fournisseur d’identité externe (par exemple un compte Google ou Microsoft), ce fournisseur nous transmet votre nom, votre adresse e-mail et un identifiant stable, et nous conservons cette liaison afin que vous puissiez vous reconnecter de la même manière. Le fournisseur apprend que vous vous êtes connecté à la Plateforme. Base juridique : exécution d’un contrat, art. 6.1.b) du RGPD — vous avez choisi ce mode de connexion et pouvez supprimer la liaison dans les paramètres de votre compte. Ce que le fournisseur traite lui-même est décrit dans sa propre politique de confidentialité.

### 4.3 Sessions et sécurité

**Données :** identifiants de session, adresse IP et identification du navigateur de chaque session, heure de la dernière activité, et événements de connexion (connexions réussies, tentatives échouées, réinitialisations de mot de passe, déconnexions).

**Finalité et base juridique :** vous maintenir connecté, vous permettre de voir et de fermer vos sessions sur d’autres appareils, détecter et bloquer le bourrage d’identifiants (credential stuffing) et d’autres attaques, et pouvoir enquêter sur un incident de sécurité — notre intérêt légitime à la sécurité de la Plateforme, art. 6.1.f) du RGPD, et notre obligation légale de protéger les données que nous détenons, art. 6.1.c) en liaison avec l’art. 32 du RGPD.

### 4.4 Preuves de consentement

**Données :** les documents (les conditions d’utilisation de la plateforme et les documents de chaque application) que vous avez acceptés ou refusés, leur version, la date, la langue, ainsi que l’adresse IP et l’identification du navigateur à ce moment-là.

**Finalité et base juridique :** pouvoir démontrer qu’un contrat a été conclu aux conditions qui vous ont été présentées et qu’un consentement a été donné ou refusé — notre obligation légale de démontrer le consentement, art. 7.1 du RGPD, et notre intérêt légitime à pouvoir prouver ce qui a été convenu, art. 6.1.f) du RGPD. Ces enregistrements sont conservés aussi longtemps que le compte existe, puis pendant le délai de prescription (section 7).

### 4.5 Abonnements, crédits et licences

**Données :** l’offre de chaque application à laquelle vous avez souscrit, sa période de facturation, ses dates de début, de renouvellement et de fin, le fait qu’elle soit résiliée ou en pause, votre solde de crédits et son historique, les clés de licence qui vous ont été délivrées et leur validité, l’identifiant que le prestataire de paiement vous a attribué, et les factures qui vous ont été émises.

**Finalité et base juridique :** fournir et facturer ce à quoi vous avez souscrit — exécution d’un contrat, art. 6.1.b) du RGPD. Les factures et les enregistrements correspondants sont également conservés afin de satisfaire au droit comptable et fiscal — obligation légale, art. 6.1.c) du RGPD.

### 4.6 Paiement

Le paiement est traité par {{#paymentProvider}}**{{paymentProvider}}**{{/paymentProvider}}{{^paymentProvider}}notre prestataire de services de paiement{{/paymentProvider}}. Les numéros de carte, coordonnées bancaires et autres données d’authentification de paiement sont saisis sur les propres pages du prestataire de paiement et conservés par celui-ci ; **nous ne voyons ni ne conservons jamais votre numéro de carte complet.** Nous recevons du prestataire ce dont nous avons besoin pour savoir qu’un paiement a eu lieu : le montant, la devise, les derniers chiffres et le type du moyen de paiement, le nom et l’adresse de facturation que vous avez saisis, le numéro de TVA éventuellement saisi, et les identifiants attribués par le prestataire au client, à l’abonnement et au paiement.{{#stripe}} Stripe agit en tant que prestataire de services de paiement ; le contrat d’abonnement est conclu avec nous.{{/stripe}}{{#paddle}} Paddle agit en tant que revendeur et vendeur officiel (merchant of record) — le vendeur figurant sur la facture — et est responsable de traitement indépendant pour les données de paiement qu’il traite.{{/paddle}} Base juridique : exécution d’un contrat, art. 6.1.b) du RGPD, et droit comptable et fiscal, art. 6.1.c) du RGPD. La politique de confidentialité du prestataire de paiement décrit ce qu’il traite.

### 4.7 E-mails que nous vous envoyons

**Données :** votre adresse e-mail et votre nom, le message envoyé, la date d’envoi et le fait qu’il ait été distribué ou non.

**Finalité et base juridique :** la Plateforme vous envoie les messages que requièrent le compte et le contrat — vérification de l’adresse e-mail, réinitialisation du mot de passe, et avis relatifs au début, au renouvellement, à la modification, à l’échec de paiement ou à la fin d’un abonnement, aux crédits achetés ainsi qu’aux licences délivrées ou arrivant à expiration. Il s’agit de communications contractuelles et non de publicité ; elles sont envoyées sur le fondement de l’art. 6.1.b) du RGPD. Nous conservons une trace de ce qui a été envoyé afin que le même avis ne soit pas envoyé deux fois et que nous puissions prouver son envoi — intérêt légitime, art. 6.1.f) du RGPD. Nous n’envoyons aucun e-mail de prospection depuis la Plateforme sans un consentement distinct, que vous pouvez retirer à tout moment, art. 6.1.a) du RGPD.

### 4.8 Journaux techniques

**Données :** l’adresse IP, l’adresse demandée, l’heure, l’identification du navigateur et le résultat de chaque requête adressée à la Plateforme, ainsi que les diagnostics d’erreur.

**Finalité et base juridique :** exploiter la Plateforme, détecter et corriger les défaillances, et détecter les abus — intérêt légitime, art. 6.1.f) du RGPD. Les journaux sont conservés pendant une durée courte et déterminée (section 7) et ne sont pas utilisés pour établir des profils.

## 5. Destinataires de vos données

Nous faisons appel à des prestataires qui traitent des données pour notre compte en vertu de contrats conformes à l’art. 28 du RGPD (« sous-traitants »). Ils ne peuvent traiter les données qu’à nos fins et sur nos instructions :

- **Hébergeurs et fournisseurs d’infrastructure** qui exploitent les serveurs, bases de données et réseaux sur lesquels la Plateforme fonctionne.
- **{{#paymentProvider}}{{paymentProvider}}{{/paymentProvider}}{{^paymentProvider}}Notre prestataire de services de paiement{{/paymentProvider}}**, pour les données de paiement visées à la section 4.6{{#paddle}} — en tant que responsable de traitement indépendant, dans son rôle de vendeur officiel{{/paddle}}.
- **Prestataires d’envoi d’e-mails** qui acheminent les messages visés à la section 4.7.
- **Fournisseurs d’identité**, uniquement si vous choisissez de vous connecter par l’un d’eux (section 4.2), et uniquement pour les données que cette connexion requiert ; ils agissent en tant que responsables de traitement indépendants.

Au-delà, nous ne communiquons des données personnelles que lorsque la loi l’exige — à une juridiction ou à une autorité présentant une demande légitime — ou lorsque vous nous l’avez demandé. Nous ne vendons pas de données personnelles et ne les partageons pas avec des annonceurs.

## 6. Transferts en dehors de l’Espace économique européen

Nous exploitons la Plateforme dans l’Espace économique européen. Lorsqu’un prestataire mentionné ci-dessus traite des données en dehors de l’EEE, ou dans un pays ne bénéficiant pas d’une décision d’adéquation de la Commission européenne, le transfert repose sur les clauses contractuelles types de la Commission (art. 46.2.c) du RGPD), complétées si nécessaire par des mesures supplémentaires, ou sur une décision d’adéquation. Vous pouvez nous demander une copie des garanties en place.

## 7. Durée de conservation

- **Données du compte :** aussi longtemps que le compte existe. Lorsque vous supprimez le compte (ou que nous le clôturons), le compte et tout ce qui relève des sections 4.1 à 4.3 sont supprimés dans un délai de 30 jours, sauf si un abonnement ou une facture impose une conservation plus longue.
- **Preuves de consentement :** aussi longtemps que le compte existe, puis pendant 3 ans, délai de prescription général des actions découlant du contrat ; plus longtemps si une réclamation précise est en cours.
- **Abonnements, factures et enregistrements de paiement :** pendant la durée prescrite par le droit comptable et fiscal du lieu de notre siège social — généralement 7 ans à compter de la fin de l’année au cours de laquelle la facture a été émise — et pas au-delà.
- **Enregistrements d’envoi d’e-mails :** 12 mois.
- **Journaux techniques :** 30 jours, sauf si un incident impose de conserver plus longtemps un journal précis.
- **Journaux d’événements de sécurité** (connexions, tentatives échouées) : 90 jours.

## 8. Cookies et stockage local

La Plateforme ne dépose que les cookies nécessaires à son fonctionnement : un cookie de session qui vous maintient connecté, un cookie qui porte l’état d’une connexion en cours afin qu’il ne puisse pas être falsifié, et un cookie qui mémorise la langue et le mode de connexion que vous avez utilisés en dernier. Ils sont strictement nécessaires à un service que vous avez demandé (art. 5.3 de la directive « vie privée et communications électroniques ») et ne requièrent pas de consentement. Nous ne déposons aucun cookie d’analyse, de publicité ou de traçage et ne chargeons aucun script tiers sur les pages de la Plateforme.

## 9. Vos droits

Vous disposez, dans les conditions prévues aux articles 15 à 22 du RGPD, du droit :

- d’**accès** aux données personnelles que nous détenons à votre sujet, et d’en recevoir une copie ;
- de **rectification** des données inexactes ou incomplètes — vous pouvez modifier vous-même la plupart d’entre elles dans les paramètres de votre compte ;
- à l’**effacement** — vous pouvez supprimer vous-même votre compte dans les paramètres de votre compte, à l’adresse [{{accountUrl}}]({{accountUrl}}), ce qui supprime tout, à l’exception de ce que la section 7 nous oblige à conserver ;
- à la **limitation** du traitement, dans les cas prévus par le RGPD ;
- à la **portabilité des données** — vous pouvez télécharger les données de votre compte depuis les paramètres de votre compte, dans un format lisible par machine ;
- d’**opposition** au traitement fondé sur nos intérêts légitimes (art. 21 du RGPD), pour des raisons tenant à votre situation particulière, ainsi que de vous opposer à tout moment à toute prospection directe ;
- de **retirer un consentement** que vous avez donné, avec effet pour l’avenir, sans que cela n’affecte la licéité du traitement effectué avant ce retrait.

Pour exercer un droit, écrivez à {{#email}}[{{email}}](mailto:{{email}}){{/email}}{{^email}}l’adresse indiquée à la section 1{{/email}}. Nous pouvons vous demander de confirmer votre identité — généralement en écrivant depuis l’adresse e-mail associée au compte.

Vous avez également le droit d’**introduire une réclamation auprès d’une autorité de contrôle**, en particulier dans l’État membre de l’UE de votre résidence habituelle, de votre lieu de travail ou du lieu où la violation aurait été commise. L’autorité compétente à notre égard est l’autorité de protection des données de l’État dans lequel se trouve notre siège social (voir les mentions légales).

## 10. Sécurité

Les mots de passe ne sont conservés que sous forme d’empreintes salées. Toute connexion à la Plateforme est chiffrée pendant le transport. Les données d’authentification de paiement n’atteignent jamais nos systèmes. Les secrets que la Plateforme doit conserver — par exemple les identifiants du serveur de messagerie d’une application ou ses clés de signature — sont chiffrés au repos. L’accès aux données de production est réservé aux personnes qui exploitent la Plateforme et fait l’objet d’une journalisation.

## 11. Absence de prise de décision automatisée

Nous ne prenons à votre égard aucune décision fondée exclusivement sur un traitement automatisé produisant des effets juridiques vous concernant ou vous affectant de manière significative de façon similaire (art. 22 du RGPD). Un abonnement suspendu après un échec de paiement est la conséquence d’une règle que vous avez acceptée dans les conditions d’utilisation de la plateforme, et vous pouvez toujours joindre une personne à ce sujet.

## 12. Obligation de fournir des données

Vous n’êtes pas tenu de nous fournir des données. Toutefois, un compte ne peut exister sans adresse e-mail ni moyen de connexion, et une offre payante ne peut être fournie sans les données de paiement visées à la section 4.6 ; ces données sont donc nécessaires pour utiliser la Plateforme et les parties payantes des applications.

## 13. Modifications de la présente politique

Nous modifierons la présente politique lorsque la Plateforme, nos prestataires ou la loi évolueront. La version en vigueur se trouve toujours à l’adresse [{{privacyUrl}}]({{privacyUrl}}). Lorsqu’une modification affecte de manière significative la façon dont nous traitons vos données, nous vous en informons par e-mail ou sur la Plateforme avant son entrée en vigueur.
