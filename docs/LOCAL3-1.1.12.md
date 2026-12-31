# CHK Local 3 — moteur PC 1.1.12

Ce moteur conserve le protocole Android 2, le fichier JSON existant et le mécanisme de mise à jour Windows. Le lanceur Windows reste inchangé.

## Traitement des commandes

- Le serveur réutilise les octets JSON des résultats Android terminés. La première lecture au démarrage prépare cet encodage. Chaque modification conserve une écriture complète du fichier temporaire et un renommage atomique. Un historique volumineux peut donc encore ralentir les disques lents.
- Une commande déjà enregistrée avec le même identifiant et les mêmes arguments, ou un résultat strictement identique, évite une nouvelle écriture. Si une sauvegarde a échoué, une nouvelle tentative reprend cette sauvegarde.
- Avec `Prefer: return=minimal`, le téléphone reçoit un accusé JSON HTTP 200 après enregistrement de son résultat. Les anciens clients conservent la réponse complète. Le résultat reste accessible par `task_get`.
- Une capture demandée via `browser_screenshot` attend jusqu’à 4,5 secondes par défaut et peut renvoyer directement l’image. Avec `wait_ms: 0`, elle renvoie immédiatement la tâche. Si celle-ci est en attente, consulter le même identifiant avec `task_get` pour éviter une seconde capture.
- Le serveur reconnaît les trois listes de fonctions Android prises en charge. Les nouvelles actions d’écriture optionnelles ajoutées à un appareil existant exigent une approbation par tâche. Les fonctions inconnues, doublons et changements de catégorie de lecture sont refusés.

## Mesure et vérification

Les données de durée portent sur l’horloge du serveur. `timing.before_delivery_ms` mesure le temps entre création et attribution de la tâche, y compris une éventuelle approbation. `timing.delivery_to_result_ms` mesure le délai entre attribution et prise en compte du résultat. Il comprend la sauvegarde de l’attribution, le transport et le traitement Android. Il exclut l’écriture finale de la réponse. Aucune de ces valeurs ne mesure à elle seule la latence réseau ou le rendu Android.

Exécuter les contrôles avec Node.js 22 à 24 à la racine du dépôt.

```sh
npm run check
npm test
node validation/verify-packaged-runtime.mjs .
node validation/benchmark-local3.mjs .
```

Pour comparer deux copies locales, lancer `node validation/benchmark-local3.mjs ../ancienne-version .`. Le test crée un dossier temporaire par version, simule 5 000 commandes terminées et mesure cinq cycles de soumission, attribution et résultat. Il ne communique ni avec le téléphone ni avec le serveur personnel. Les temps dépendent du disque, de la machine et de la charge. Il faut une vérification sur le téléphone pour évaluer Google Play Console, la précision des clics et le scintillement.
