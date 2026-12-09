<p align="center"><img src="docs/icone.png" width="128" alt=""></p>

# Miroir Téléphone

Petit panneau macOS pour **afficher, capturer et filmer l'écran d'un Android et d'un iPhone** branchés en USB, sans rien installer sur les téléphones. Pratique pour la recette mobile et les rapports d'anomalie.

<p align="center"><img src="docs/apercu.png" width="380" alt="Aperçu du panneau"></p>

| | Android | iPhone |
|---|---|---|
| Miroir | [scrcpy](https://github.com/Genymobile/scrcpy) | `ioscap` (capture native macOS, sans QuickTime) |
| Capture (PNG) | `adb screencap` | `ioscap shot` |
| Vidéo | `scrcpy --record` (MP4) | `ioscap record` (MOV, image + son de l'iPhone) |

## Fonctionnalités

- Détection automatique au branchement : le miroir s'ouvre tout seul.
- **Pilotage complet** : clavier et souris du Mac contrôlent le téléphone dans la fenêtre du miroir.
- **Qualité réglable** (Standard / Haute / Max) : définition, débit et images par seconde, pour le miroir comme pour les vidéos.
- **Plein écran** en un clic (`⌘F` dans le miroir pour en sortir).
- **Sans fil** : un clic passe le téléphone en Wi-Fi, puis le câble peut être débranché. L'adresse est mémorisée et la reconnexion est automatique. Un nouveau clic revient à l'USB.
- **Envoi de fichiers** : un APK est installé, les autres fichiers vont dans *Téléchargements*. Le glisser-déposer sur la fenêtre du miroir fait la même chose.
- **Partage sur le réseau local** : copie la commande `scrcpy --tcpip=IP:5555` pour qu'un collègue voie et pilote le téléphone. Le téléphone demande d'autoriser chaque nouveau poste.
- Bouton **Miroir** sur chaque appareil : ramène la vue au premier plan, ou la rouvre si elle a été fermée, réduite ou s'est figée. Un miroir Android resté sans fenêtre est relancé automatiquement.
- **Voix du Mac dans les vidéos Android** : pour commenter un bug à voix haute pendant que tu filmes le téléphone. Paramètres → **Son des vidéos** → menu **Micro du Mac** (Désactivé, ou l'un des micros détectés ; par défaut « Micro MacBook Pro »). Valable pour les vidéos Android et iPhone. Pendant la vidéo, `micrec` (petit enregistreur natif fourni avec l'app, sans perte d'échantillons) enregistre le micro en parallèle de scrcpy ; le bouton Vidéo affiche 🎙 à côté du chronomètre. À l'arrêt, **⏳ Ajout du son…** : la voix est recalée d'après le décalage mesuré entre les deux démarrages, remontée automatiquement à un volume confortable (gain mesuré, avec limiteur), puis **un seul fichier** `Android_<date>.mp4` est déposé dans le dossier de sortie (la vidéo n'est pas ré-encodée). La vidéo ne contient que ta voix, pas le son du téléphone : scrcpy 5.0.1 plante par intermittence quand il enregistre aussi l'audio du téléphone. `ffmpeg` (`brew install ffmpeg`) assemble la voix et la vidéo.
- Captures et vidéos horodatées (`Android_2026-11-16_10-24-08.png`, `iPhone_….mov`), avec un son à l'enregistrement.
- Chronomètre et bouton rouge pendant une vidéo ; une vidéo Android est finalisée proprement si le téléphone est débranché.
- Dossier de sortie au choix (Bureau par défaut), mémorisé.
- Fenêtre flottante (épingle) pour rester au-dessus du miroir ; position mémorisée.
- Raccourcis : `⌘5` miroir Android, `⌘6` miroir iPhone, `⌘1` capture Android, `⌘2` vidéo Android, `⌘3` capture iPhone, `⌘4` vidéo iPhone, `⌘O` ouvrir le dossier, `⌘Q` quitter.
- Clair / sombre automatique.

## Installation

```sh
brew install scrcpy ffmpeg   # scrcpy fournit aussi adb ; ffmpeg ajoute la voix aux vidéos
git clone https://github.com/JulienElasriQA/miroir-telephone.git
cd miroir-telephone
./build.sh --install         # crée /Applications/Miroir Téléphone.app
```

Ensuite, lancez **Miroir Téléphone** depuis Spotlight, le Launchpad ou le Dock.

### Premier lancement

- **Android** : activez le débogage USB (Options pour les développeurs) et acceptez l'empreinte du Mac sur le téléphone.
- **iPhone** : déverrouille-le, touche « Faire confiance à cet ordinateur » et garde l'écran allumé. Il est détecté et sélectionné automatiquement, sans réglage. Au premier usage, macOS demande d'autoriser **Miroir Téléphone** à utiliser la **Caméra** (Réglages Système → Confidentialité et sécurité → Caméra). Un iPhone verrouillé n'envoie aucune image : mets **Verrouillage automatique = Jamais** (Réglages → Luminosité et affichage) pendant tes sessions.
- **Micro (vidéos Android)** : à la première vidéo avec micro, macOS demande d'autoriser **Miroir Téléphone** à utiliser le micro. Si tu as refusé : Réglages Système → Confidentialité et sécurité → **Micro** → active « Miroir Téléphone » (la vidéo se fait sans micro tant que ce n'est pas fait).
- Le Mac ne se met pas en veille (écran et système) tant qu'un téléphone est branché ; l'écran Android reste allumé pendant le miroir et les vidéos (branché en USB).

## Fonctionnement

L'app est un script [JXA](https://developer.apple.com/library/archive/releasenotes/InterapplicationCommunication/RN-JavaScriptForAutomation/) (`src/miroir.js`) qui construit une interface Cocoa native. `build.sh` l'emballe dans un bundle `.app` avec une icône générée par `scripts/make-icon.js`. Il n'y a ni dépendance npm ni Xcode.

- Lancer sans bundle : `osascript -l JavaScript src/miroir.js`
- Vérifier le rendu sans écran : `MIROIR_SNAPSHOT=/tmp/ui.png osascript -l JavaScript src/miroir.js`. Variante : `MIROIR_SNAPSHOT_SETTINGS=1` (fenêtre Paramètres).
- Journaux : `~/Library/Logs/MiroirTelephone.log` (app) et `~/Library/Logs/MiroirTelephone-scrcpy.log` (scrcpy)

## Windows / Linux — ⚠️ expérimental

Le dossier [`portable/`](portable/) contient un portage en Python (customtkinter). Les exécutables sont dans les [Releases](../../releases), marqués *pre-release*. Ce portage est testé automatiquement par GitHub Actions sur Windows et Ubuntu (interface, installation de scrcpy, exécutable), mais **pas encore avec un vrai téléphone**.

| | Windows / Linux |
|---|---|
| Android | miroir piloté au clavier et à la souris, capture PNG, vidéo MP4, qualité réglable, plein écran, sans fil, envoi de fichiers, partage sur le réseau local |
| iPhone | recopie AirPlay seulement, via [UxPlay](https://github.com/FDH2/UxPlay) s'il est installé ; ni capture ni vidéo |
| Droits admin | aucun dans la plupart des cas (voir ci-dessous) |

**Sans admin :**
- Si scrcpy est absent, le bouton **Installer** télécharge la version officielle (adb compris) dans `%LOCALAPPDATA%\MiroirTelephone` ou `~/.local/share/miroir-telephone`, et vérifie sa somme SHA-256.
- `install-windows.ps1` (Menu Démarrer et Bureau) et `install-linux.sh` (menu des applications) n'installent que pour l'utilisateur courant.
- Pour lancer depuis les sources : `pip install --user -r portable/requirements.txt && python portable/miroir.py`. Sous Linux, tkinter est requis (`python3-tk`).

**Avec admin, seulement si nécessaire :**
- Linux, si la carte indique « Accès USB refusé » (règle udev, une seule fois) :
  ```sh
  echo 'SUBSYSTEM=="usb", ATTR{idVendor}=="04e8", MODE="0660", TAG+="uaccess"' | sudo tee /etc/udev/rules.d/51-android.rules
  sudo udevadm control --reload-rules && sudo udevadm trigger
  ```
  `04e8` correspond à Samsung : remplacez-le par l'identifiant constructeur affiché par `lsusb`. Beaucoup de distributions fournissent déjà ces règles (paquet `android-sdk-platform-tools-common` ou `android-udev-rules`).
- Windows, si le téléphone n'apparaît pas : installez le pilote USB du constructeur (par exemple *Samsung USB Driver*).

**Différences avec la version macOS :**
- Sous Windows, la vidéo s'enregistre depuis la fenêtre du miroir, renommée « Android - enregistrement ». Arrêter la vidéo ferme cette fenêtre, ce qui finalise le MP4, puis le miroir normal revient.
- Sous Linux, le bouton Miroir ramène la fenêtre au premier plan si `wmctrl` ou `xdotool` est présent. Sinon, il relance le miroir.
- Les binaires scrcpy officiels n'existent pas pour Linux ARM : installez scrcpy avec votre distribution.

## Correspondance avec Vysor Pro

| Vysor Pro | Miroir Téléphone |
|---|---|
| Miroir et contrôle | ✓ (scrcpy) |
| Captures | ✓ (vidéo en plus) |
| Miroir haute qualité | ✓ Standard / Haute / Max |
| Plein écran | ✓ |
| Sans fil | ✓ adb Wi-Fi, reconnexion automatique |
| Glisser-déposer de fichiers | ✓ sur le miroir, et bouton « Envoyer » |
| Vysor Share (lien Internet) | partiel : réseau local uniquement. Un partage par lien demanderait un serveur relais et ouvrirait un accès adb distant, ce qui pose un sujet de sécurité |
| Contrôle de l'iPhone | ✗ : Apple ne le permet pas sans jailbreak. Affichage seul |

**Sécurité du mode sans fil :** adb écoute sur le port 5555 du réseau Wi-Fi. Chaque nouvel ordinateur doit être autorisé sur le téléphone, mais ce mode est à éviter sur un réseau public. Pour le couper, recliquez sur le bouton ou redémarrez le téléphone.

## Limites connues

- Le recalage voix / vidéo Android est mesuré à environ 0,1 s près (instants de création des fichiers par scrcpy et `micrec`). Pour l'iPhone, la voix du Mac est aussi enregistrée avec `micrec` et fusionnée dans la vidéo (fichier `iPhone_<date>.mp4`), recalée sur le démarrage de la capture ; le son propre de l'iPhone n'est pas gardé.
- La vidéo iPhone est écrite d'abord dans `~/Library/Caches/MiroirTelephone/ios/` (sans perte), puis copiée dans le dossier de sortie. Le démarrage de la capture iPhone prend quelques secondes.
- Un seul appareil Android est géré à la fois (le premier listé par `adb devices`).
