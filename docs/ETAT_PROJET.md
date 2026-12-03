# Tëër : état du projet

Relevé du **3 décembre 2026** sur [main, `a3c7687`](https://github.com/ablayed/teer/commit/a3c7687f8cb9097a770f2cfe21ab98a494c2a1f3). Cet index présente l’état et les preuves disponibles. Il ne remplace ni [les règles du projet](../CLAUDE.md), ni les documents de référence, ni une autorisation de fusion, de déploiement ou d’accès à la production.

## Objectif et périmètre

Tëër est un SaaS d’opérations de paiement à la livraison (COD) pour les marchands e-commerce sénégalais : centraliser les commandes, confirmer et suivre les livraisons, puis rapprocher les encaissements. La douleur métier à vérifier auprès des marchands est le coût opérationnel de ces étapes dispersées, pas seulement l’absence d’un tableau de bord. Voir la [spécification produit et technique](TEER_PROJECT_AUDIT_AND_SPEC.md), qui contient aussi des éléments historiques à relire contre le code.

Le produit est une PWA Next.js et Supabase/PostgreSQL. Les rôles owner, manager et agent, la séparation marchand/boutique et le contrôle des écritures dans PostgreSQL structurent le parcours. Les décisions d’architecture et la [sanity locale / règle des deux CI initiales vertes](../CLAUDE.md) restent gouvernées par le document de référence, pas par cet index.

## Preuves disponibles

| Sujet | Vérifié | Limite |
| --- | --- | --- |
| Mise à jour Next.js | [#312 fusionnée](https://github.com/ablayed/teer/pull/312). Le [lockfile](https://github.com/ablayed/teer/blob/a3c7687f8cb9097a770f2cfe21ab98a494c2a1f3/pnpm-lock.yaml) résout 16.4.6. [CI initiale 1](https://github.com/ablayed/teer/actions/runs/43082799577) et [CI initiale 2](https://github.com/ablayed/teer/actions/runs/43084705738) réussies sur le même SHA final de la PR. | Les scénarios HTTP ciblés rapportés dans #312 ont été exécutés en local avec fixtures synthétiques ; ils ne prouvent pas le comportement des fournisseurs ni une mesure authentifiée de production. |
| Isolation et autorisations | [#329 fusionnée](https://github.com/ablayed/teer/pull/329), [CI initiale 1](https://github.com/ablayed/teer/actions/runs/46955796641) et [CI initiale 2](https://github.com/ablayed/teer/actions/runs/46958077647) réussies sur le même SHA final. Sa matrice ciblée rapporte 52 observations, dont 16 autorisations/refus confirmés et 36 résultats indéterminés. | Les 36 cas ne sont pas des protections démontrées. La portée des contrôles locaux reste distincte d’une couverture exhaustive ou d’une attestation de production. |
| Couverture RLS complémentaire | [#332 fusionnée](https://github.com/ablayed/teer/pull/332) ajoute des contrôles des connecteurs et RPC ([CI 1](https://github.com/ablayed/teer/actions/runs/47073640572), [CI 2](https://github.com/ablayed/teer/actions/runs/47154480417)). [#333 fusionnée](https://github.com/ablayed/teer/pull/333) étend les contrôles RPC du tableau de bord ([CI 1](https://github.com/ablayed/teer/actions/runs/47159093348), [CI 2](https://github.com/ablayed/teer/actions/runs/47161252759)). | Couverture synthétique ciblée, pas une qualification exhaustive de la matrice ni une preuve de production. |
| Restauration | [#330 fusionnée](https://github.com/ablayed/teer/pull/330) : le cycle local synthétique inclut le schéma privé et des fixtures actualisées. Voir [périmètre et limites de reprise](security/s1d-2-backup-restore.md). | La PR rapporte un cycle local réussi, pas les droits de la base d’origine, la restauration effective du service Storage ni la capacité de reprise en production. |
| Invitations | [#331 fusionnée](https://github.com/ablayed/teer/pull/331), deux CI initiales réussies ([1](https://github.com/ablayed/teer/actions/runs/47072539423), [2](https://github.com/ablayed/teer/actions/runs/47074491465)) sur le même SHA final. La PR rapporte onze tests navigateur sur le build local. | Correctif intégré à main, pas une attestation de déploiement ni un audit des journaux de l’hébergeur. |
| Distribution et valeur | Le [dossier reviewer](shopify-s2-reviewer-dossier.md) décrit le parcours local. La [checklist Shopify](shopify-publication-checklist.md) distingue le connecteur custom de pilote et la candidature Teer Public en bêta gratuite. | Aucun statut officiel du Partner Dashboard, aucune adoption, rétention, disposition à payer ou amélioration opérationnelle marchande ne sont attestés par ces sources. |

Les références CI ci-dessus portent sur les têtes des PR indiquées. Une CI verte, un commit fusionné, un test local synthétique et un déploiement effectif ne sont pas des preuves interchangeables.

## Prochaines décisions proposées

1. **Avant une bêta marchande :** isoler les cas indéterminés qui touchent le parcours commande → livraison → encaissement. Pour chaque cas prioritaire, consigner un lien vers la preuve, un témoin positif, un refus attendu et le verdict exact. Garder les tests sur données synthétiques dédiées et les seuils existants.
2. **Prêt à publier ?** Faire confirmer, séparément et par le propriétaire, le statut Shopify et des données protégées, la reprise opérationnelle et les éléments de production nécessaires. Ne pas déduire ces preuves de la seule CI.
3. **Valeur pilote :** proposer un petit pilote autorisé avec une mesure de départ et une période définie. Suivre le temps de confirmation et de rapprochement, les écarts de caisse, et les refus/retours sur des cohortes arrivées à maturité. Vérifier l’usage réel et le bénéfice avant d’élargir le périmètre.

Mettre cet index à jour après un changement d’état significatif. Remplacer une réserve par un lien vers une preuve datée et un périmètre explicite, pas par une reformulation plus affirmative.
