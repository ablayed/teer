# Session A — compléments A6 / A7 (étape 68)

## A6 — Realtime

- **Configuration locale déclarée :** Realtime est activé dans `supabase/config.toml:22`. Cette ligne décrit la stack locale de développement, pas le projet hébergé.
- **Publications :** aucune déclaration `CREATE PUBLICATION` ni modification de publication n'est présente dans `supabase/migrations/` à la date de cette revue. Une inspection antérieure de la base locale synthétique a relevé zéro table dans `supabase_realtime`; ce résultat est local et ne prouve pas l'état hébergé.
- **Usage applicatif :** recherche syntaxique dans `app/`, `lib/`, `tests/` et `supabase/` : aucun abonnement `.channel()`, événement `postgres_changes`, Broadcast ou Presence n'est utilisé par le code applicatif. Ces fonctions sont donc **NOT APPLICABLE à l'usage actuel de l'application**, avec cette portée seulement.
- **Permissions locales déjà observées :** `realtime.messages` avait RLS activée, `FORCE ROW LEVEL SECURITY` désactivé, aucun policy row-level et grants SELECT présents pour `anon` et `authenticated`. Les grants seuls ne confèrent pas d'accès aux lignes sans policy. Ce constat ne démontre pas le comportement de tous les modes Realtime, notamment les canaux publics Broadcast.
- **État hébergé : PENDING.** Aucun accès en lecture au catalogue/configuration Realtime du projet de production n'a été utilisé ici. La revue n'assimile pas la configuration locale à la configuration effective en production.

## A7 — Sessions et révocation

| Événement | Portée de la preuve | Résultat et limites |
|---|---|---|
| Retrait des droits métier | `tests/rls/session-a7-revocation.rls.test.ts:35-36`, suite RLS locale | L'ancien JWT est présenté après changement d'appartenance/rôle ; les policies consultent l'appartenance métier. N'implique pas la révocation Auth du JWT. |
| Réinitialisation du mot de passe | `tests/rls/pwd-reset-recovery-flow.rls.test.ts:264-279` | Dans la stack locale synthétique, les anciens access tokens retournent 403 et les anciens refresh tokens ne sont plus échangeables. Ceci établit le comportement testé après reset, pas après une simple déconnexion ni pour la configuration de production. |
| Expiration naturelle du JWT | Aucun essai d'attente jusqu'à expiration dans ce lot | **PENDING** ; distinct d'une révocation de session. `supabase/config.toml:44` déclare localement `jwt_expiry = 3600`; ce paramètre local ne prouve ni l'expiration runtime ni la valeur en production. |

Les notions de contrôle d'accès métier, d'expiration cryptographique et d'invalidation des sessions Supabase Auth restent séparées dans les verdicts.
