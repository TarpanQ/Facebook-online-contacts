# Facebook-online-contacts
Meta has removed the online contacts right soidebar to replace it by ads.

## Installation

1. Installer l'extension [Tampermonkey](https://www.tampermonkey.net/).
2. Ouvrir `facebook-online-contacts.user.js` en mode « Raw » sur GitHub : Tampermonkey propose l'installation.
3. Recharger https://www.facebook.com/.

## Fonctionnement

- Remonte le bloc « Anniversaires » au-dessus du bloc « Sponsorisé », puis masque ce dernier (option `hideSponsored`).
- Injecte un panneau **Contacts** sous « Anniversaires » et au-dessus de « Sponsorisé » (bouton `+`, ou menu Tampermonkey « Ajouter un contact »). Chaque contact ouvre la conversation Messenger correspondante.
- **Statut en ligne** : le script intercepte les messages de présence que Facebook envoie déjà à la page via la connexion WebSocket de Messenger (topic MQTT `/orca_presence`). Chaque contact affiche une pastille verte (en ligne), jaune (actif il y a moins de 15 min) ou le texte « Actif il y a … ». Les contacts en ligne sont listés en premier. L'identifiant numérique des contacts ajoutés par leur nom de profil est résolu automatiquement.
  - Sans donnée de présence reçue, aucun statut n'est affiché (et non « hors ligne »).
  - Menu Tampermonkey « Diagnostic statut en ligne (copier) » : liste les connexions WebSocket interceptées, les topics MQTT reçus, le nombre de mises à jour de présence et le statut de chaque contact. Le rapport est copié dans le presse-papiers et affiché dans la console.
  - Menu « Mode debug » : active le journal `[FOC]` dans la console (rechargement nécessaire).
- Un `MutationObserver` réapplique les modifications, Facebook étant une application monopage.
