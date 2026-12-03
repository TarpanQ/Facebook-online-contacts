# Facebook-online-contacts
Meta has removed the online contacts right soidebar to replace it by ads.

## Installation

1. Installer l'extension [Tampermonkey](https://www.tampermonkey.net/).
2. Ouvrir `facebook-online-contacts.user.js` en mode « Raw » sur GitHub : Tampermonkey propose l'installation.
3. Recharger https://www.facebook.com/.

## Fonctionnement

- Masque le bloc « Sponsorisé » de la colonne de droite.
- Injecte en haut de cette colonne un panneau **Contacts** (bouton `+`, ou menu Tampermonkey « Ajouter un contact »). Chaque contact ouvre la conversation Messenger correspondante.
- Un `MutationObserver` réapplique les modifications, Facebook étant une application monopage.
