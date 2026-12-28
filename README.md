# DualCast Translate

Traduction simultanée face-à-face sur **un seul smartphone** posé entre deux personnes.
Le micro du téléphone capte la voix ; la traduction est restituée dans des écouteurs Bluetooth partagés :
**langue A → écouteur gauche (pan −1.0)**, **langue B → écouteur droit (pan +1.0)**.

```
 Appui sur la zone A ou B (un appui pour parler, un appui pour finir)
        │  langue source = zone pressée
        ▼
 Micro (PCM16 16 kHz) ─▶ Deepgram Nova-2 (WebSocket) ─▶ DeepL ─▶ ElevenLabs Turbo v2.5 (pcm_24000)
                                                                     │
                       AudioBufferSource ▶ StereoPanner(±1) ▶ sortie Bluetooth A2DP
```

## Interface en français, anglais et chinois

Trois drapeaux (🇫🇷 🇬🇧 🇨🇳) en haut des commandes de l'écran principal, et en haut des Réglages, changent la langue de l'application d'un seul toucher ; le choix est mémorisé. Sans choix, l'application suit la langue du téléphone (chinois ou anglais si le téléphone est réglé ainsi, français sinon).

Technique : le texte français de l'application sert de clé (`t('Réglages')`, dossier `src/i18n`) ; le catalogue `src/i18n/catalog.js` donne la version anglaise et chinoise, et un texte absent du catalogue reste en français. Le composant `Text` de `src/i18n/Text.js` traduit les textes fixes tout seul ; les textes avec une variable utilisent des `{marqueurs}` (`t('{n} s enregistrées', { n: 3 })`). Un test vérifie que chaque entrée a ses deux traductions et les mêmes marqueurs. Restent en français : le journal de diagnostic, les messages détaillés des tests de clés, les alertes envoyées par les services (mise en garde Mistral, par exemple) et les consignes données aux modèles pour rédiger les comptes rendus.

## Arborescence

```
App.js                              écran racine, câblage engine ⇄ UI
app.json                            permissions micro, plugin audio, bundle ids
.env.example                        modèle des clés (copier vers .env)
src/
  config/env.js                     lecture + validation des variables EXPO_PUBLIC_*
  config/languages.js               codes Deepgram / DeepL / ElevenLabs par langue, PAN A/B
  services/
    AudioRoutingService.js          lecture panoramique dur (react-native-audio-api)
    TranslationEngine.js            orchestration STT → NMT → TTS (state machine, annulation)
    LiveTranslationEngine.js        stratégie « OpenAI live » : parole → parole dans un seul service
    live/OpenAiLiveSession.js       WebSocket gpt-realtime-translate (une session par sens de traduction)
    createEngine.js                 injection des vrais services
    MicrophoneStreamer.js           micro → chunks PCM16
    stt/DeepgramSession.js          1 énoncé = 1 session WebSocket Nova-2
    translate/DeepLClient.js
    tts/ElevenLabsClient.js
  components/SplitScreen.js         deux zones tactiles (appui simple)
  utils/pcm.js                      conversions PCM (pures, testées)
tests/                              node --test (pipeline avec faux services)
```

## Dépendances

| Paquet | Rôle |
|---|---|
| `expo` ~57, `react-native` 0.86 | base |
| `react-native-audio-api` + `react-native-worklets` | **seule** brique qui donne `StereoPannerNode` + capture micro PCM en RN |
| `expo-dev-client` | requis : modules natifs → **Expo Go ne fonctionne pas** |
| `expo-build-properties`, `expo-haptics`, `expo-keep-awake`, `expo-status-bar` | support |

`expo-av`, `expo-audio` et `react-native-track-player` n'offrent **aucun contrôle de pan** ; ils ne conviennent pas.

## Démarrer

```bash
npm install
cp .env.example .env        # puis renseigner les clés
npx expo run:ios            # ou run:android  (build dev client natif, 1re fois ~ quelques minutes)
npx expo start --dev-client # ensuite, juste Metro
npm test
```

## Tester sur son téléphone, sans ordinateur (Android)

1. Télécharger le dernier APK depuis la version GitHub **`latest-apk`** (liens fixes, toujours le dernier build) :
   - https://github.com/solutionspelichet/live-translator/releases/download/latest-apk/DualCast-Translate.apk
   - ou, si le navigateur du téléphone reste bloqué sur « finalisation » d'un .apk :
     https://github.com/solutionspelichet/live-translator/releases/download/latest-apk/DualCast-Translate.zip
     (à dézipper avec l'app Fichiers).
2. Ouvrir `DualCast-Translate.apk`, autoriser « sources inconnues ». Une mise à jour s'installe **par-dessus** l'ancienne version :
   clés et réglages sont conservés.
3. Au 1er lancement, saisir les clés API dans l'app (⚙︎ ; elles restent dans le stockage sécurisé du téléphone).
   Le bouton ⚙︎ au centre de l'écran rouvre cette page.

Pour lancer un nouveau build : GitHub → onglet **Actions** → **Build Android APK** → **Run workflow** (branche
`claude/dualcast-translate-mobile-2jcupa`), ~10-15 min. Les tests unitaires passent d'abord ; s'ils échouent, rien n'est publié.

Le build ne contient aucune clé : les clés se saisissent **uniquement dans l'app**. Le dépôt étant public, ses artefacts le sont aussi.
(Alternative avec ordinateur : `npx eas-cli build --profile development --platform android`.)

## Gestion des clés

Les APK et la version web publiés ne contiennent **aucune clé** : elles se saisissent dans l'app (⚙︎) et restent sur l'appareil.
Le fichier `.env` ci-dessous ne sert qu'au développement local.

- `.env` est dans `.gitignore` ; seul `.env.example` (sans valeurs) est versionné.
- Expo n'injecte que les variables préfixées `EXPO_PUBLIC_` et uniquement via `process.env.EXPO_PUBLIC_X` (accès statique).
  Après modification : `npx expo start -c`.
- ⚠️ **Tout `EXPO_PUBLIC_*` est lisible dans le bundle de l'app.** OK pour un prototype perso. Pour une app distribuée :
  mettre un petit proxy (Cloudflare Worker, etc.) qui détient les clés, et pointer
  `EXPO_PUBLIC_DEEPL_BASE_URL`, `EXPO_PUBLIC_DEEPGRAM_WS_URL`, `EXPO_PUBLIC_ELEVENLABS_BASE_URL` dessus
  (idéalement Deepgram via clés temporaires). Pour EAS Build : `eas env:create` plutôt qu'un `.env` committé.

## Langues (32)

Français, English, Español, Deutsch, Italiano, Português (Brasil), Nederlands, Polski, Русский, Українська, Türkçe, Svenska,
Dansk, Norsk, Suomi, Ελληνικά, Čeština, Slovenčina, Magyar, Română, Български, 日本語, 한국어, 中文 (mandarin), हिन्दी,
Bahasa Indonesia, Bahasa Melayu, Tiếng Việt, et l'arabe : العربية (فصحى), المغرب, الجزائر, تونس.
Seules les langues gérées par les **trois** services (Deepgram en streaming, DeepL, ElevenLabs Turbo v2.5) sont proposées ;
croate, filipino et tamoul sont exclus car Deepgram ne les transcrit pas en direct.

**Arabe et dialectes** : Deepgram (modèle Nova-3) transcrit `ar-MA`, `ar-DZ`, `ar-TN`. DeepL et ElevenLabs ne connaissent que
l'arabe standard : un locuteur marocain/algérien/tunisien est compris, mais la traduction *vers* l'arabe est dite en arabe standard,
pas en darija. Le mélange darija/français au sein d'une phrase est mal transcrit.
Hindi, malais et vietnamien sont des ajouts récents chez DeepL : non testés ici.

## Arrière-plan et écran éteint (Android)

Un service de premier plan de type *microphone* (notification permanente « DualCast Translate — Traduction active »)
garde le micro et le réseau vivants quand l'app passe en arrière-plan ou que l'écran s'éteint ; une traduction en cours
n'est plus interrompue. Il démarre au lancement (Android l'interdit depuis l'arrière-plan). Un tour de parole se démarre
par un appui sur l'écran (ou en mode « Mains libres », voir plus bas).

## Réglages mémorisés

⚙︎ → choix des deux langues (A = écouteur gauche, B = écouteur droit) et clés API ; le bouton « Auto » est aussi mémorisé.
Tout est stocké dans le stockage sécurisé du téléphone (`expo-secure-store`).

### Écran éteint

Un service de premier plan ne suffit pas : Android endort le processeur et le Wi-Fi écran éteint. Un petit module natif
(`modules/dualcast-power`) garde un verrou de veille (CPU + Wi-Fi) tant que « Rester actif écran éteint » est activé ; le bouton
« 🔋 Autoriser sans limite de batterie » dans ⚙︎ ouvre la fenêtre Android d'exemption d'optimisation de batterie. Le panneau de
diagnostic (appui long sur ⚙︎) affiche un journal des derniers événements pour comprendre ce qui s'est passé écran éteint.
Le module n'a pas pu être compilé ni testé en local : seul le build GitHub le valide.

Écran éteint, deux choses pouvaient interrompre la traduction « au hasard » : Android qui coupe le micro d'une app en arrière-plan, et la
connexion Deepgram qui tombe (Wi-Fi en veille). Réponses : (1) pendant un tour, si aucun son n'arrive depuis 3 s, la capture est relancée
et rattachée au tour (`armStallMonitor`) ; (2) Deepgram reçoit un `KeepAlive` quand le micro est muet ; (3) la reconnexion ne s'épuise plus :
le compteur d'échecs repart à zéro après chaque reconnexion réussie (30 échecs *consécutifs* max, délai plafonné à 5 s), l'audio est gardé
jusqu'à 30 s pendant la coupure, et une connexion « ouverte mais muette » depuis 15 s est refaite. **Cause trouvée grâce au journal** : en arrière-plan (écran éteint), React Native sur Android **suspend `setTimeout`/`setInterval`** (ils sont
pilotés par les images de l'écran) alors que les paquets du micro continuent d'arriver. Tout ce qui attendait une minuterie se figeait puis
repartait « au hasard » au réveil de l'écran : traduire les mots sans point final (1,2 s), choisir la langue en mains libres (0,45 s), finir un
tour après une pause, `KeepAlive` et reconnexion Deepgram, nouvelles tentatives réseau, battement « ♥ » du journal. Le module natif
fournit désormais des minuteries qui tournent écran éteint (`setTimer`/`clearTimer`, un ordonnanceur Kotlin tenu éveillé par le verrou de
veille, renvoyant un événement `onTimer`), utilisées partout via `BackgroundTimers` (`src/utils/timers.js`). Sans module natif, retour aux
minuteries JS.

Le journal (4 000 lignes en mémoire, 1 500 gardées après un redémarrage) est **gardé sur le téléphone** : si Android ferme l'app écran éteint, la ligne « ══ app (re)lancée ══ » le montre
au redémarrage. Un battement « ♥ » est écrit chaque minute (état, micro, paquets, Deepgram, verrou de veille, exemption batterie) : un trou
dans les ♥ prouve que l'app était gelée. Le bouton « Partager le journal complet » du panneau de diagnostic l'envoie comme **fichier .txt** (un long journal ne passe pas dans un message Android).
Tout ce qui se passe est inscrit dans le
journal du panneau de diagnostic (appui long sur ⚙︎) : « micro silencieux… → redémarrage », « Deepgram : reconnexion 2/30 »…

## Sensibilité du micro et choix du micro

Android n'expose pas de réglage de sensibilité aux apps ; l'app amplifie donc elle-même le son avant la reconnaissance
(`src/utils/gain.js`). Réglage dans ⚙︎ (« Micro et voix ») : **Auto** (contrôle automatique du gain, jusqu'à ×40 : relève la voix faible ou lointaine, détectée par rapport au bruit de fond
appris en continu, sans saturer ni amplifier le bruit) ou un gain fixe ×1 à ×32. La barre de volume pendant l'enregistrement et le
« gain micro » du panneau de diagnostic montrent ce qui est réellement envoyé. Le micro utilisé peut être choisi parmi ceux
que le téléphone expose (micro intégré, casque filaire, Bluetooth…) ; un micro Bluetooth fait passer les écouteurs en mono
(profil HFP) : la séparation gauche/droite est alors perdue. Android ne laisse pas choisir entre les micros internes du téléphone.

### Source du micro (Android)

`react-native-audio-api` ouvre toujours le micro avec la source par défaut, qui sur certains téléphones donne un signal très faible
(mesuré : ≈ −64 dBFS en parlant, soit 12 % de la barre de volume même avec un gain ×32). L'app capture donc le micro elle-même
(`modules/dualcast-power`, `AudioRecord`) avec le choix de la **source audio** — c'est ce que « un micro différent » veut dire sur
Android : Reconnaissance vocale (défaut), Standard, Caméscope, Brut, Appel — et peut activer le **gain automatique intégré au
téléphone** quand il existe. Si la capture native échoue, l'ancienne capture est utilisée (panneau de diagnostic : « capture »).
Le gain logiciel passe par un limiteur doux (plus de saturation brutale) ; éviter les gains fixes élevés.

## Volume de la voix traduite

La voix ElevenLabs est ramenée à un niveau sonore confortable (RMS, pas seulement le pic) puis les pics sont écrêtés en douceur
(`boostLoudness`). Réglage dans ⚙︎ : Normal, ×1,5, ×2 (défaut), ×2,5. Le volume « média » du téléphone et des écouteurs
Bluetooth reste le réglage maître : le mettre au maximum.

## Délai de traduction

- `Voix en flux` (⚙︎, expérimental, désactivé par défaut) : ElevenLabs renvoie l'audio par WebSocket (`stream-input`) et la lecture démarre
  après ~0,3 s d'audio, sans attendre la phrase entière (`ElevenLabsClient.stream`, `AudioRoutingService.playStream`). Si le flux échoue
  avant le moindre son, l'app retombe seule sur la requête classique pour le reste de la session.
- Les connexions HTTPS vers DeepL et ElevenLabs sont ouvertes à l'avance (`warm`), ce qui évite la poignée de main TLS à la première phrase.
- Le journal du panneau de diagnostic (appui long sur ⚙︎) affiche pour chaque phrase : `délai: DeepL x ms · voix y ms · prêt en z ms`.

- **Réactivité** (⚙︎ → « Réactivité de la traduction ») : « Rapide » valide un segment après 250 ms de pause (au lieu de 400), libère les
  propositions dès 6 mots (au lieu de 9) et traduit les mots restants après 0,7 s (au lieu de 1,2 s) ; la voix arrive plus tôt avec des morceaux
  de phrase plus courts. Le journal affiche maintenant le délai de reconnaissance (`reco`) et le total `≈ x ms après le dernier mot`.
- Le tampon de départ de la voix en flux est passé de 0,3 s à 0,15 s, et la connexion à ElevenLabs est ouverte **pendant** que DeepL traduit
  (`prepareStream`), au lieu d'attendre la fin de la traduction : la poignée de main réseau ne s'ajoute plus au délai.
- Mesures relevées sur téléphone (mains libres, FR↔ES, Wi-Fi) : DeepL 150–600 ms ; voix (premier son) 270–1 800 ms, avec des pointes isolées à 4–5 s
  quand le réseau ralentit ; ≈ 0,5–2 s après le dernier mot en général. Le délai `reco` du journal est un minimum : le bruit de fond amplifié compte
  comme de la voix (seuil relevé à 0,4).

## Réunions : transcription et comptes rendus

Bouton **📝** sur l'écran principal (le traducteur et son micro sont fermés pendant ce temps).

1. **Enregistrer** : titre, langue parlée (ou « Plusieurs langues » : Nova-3 suit les changements de langue), rappel de consentement des
   participants (case à cocher obligatoire). Le micro alimente (a) un fichier WAV 16 kHz sur le téléphone (`Documents/meetings/`, ≈ 115 Mo par
   heure) et (b) une transcription **en direct** avec séparation des intervenants (Deepgram Nova-3, `diarize`). Fonctionne écran éteint. Si le
   direct n'est pas disponible, l'enregistrement continue.
2. **Transcription précise** : le fichier audio est envoyé à Deepgram en mode différé (`PrerecordedTranscriber`, Nova-3 puis Nova-2 si la
   langue le permet) : la reconnaissance voit tout le contexte et sépare mieux les intervenants que le direct. Compter ≈ 1 minute d'envoi
   par heure d'audio en Wi-Fi.
3. **Intervenants** : renommer « Intervenant 1, 2… » ; les noms vont dans la transcription et les comptes rendus.
4. **Compte rendu** : rédigé via **OpenRouter** (clé facultative dans ⚙︎ → Clés API ; modèle au choix, par défaut le Claude Sonnet le plus récent
   du catalogue) **dans la langue demandée à chaque fois** (32 langues). Modèles : réunion pro, décisions et actions, entretien, appel client,
   cours, résumé express, libre. Consignes anti-invention (« (à confirmer) », pas de chiffre ou de nom inventé). Transcriptions très longues :
   notes par tranche de 60 000 caractères puis rédaction finale. Partage par la feuille de partage Android.
5. Le coût OpenRouter réel (renvoyé par l'API) et les minutes Deepgram des réunions s'ajoutent à l'écran 📊.

Limites assumées : la précision dépend du micro du téléphone (posé au centre de la table, propre) ; la séparation des intervenants est
automatique (étiquettes à renommer, erreurs possibles quand deux personnes parlent en même temps) ; pas de lecture audio dans l'app (le
fichier WAV reste sur le téléphone). Le module n'a pas pu être essayé sur un appareil ici.

### Transcrire PENDANT la traduction

Bouton **⏺ Réunion** sur l'écran principal : tant qu'il est actif (chip rouge avec la durée et le nombre de passages), chaque phrase que le
traducteur entend devient une ligne de la réunion — **qui a parlé** (identifié par sa langue : Français, 中文…), **le texte d'origine**, **sa
traduction** et l'heure. Marche en manuel comme en mains libres, écran éteint, et continue si l'on ouvre les réglages. La réunion est
sauvegardée toutes les 15 s et à l'arrêt (`TranslationMeetingService`) ; elle apparaît dans 📝 Réunions avec la mention « enregistrée pendant la
traduction », où l'on peut renommer les intervenants, rédiger les comptes rendus (dans la langue voulue) et partager le texte avec les
traductions. Pas d'audio gardé dans ce mode (donc pas de « transcription précise ») : la précision est celle de la reconnaissance en direct.

## Voix personnelle

Une voix créée dans ElevenLabs (la vôtre) apparaît dans ⚙︎ → « Charger mes voix ». L'option **« Voix liée à la personne qui parle »** fait
dire vos traductions avec **votre** voix (au lieu d'attribuer les voix par langue).

## Stratégie de traduction : classique, OpenAI live ou Gemini live (expérimentaux)

⚙︎ → **Stratégie de traduction**.

- **Classique** (défaut) : Deepgram → DeepL → ElevenLabs. Vos voix, 32 langues, trois clés.
- **OpenAI live** : un seul service, `gpt-realtime-translate`, qui traduit la parole en parole en continu. Une seule clé
  (`Clé OpenAI`, comme les autres : saisie dans l'app, jamais dans le build). Environ 0,034 $ la minute d'audio envoyé, plus 0,017 $ la minute pour la transcription du texte source (`gpt-realtime-whisper`, une seule fois
  même en mains libres : le compteur 📊 a une ligne dédiée, tarifs modifiables) — le son part aussi pendant les silences, donc arrêt automatique après 5 min sans parole.
- **Gemini live (expérimental)** : un seul service, `gemini-4-live-translate` par défaut (l'ancienne préversion `gemini-3.5-live-translate-preview` reste sélectionnable dans ⚙︎, en secours), une seule clé (`Clé Gemini`, saisie dans l'app,
  jamais dans le build ; ⚙︎ → « Tester mes clés » la vérifie sans rien facturer). Environ 0,0053 $ la minute d'audio envoyé et 0,0315 $ la minute de voix traduite reçue
  (niveau gratuit chez Google ; deux lignes de tarif modifiables dans 📊). Toutes les langues de l'app sont acceptées en sortie. Le micro part en 16 kHz, la voix revient en 24 kHz.
  En mains libres, les deux sessions (A→B et B→A) sont ouvertes avec `echoTargetLanguage: false` : le modèle est **censé rester muet quand on parle déjà la langue cible**, mais un essai avec plusieurs langues mélangées a montré du chinois relu en chinois :
  le même `LiveGate` que pour OpenAI s'applique donc. Gemini renvoie la transcription du texte source depuis chaque session : seule celle de la première est gardée (sinon chaque morceau était doublé).
  Code : `src/services/live/GeminiLiveSession.js` (même interface qu'OpenAI) ; le moteur est le même (`LiveTranslationEngine`) avec un « profil » (`src/services/liveProfiles.js`).

Fonctionnement (`src/services/LiveTranslationEngine.js`) : le micro est rééchantillonné en 24 kHz PCM16 base64 et envoyé en continu à une session
dont la **langue cible est celle de l'autre personne**. Le service renvoie l'audio traduit (lu sur l'oreille du destinataire, même panoramique dur)
et les transcriptions (écran, historique, réunions). Appui sur une zone = un sens ; appui = le service finit de vider ses dernières paroles.
**Mains libres** = deux sessions sur le même micro (A→B et B→A). Celle dont la cible est la langue DÉJÀ parlée ne fait que la répéter : un
`LiveGate` (`src/utils/live.js`) compare le texte source (transcrit une fois, partagé entre les deux sens ; sans lui les deux sens étaient lus et le chinois
ressortait en chinois) au texte traduit de chaque sens et coupe l'audio de la répétition. Il compare à ce qui a été dit dans les 12 dernières secondes (la voix traduite est en retard sur la parole : ses premiers mots répondent à une phrase entendue juste avant) et revérifie en continu pendant le passage, dans les deux sens (traduction → répétition ou répétition → traduction) : quand l'autre personne répond avant la fin de la traduction, le même sens peut changer de rôle au milieu d'un passage. Pendant une parole continue, un segment d'historique est coupé tous les ~220 caractères traduits. Quand le texte source manque ou ne permet pas de décider (il arrive clairsemé, ou faux : du français transcrit en chinois), les deux sens parlent : à deux, un écouteur chacun, la répétition n'arrive qu'à l'oreille de celui qui parle, alors qu'un silence à tort prive l'auditeur de la traduction. Un sens n'est coupé que si l'autre a été reconnu comme le vrai par comparaison de textes. Chaque sens joue sa voix indépendamment de l'autre. Un appui en mains libres est un arrêt franc.

À savoir : seules **13 langues** peuvent être *parlées* en sortie (en, fr, es, pt, de, it, ja, ko, zh, ru, hi, id, vi ; l'app refuse les autres avec un message) ;
la voix est celle du service (pas d'ElevenLabs, donc ni voix choisies ni « voix liée à la personne qui parle ») ;
la voix de sortie est en 24 kHz (documenté ; un premier essai qui la déduisait de la taille des morceaux, 19 200 octets = 400 ms, l'avait prise pour du 48 kHz et jouée deux fois trop vite) ; le journal note chaque passage (« passage A→B lu : … → … ») et les événements inconnus du service.
Écrit d'après la documentation d'OpenAI et des sources tierces, **sans pouvoir l'essayer ici** : les événements ignorés ou les erreurs apparaissent dans le journal.

Gemini live, langue annoncée par le service : Gemini indique, avec chaque morceau de transcription d'entrée, la langue parlée (`languageCode` : « en », « zh-CN »…). Le filtre s'en sert en premier (valable 7 s) : une direction dont la sortie est cette langue ne fait que répéter (coupée), une direction qui part de cette langue traduit (jouée). Cela remplace, pour Gemini, la devinette sur les mots de la fenêtre des 6 à 12 dernières secondes, qui se trompait quand deux personnes se répondaient vite. Une langue tierce (hors de la paire) passe aux règles habituelles.

## Apparence et réglages

- **Thème clair / sombre** : ⚙︎ → Apparence → Auto (suit le téléphone), Clair ou Sombre. Le changement s'applique tout de suite, avant même d'enregistrer. Les deux palettes (`src/theme/index.js`) ont les mêmes jetons de couleur ; un test vérifie le contraste de chaque texte sur chaque fond dans les deux thèmes. Les écrans lisent le thème au moment de s'afficher (`themedStyles`), il n'y a aucune couleur écrite en dur.
- **Réglages en sections repliables** : en haut, un résumé (mode, langues, clés complètes ou non, apparence) ; puis Traduction, Clés API, Micro, Voix, Apparence, Arrière-plan. Seule « Traduction » est ouverte (et « Clés API » quand il en manque) ; le bouton Enregistrer reste en bas de l'écran.
- **Comptes rendus de réunion** : le texte du modèle (titres, puces, **gras**) est mis en page au lieu d'être affiché avec ses symboles (`src/utils/markdown.js`, `src/components/MarkdownText.js`).
- **Export PDF / Word** : chaque compte rendu a des boutons 📄 PDF (imprimé avec `expo-print`) et 📝 Word (.docx écrit à la main, `src/utils/exportDoc.js`), puis la feuille de partage Android (Drive, e-mail, WhatsApp, « Enregistrer »).

## Consommation facturée

Le bouton **📊** (minutes d'écoute du jour) ouvre l'écran « Consommation » : pour cette session, aujourd'hui, ce mois-ci et depuis le début,
les **secondes d'audio envoyées à Deepgram** (comptées deux fois en mains libres : une reconnaissance par langue ; Nova-3 pour l'arabe),
les **caractères envoyés à DeepL** (texte source), les **caractères synthétisés par ElevenLabs** et, en stratégie OpenAI live, les **minutes d'audio envoyées** (et, avec Gemini, de voix reçue), avec une estimation en dollars.
Les volumes sont exacts côté app ; les tarifs (modifiables dans l'écran) sont indicatifs : certains n'ont pas pu être confirmés
(tarif Nova-2, formules DeepL actuelles, crédits ElevenLabs). Les quotas réels de DeepL (`/v2/usage`) et d'ElevenLabs
(`/v1/user/subscription`) sont lus en direct quand la clé le permet. Les compteurs sont gardés sur le téléphone (`src/services/UsageTracker.js`,
`src/utils/usage.js`) ; bouton de remise à zéro.

## Fiabilité

- **Micro muet écran éteint** : si Android renvoie des silences numériques (journal « micro muet (aucun signal, que des zéros) »), le micro est redémarré ; après 3 essais de suite l'appli change de source audio (voix → micro → caméscope → brut), renouvelle le service d'arrière-plan et fait vibrer le téléphone (journal « micro toujours muet : essai avec la source … »). Un retour dans l'appli rétablit toujours le micro.
- **Micro qui ne capte rien** : en OpenAI/Gemini live comme en classique, si aucun son n'arrive 1,5 s après l'appui, le micro est redémarré une fois (sinon message clair) ; pendant une traduction, un micro qui ne livre que des zéros numériques (Android le coupe sans erreur) ou plus rien pendant 3 s est redémarré (au plus une fois toutes les 10 s). Le journal note « micro rouvert au premier appui en N ms », « aucun son reçu… » et, à la fin de chaque traduction live, « micro : N paquets, crête X, Z paquets à zéro ».
- **Micro libéré au repos** (`src/utils/micIdle.js`) : sans traduction en cours, le micro est coupé après 15 s si l'appli est en arrière-plan (écran éteint), après 5 min si elle est affichée ; un appui, ou le retour dans l'appli, le rouvre (le journal note « micro coupé … »). Avant, il restait ouvert des heures, indicateur de micro allumé et batterie sollicitée. Contrepartie : après une longue veille, le premier appui rouvre le micro (quelques centaines de ms) au lieu de partir d'un micro déjà chaud.
- Appels DeepL / ElevenLabs : jusqu'à 2 nouvelles tentatives sur coupure réseau, 429 ou erreur serveur (`src/utils/http.js`).
- Deepgram : si la connexion tombe en cours de parole, reconnexion automatique (3 essais), l'audio est conservé pendant la coupure.
- Messages d'erreur en français : clé refusée, quota épuisé, pas de connexion, voix introuvable…
- ⚙︎ → « ✔︎ Tester mes clés » : vérifie les 3 clés et les 2 voix sans dépenser de crédit, puis contrôle en direct que Deepgram accepte
  les deux langues choisies et que DeepL les propose avec votre clé.

## Confort

- **Voix par langue** : ⚙︎ → « Charger mes voix ElevenLabs » liste les voix du compte ; une pour la langue A, une pour la langue B.
- **Historique** : bouton 🕘 (phrase originale + traduction, 300 dernières), conservé après la fermeture de l'app (`@react-native-async-storage/async-storage`),
  avec un bouton **Partager** (feuille de partage Android : copier, message, e-mail…).
- **Paires de langues** : bouton « ⇄ Inverser A et B » et raccourcis vers les 4 dernières paires utilisées (⚙︎ → Langues).
- **Écho en mains libres** : option « Couper le micro pendant la voix traduite » (⚙︎), en plus du filtre de texte.
- **Mains libres** : bouton « Mains libres ». Un appui démarre l'écoute continue, un second l'arrête ; plus besoin de choisir la zone.
  Le même son est envoyé à deux sessions Deepgram (une par langue) ; la transcription la plus fiable (confiance) indique la langue
  parlée, et la phrase est traduite vers l'autre oreille. Deux fois plus de transcription facturée ; moins fiable que le choix manuel
  sur les phrases très courtes (« ok », « oui ») ou deux langues proches. Non vérifié sur appareil.
  Arrêt automatique : sans aucune parole reconnue pendant 5 minutes, le mode mains libres s'arrête (vibration + message) pour ne pas facturer deux transcriptions
  ni vider la batterie ; un appui relance l'écoute.
  Garde-fous contre les « phrases inventées » : le micro peut réentendre la voix traduite (fuite des écouteurs) et la retranscrire, ce qui
  créerait une boucle entre les deux voix. Une transcription qui reprend mot pour mot (langues alphabétiques : paires de mots ; chinois, japonais, coréen : paires de caractères) une traduction jouée dans les 40 dernières secondes est donc
  ignorée (`src/utils/echo.js`, note « écho ignoré » dans le journal), ainsi que les transcriptions peu fiables (confiance < 0,5, ou < 0,7
  quand l'autre langue n'a rien reconnu) et les textes de moins de 3 caractères.

## Cloner une voix (stratégie Classique)

Réglages → Voix → **Cloner une voix** : donnez un nom, cochez la case de consentement, parlez environ une minute (30 s minimum, arrêt automatique à 2 min), puis « Créer la voix ». L'échantillon est enregistré dans le cache du téléphone, envoyé à ElevenLabs (`POST /v1/voices/add`) puis supprimé ; seule la voix créée reste, chez ElevenLabs. Elle apparaît aussitôt dans la liste des voix, à attribuer à la langue A ou B (ou à une personne, avec « Voix liée à la personne qui parle »). Le clonage instantané dépend de l'abonnement ElevenLabs ; l'application l'indique si le compte ne le permet pas. Ne clonez que votre propre voix, ou celle d'une personne qui vous y autorise.

## Voix prédéfinies de Doubao (expérimental)

Réglages → Doubao → **Voix de Doubao** : « Ma voix clonée » (comportement d'origine, avec le `speaker_id` de la console BytePlus) ou « Voix prédéfinie de la liste » : une liste de choix par langue parlée, tirée de la page « Voice List » de BytePlus (environ 170 voix : anglais, chinois, français, espagnol, portugais, japonais, coréen, arabe, russe, vietnamien, thaï, indonésien, malais…). Le choix est mémorisé ; sans choix, la première voix de la langue est prise. **Non confirmé** : la documentation de BytePlus ne dit pas si l'interprétation simultanée accepte ces voix. L'application envoie alors la ressource `seed-tts-2.0` et le drapeau « voix personnalisée » à 0 ; si Doubao refuse la session, le journal contient son message exact, et « Ma voix clonée » reste disponible. Les voix marquées « TTS unidirectionnel seulement » par BytePlus ne sont pas proposées. Testé sur téléphone : les voix prédéfinies fonctionnent. Troisième choix, expérimental : **clonage automatique** — l'application n'envoie aucune voix et le modèle imite lui-même la voix de chaque locuteur (« zero-shot », décrit par BytePlus pour la parole à parole ; la requête exacte n'est pas documentée).

Doubao en mains libres, arbitre de langue : chaque session n'entend qu'une langue, et celle qui n'est pas la bonne invente un texte dans sa propre langue. L'application lit donc la langue parlée dans la session « de référence » (chinoise s'il y a du chinois, sinon anglaise : Doubao exige l'une des deux) et coupe la sortie qui est dans cette langue. Cela couvre les paires avec le chinois, le japonais, le coréen, le russe, l'arabe, le thaï, l'hindi… (alphabet reconnu) et celles en lettres latines avec l'anglais (français, espagnol, allemand, italien, portugais, néerlandais, turc, polonais, roumain, tchèque, vietnamien ; indonésien et malais ne se distinguent pas). Limite : quand la session de référence TRADUIT au lieu de rendre telle quelle une langue qu'elle ne connaît pas, les textes ne permettent plus de savoir qui a parlé (c'est indiscernable sans identification de la langue sur le son) : l'une des deux voix répète alors.

## Doubao live (BytePlus, expérimental)

Stratégie « Doubao live » (⚙︎ → Traduction) : BytePlus Seed Speech, *Live Interpretation / AST 2.0*, de la parole vers la parole. Connexion directe depuis le téléphone, sans serveur intermédiaire : `wss://voice.ap-southeast-1.bytepluses.com/api/v4/ast/v2/translate`, en-têtes `X-Api-Key` (clé **Seed Speech**, pas une clé ModelArk) et `X-Api-Resource-Id: volc.service_type.1000025`. Messages en Protobuf binaire (`src/utils/protobuf.js`, `src/utils/doubao.js`) : StartSession (100) → SessionStarted (150) → audio PCM 16 bits 16 kHz par paquets de 100 ms (200) → FinishSession (102) → SessionFinished (152).

À préparer dans la console BytePlus : activer *Live Interpretation 2.0* et *Voice Replication 2.0*, créer une clé API, enrôler une voix autorisée et copier son `speaker_id`. Les deux valeurs se saisissent dans l'application (clés API).

Limites connues : la voix doit être **clonée** (`seed-icl-2.0`) ; une des deux langues doit être le chinois ou l'anglais ; seuls chinois ↔ français et chinois → anglais ont été éprouvés en parole à parole ; **la langue entendue est fixe pour chaque session**, donc en mains libres deux sessions tournent (A→B et B→A) et celle dont la langue n'est pas parlée ne comprend rien ; un filtre anti-écho compare chaque session avec ce qu'elle a entendu elle-même et coupe une traduction qui répète la même langue (sans écouteurs, la voix traduite rentre dans le micro ; la ligne « filtre » du journal donne la raison). Avec des écouteurs, ou avec l'option « couper le micro pendant la lecture », il n'y a pas d'écho du tout. Le prix n'est pas publié : à renseigner dans Consommation. Le protocole vient d'une intégration éprouvée sur Android, mais cette version React Native n'a pas encore été essayée : le journal dira si la connexion directe est acceptée.

## Mistral live (Voxtral, expérimental)

Stratégie « Mistral live » (⚙︎ → Traduction) : une chaîne **à une seule clé Mistral**, hébergée en Europe, pour toutes les langues de l'application. Ce n'est pas un traducteur de parole à parole : une transcription en direct (`voxtral-mini-transcribe-realtime-2602`, WebSocket `wss://api.mistral.ai/v1/audio/transcriptions/realtime`) coupe la parole en phrases ; Mistral Small (`mistral-small-latest`) dit **dans quelle langue est chaque phrase** (A ou B) et la traduit en une seule réponse JSON ; la voix Voxtral (`voxtral-mini-tts-latest`, `POST /v1/audio/speech`) lit la traduction dans l'oreille de l'interlocuteur. Un seul flux audio part vers Mistral, quel que soit le nombre de sens (mains libres comprises).

- **Voix** : anglais, français, espagnol, allemand, néerlandais, portugais, italien, hindi et arabe. Pour toute autre langue (chinois, polonais…) la traduction s'affiche **sans voix** (une ligne du journal le dit) — sauf si une clé ElevenLabs et au moins une voix sont saisies : ElevenLabs parle alors ces langues (« voix de secours »). La voix est choisie automatiquement parmi les voix prédéfinies de la langue.
- **Limites de débit** : une limite atteinte (429) n'arrête plus jamais l'écoute : la phrase est abandonnée, les requêtes sont espacées de 1,1 s pendant 90 s (ligne « limite de débit atteinte » du journal). Un refus 429 passe tout de suite au modèle suivant (pas d'attente), 2 traductions au plus en parallèle ; une phrase en retard de plus de 12 s est affichée sans voix pour rattraper ; un ou deux mots seuls attendent la suite de la phrase.
- **Qui traduit dans Mistral live** (⚙︎) : « Auto » (défaut) demande d'abord Mistral et passe à **DeepL** quand Mistral refuse (limite par modèle, modèle absent de l'abonnement : sur un compte d'essai `mistral-small` et `medium` répondaient 429 et `mistral-large-2512` 403) ; « Toujours DeepL » saute Mistral. DeepL traduit avec détection de la langue source (`detected_source_language`) : Latin → vers le chinois puis re-demande vers le français si la langue détectée est le chinois, langue tierce → vers A, un nombre → langue de la phrase précédente. La reconnaissance (Voxtral) et la voix restent à Mistral ; la clé DeepL est celle du mode Classique ; les caractères sont comptés dans 📊.
- **Connexion faible débit** (⚙︎, tous les services) : l'appli n'envoie plus le son pendant que personne ne parle (`src/utils/sendGate.js` : 2 s de silence réel gardées après la voix pour que le service termine sa phrase, une demi-seconde de son avant la voix, un petit silence toutes les 4 s pour garder la connexion) ; seul le son envoyé est compté dans 📊 ; avec Mistral : voix ElevenLabs en 16 kHz, 20 s de patience au lieu de 12, pas de contexte automatique. Journal : « faible débit : N % du son envoyé ».
- **Limite de débit du compte Mistral** (429 « Rate limit exceeded ») : elle compte les demandes du compte, pas celles d'un modèle ; l'appli ne passe plus par tous les modèles (4 à 5 demandes par phrase aggravaient la limite) mais redemande une fois le même modèle après la pause, puis abandonne la phrase.
- **Réseau lent** : le **texte traduit s'affiche dès qu'il existe**, la voix suit quand elle est prête (avant, texte et voix arrivaient ensemble) ; une demande qui dépasse 12 s est abandonnée (la phrase est perdue, l'écoute continue, jamais d'alerte) ; après 2 phrases à plus de 4,5 s le **mode réseau lent** saute les voix en retard de plus de 6 s (12 s sinon) et suspend le contexte automatique, il s'arrête après 3 phrases rapides (lignes « réseau lent » / « de nouveau rapide » du journal).
- **Qualité de traduction** (⚙︎ → « Qualité de la traduction ») : « Meilleure » (défaut) demande d'abord `mistral-large-2512` (le plus de jetons par minute sur le compte d'essai : 250 000 contre 20 000), puis medium, small et enfin ministral-8b (0,03 requête par seconde sur ce compte : dernier recours) ; « Plus rapide » part de small. **Les limites sont par modèle** (console.mistral.ai → Limites de débit) : un refus 429 met ce modèle en pause 1 min (404/403 : 30 min), au plus 3 modèles sont essayés par tour, et quand tous sont en pause la phrase est abandonnée sans rien demander. « Tester mes clés » essaie chaque modèle et dit lequel répond, lequel est limité et pourquoi. `max_tokens` est calculé selon la phrase (≤ 400) pour ne pas réserver 500 jetons à chaque demande. La voix ElevenLabs de secours (chinois…) utilise le modèle rapide `eleven_flash_v2_5` ; « Plus rapide » part du petit modèle. Le **contexte est détecté automatiquement** : toutes les 4 phrases (au plus une fois par 40 s, jamais pendant une limite de débit), un petit modèle relit les dernières phrases et leurs traductions et tient à jour des notes de 450 caractères (sujet, noms de marques ou de personnes écrits correctement même mal entendus, termes techniques avec leur traduction constante). Elles sont données au traducteur avec chaque phrase et gardées 30 min si l'écoute redémarre (ligne « contexte détecté » du journal ; désactivable). Le champ « Termes à ajouter vous-même » (600 caractères) est facultatif et s'ajoute aux notes.
- **Contexte et mémoire des modèles** : les 3 dernières phrases entendues sont données au traducteur (un fragment coupé à une pause se comprend avec ses voisines), et un modèle refusé ou limité est essayé en dernier par les tours suivants (60 s après un 429, 30 min après un refus) au lieu d'être redemandé en premier à chaque démarrage.
- **Langue tierce** : une phrase dans une troisième langue (anglais dans une paire français ↔ chinois) est traduite **vers la langue A seulement** (ligne « langue tierce » du journal) ; un bruit ou une syllabe isolée reste ignoré.
- **Voix ElevenLabs pour toutes les langues** (⚙︎ → « Voix de Mistral live ») : vos deux voix ElevenLabs, clonées ou non, parlent toutes les langues à la place des voix Mistral ; la voix Mistral reste le filet de sécurité si ElevenLabs échoue.
- **Écho** : sans écouteurs, la voix traduite rentre dans le micro ; son texte est reconnu et ignoré (ligne « écho de la voix traduite ignoré » dans le journal), sans couper le micro.
- **Coût** : environ 0,008 $ par minute de parole entendue + 0,016 $ pour 1 000 caractères de voix (la traduction par Mistral Small est négligeable) — voir Consommation.
- **Délai** attendu : de l'ordre de 2 s après la fin d'une phrase (transcription → traduction → voix, tout en une fois par phrase). Les lignes « Mistral live : phrase A→B (traduction X ms, voix Y ms) » du journal donnent les mesures réelles.
- **Vérifié sur téléphone** : la chaîne fonctionne de bout en bout avec une vraie clé (journaux de test). Reste à surveiller : le retard si la formule Mistral est limitée. La connexion utilise le jeton temps réel documenté (`POST /v1/client/sessions`, puis sous-protocole `["realtime", jeton]`), avec la clé en en-tête en secours. **« Tester mes clés »** passe chaque étape en revue (clé, jeton, socket de transcription, traduction, voix) et affiche ce que le service répond ; le journal copie les premiers événements reçus (« Mistral live : reçu … ») et dit si de l'audio part sans qu'aucun texte revienne.

### Langues mélangées en mains libres (Doubao, OpenAI, Gemini)
- Le filtre anti-répétition décide, pour chaque direction, si sa sortie répète ce qui vient d'être dit. Il reconnaît le chinois par ses caractères (un texte court fait **uniquement** de caractères chinois suffit ; une phrase chinoise pleine de noms latins est reconnue à partir de 45 % de caractères chinois).
- **Langue tierce** : un texte latin clairement dans une autre langue que la vôtre (anglais dans une paire français ↔ chinois, détecté par les mots courants) est traduit **vers vous seulement** ; la direction vers l'autre personne est coupée (le journal écrit « langue tierce »).
- Limite connue de Doubao : chaque session n'écoute qu'une langue et invente du texte quand elle entend l'autre. En mains libres, du chinois peut ressortir en trop ; l'appui sur une zone ou Mistral live l'évitent.

## Casque + haut-parleur (« Où entendre chaque langue »)

Réglages → Voix → **Où entendre chaque langue** :
- **Casque : A à gauche, B à droite** (par défaut) : tout sort au même endroit, une langue par oreille.
- **Moi dans le casque · l'interlocuteur sur le haut-parleur** : la langue A est la vôtre, la langue B celle de la personne en face. Ce que dit l'interlocuteur, traduit dans votre langue, arrive dans le **casque** ; ce que vous dites, traduit dans sa langue, sort sur le **haut-parleur du téléphone** (par exemple vous en français dans le casque, lui en chinois sur le haut-parleur). Fonctionne avec tous les services (Classique, OpenAI, Gemini, Doubao, Mistral).

Techniquement, le flux destiné à l'interlocuteur passe par un `AudioTrack` natif (`modules/dualcast-power`, `speakerOpen/Write/Drain/Stop`) dirigé vers le haut-parleur intégré (`setPreferredDevice`), pendant que le reste de l'audio suit la route du casque. Sans casque connecté les deux voix sortent du haut-parleur ; sur iOS ou avec un module natif ancien, le mode stéréo habituel est conservé.

**Écho** : le haut-parleur reparle dans le micro du téléphone. OpenAI, Gemini et Doubao n'ont pas de filtre sur le texte, donc le micro est **coupé pendant la lecture du haut-parleur** (une ligne du journal le dit) ; Mistral et le mode Classique reconnaissent le texte déjà lu et l'ignorent, sans couper le micro. Gardez le micro du téléphone (un micro de casque Bluetooth dégrade le son) et posez le téléphone entre vous deux.

## Points matériels à connaître

- **Le micro ne doit pas passer par le Bluetooth.** Si le micro BT (profil HFP) est utilisé, la sortie bascule en mono basse qualité
  et la séparation G/D disparaît. iOS : session `playAndRecord` avec A2DP seulement ; Android : entrée forcée sur le micro intégré.
- Les deux écouteurs doivent être une paire TWS connectée **au même téléphone** (un seul lien stéréo).
- Sans écouteurs, la voix sort sur le haut-parleur (pan sans effet) : l'app avertit.

## Livraison

L'APK n'est construit que pour **arm64-v8a** (tous les téléphones Android récents) : environ 40 Mo au lieu de 110 Mo avec les quatre
architectures, donc un téléchargement qui aboutit sur une connexion mobile. Un très ancien téléphone 32 bits afficherait « application non
compatible » : retirer `buildArchs` dans `app.json` rétablit l'APK universel.


Chaque build (workflow `android-apk.yml`, lancé à la main) publie :

- la version GitHub **`latest-apk`**, mise à jour sur place (jamais supprimée, les liens restent valables) :
  `https://github.com/solutionspelichet/live-translator/releases/download/latest-apk/DualCast-Translate.apk` et
  `…/latest-apk/DualCast-Translate.zip` (le même APK dans un zip) ;
- une version numérotée **`apk-<n° du build>`** avec les mêmes fichiers : les **10 dernières** sont gardées, pour revenir à un build
  précédent. Le `versionCode` Android est le n° du build (`GITHUB_RUN_NUMBER`, voir `app.config.js`) : Android refuse d'installer un
  numéro plus petit par-dessus, donc revenir en arrière demande de désinstaller d'abord (clés et réglages perdus, à ressaisir).

L'APK ne contient aucune clé (elles se saisissent dans l'app).

**Signature** : l'APK « release » est signé avec la **clé de débogage du modèle Android d'Expo** (`android/app/debug.keystore` du modèle `expo-template-bare-minimum`, copié par
`expo prebuild`), la même à chaque build : chaque nouvel APK s'installe donc par-dessus le précédent. Cette clé est publique (la même
pour tous les projets générés) : n'importe qui peut signer un APK qui s'installerait par-dessus. **N'installez DualCast Translate que
depuis les versions de ce dépôt.** Passer à une clé privée obligerait chaque utilisateur à désinstaller l'app une fois.

Entretien : Dependabot (`.github/dependabot.yml`) propose chaque semaine les mises à jour des actions GitHub (épinglées par SHA)
et des paquets npm ; les montées de version d'Expo / React Native se font à la main (`npx expo install --fix`).
`npm run lint` (ESLint, config Expo) et `npm run format:check` (Prettier) existent mais ne sont pas encore dans la CI.

## Statut

Vérifié ici : tests unitaires (12), bundle Metro Android, `expo-doctor`, prébuild Android.
**Non vérifié sur appareil** (pas de téléphone dans cet environnement) : latence réelle, comportement Bluetooth iOS/Android,
détection du micro intégré (`AudioManager.getDevicesInfo` renvoie des catégories propres à chaque OS).

## Pistes suivantes

- ~~Traduire les résultats `is_final` au fil de l'eau~~ → fait : chaque phrase validée est traduite et lue pendant que la personne parle encore (`TranslationEngine.enqueue`).
- ~~TTS en streaming, historique, voix par langue, mains libres~~ → fait (voir plus haut), à valider sur appareil.
- Historique persistant (nécessite un stockage fichier), détection de langue plus robuste en mains libres.


## Doubao: language of the sound and cost counter

- **Language spotted on the sound.** Doubao's sessions each hear one fixed language and write text of their own, so the transcripts cannot always tell which language was spoken (a direction then replays the speech it just heard). When a Deepgram key is set, a small extra stream (`src/services/live/LanguageSpotter.js`, Nova-3, ≈ $0.0077/min) listens to the same microphone audio in the non-Chinese language of the pair: confident words → that language is spoken (the direction that outputs it is muted, the one that starts from it translates); speech with no confident word → the verdict is dropped, so a Chinese answer is never muted by the English heard just before. It is optional (no key, a refusal → the app goes on without it) and journals each change (`langue du son : …`).
- **Cost counter.** 📊 counts Doubao seconds sent (per session) and voice received, with BytePlus's own conversion (docs.byteplus.com, Live Interpretation): input audio ≈ 6.25 tokens/s at $12 per million (≈ $0.0045/min), output audio ≈ 25 tokens/s at $46 per million (≈ $0.069/min). Both directions' voices are billed whether played or muted, so the output voice dominates the bill; both prices can be changed in 📊.

## Navigation, text translator and AI tools

- **Bottom tabs**: Voix (the live translator), Texte, Outils, Réunions, Réglages, and a button that cycles the theme **Auto → Clair → Sombre** (saved per user; the settings screen keeps the same choice).
- **Texte** (`TextScreen`): type or paste, translate between the two languages of the app (DeepL when its key is set, else a language model through OpenRouter), swap, share/copy. DeepL characters / OpenRouter tokens are counted in 📊.
- **Outils** (`ToolsScreen`, prompts in `src/utils/tools.js`): rewrite (with tone), grammar check, e-mail assistant, reply ideas, cultural guide, business phrases, quick emergency phrases, synonyms. They use a quick OpenRouter model (the newest Claude Haiku, else Gemini Flash, or the model chosen for meeting minutes) and need the OpenRouter key.

## Design system

- **Look**: a « Midnight » dark theme (near-black, one indigo accent) and a « Daylight » light theme (Apple-like grouped grey, white cards); tokens in `src/theme/index.js` (colours, `RADIUS`, `SPACE`, `cardShadow`), shared primitives in `src/components/ui.js` (large title, card, icon badge, gradient primary button, pill).
- **Typeface**: Inter (`@expo-google-fonts/inter`), applied through the `Text` / `Plain` / `TextInput` wrappers (`src/theme/fonts.js` maps a `fontWeight` to the right font file on Android).
- **Icons**: vector line icons drawn in `src/components/Icon.js` with `react-native-svg` (no emoji, no icon font).
- **App icon**: indigo → violet gradient with a five-bar waveform and a sparkle (`assets/`, generated from SVG).

### Voice screen, settings and minutes (second design pass)

- **Voice**: telemetry bar (service + delay of the last translated sentence, in monospace), segmented mode control (Manuel / Auto / Mains libres), **face-to-face** layout (top card upside down, two people around a phone lying flat) or **side-by-side** (both cards upright, one reader), hands-free microphone hub with a pulse while listening, action dock between the two cards (`src/components/VoiceBar.js`, `src/utils/voiceUi.js`).
- **Settings**: cards, microphone sensitivity as a continuous slider (×1–×32, log scale; Auto switch), microphone chosen in a dropdown sheet, long explanations folded behind « Plus d'informations ».
- **Minutes**: the model's Markdown is cut into blocks (summary, decisions, actions with owner/due tags, risks in amber, « à confirmer » tags; `src/utils/minutesView.js`, `src/components/MinutesBlocks.js`), a sticky bottom bar (Share / PDF / Word), speakers with talk-time bars, deleting kept apart (header, with confirmation).

### Scrollable zones

Each zone of the voice screen shows the whole conversation of the session as seen from its side (what this side said in italics, what it heard in bold, then the live text larger at the end — `src/utils/zoneLog.js`). The finger scrolls back through it; while the view is at the end it follows the new text, once scrolled up it stays put and a « Direct » pill brings it back.

### Voice speed

Settings → Voix → « Vitesse de la voix traduite »: 0.8× … 2× (step 0.05), **pitch unchanged**. A streaming WSOLA time-scale modifier (`src/utils/timeStretch.js`) runs on the PCM before it is played, in the headset path (`AudioRoutingService`) and the phone-speaker path (`SpeakerPlayer`), for every service. It costs a few milliseconds of CPU per second of audio and adds about 30 ms of latency; at 1× it is a pass-through.

## Web version (PWA) — iPhone, Android, desktop

The same app runs in a browser and installs on an iPhone without an Apple developer account: open the site in **Safari → Share → « Sur l'écran d'accueil »**.

- **Build**: `npx expo export --platform web --output-dir dist-web && node scripts/web-postbuild.mjs dist-web` (workflow `web-pwa.yml`: zip on the `latest-web` release, and GitHub Pages when enabled). Served over HTTPS (the microphone needs it).
- **Same code, web adapters** (`*.web.js`): microphone (`audioRecorder.web.js`, getUserMedia), keys in `localStorage` (`secureStore.web.js`, unencrypted, this device only), meeting audio in IndexedDB (`blobStore.web.js`), PDF through the print dialog and Word/journal as shared/downloaded files (`DocumentExport.web.js`), screen kept on with the Wake Lock (`BackgroundService.web.js`), dialogs drawn by `AlertHost` (react-native-web's `Alert` does nothing).
- **Browser limits** (cannot be fixed in code): the page must stay in front with the screen on (the microphone stops when the screen locks); no headset/speaker split (stereo A left / B right works with a headset); iOS asks for the microphone again at each launch; no Android-style notification.
- **DeepL and Doubao** need the small relay in `proxy/` (a Cloudflare Worker on your own account, see `proxy/README.md`) because a web page cannot call DeepL (CORS) nor send the `X-Api-Key` header on a WebSocket. Everything else (Gemini live, OpenAI live, Mistral live, Deepgram, ElevenLabs, OpenRouter) is called directly. **Not verified against the real services**: only the browser side was tested here (rendering of every screen, microphone → Gemini socket → error dialog with a fake key).

## Fiches de mots (onglet Texte → « Mot »)

Un mot ou une courte phrase en langue A donne une fiche : sa traduction en langue B (DeepL, ou un modèle de langage sans clé DeepL), sa prononciation écrite et un fichier audio. La prononciation vient de la clé OpenRouter (trois styles : écriture facile à lire, alphabet latin — pinyin, romaji… — ou API), l'audio d'ElevenLabs avec la voix réglée pour la langue. « Enregistrer » garde la fiche (et son audio, sur le téléphone) dans la liste « Mots enregistrés » ; chaque mot peut être réécouté (normal ou lent), partagé en fichier audio WAV ou en texte, ou supprimé. Dans la version web, l'audio n'est pas gardé : il est régénéré à la demande.

## Traduction d'une photo (onglet Texte → « Photo »)

Photo prise avec la caméra ou image de la galerie (recadrable) : un modèle de langage qui lit les images (via la clé OpenRouter) en extrait chaque morceau de texte et le traduit dans la langue B. Chaque ligne peut être envoyée vers l'onglet « Mot » pour obtenir sa fiche (prononciation, audio), et le tout se partage en texte. Nouvelle dépendance native : `expo-image-picker` (permissions caméra et photos déclarées dans `app.json`). Fonctionne aussi dans la version web.

## Caméra en direct (onglet Texte → « Direct »)

La caméra prend une image environ chaque seconde ; le téléphone lit le texte (ML Kit, hors ligne : alphabet latin, chinois, japonais, coréen, devanagari), les textes nouveaux sont traduits en une seule requête (DeepL, ou un modèle de langage sans clé DeepL) et la traduction est dessinée sur le texte d'origine. Les traductions déjà obtenues sont gardées en mémoire (un texte n'est traduit qu'une fois), le résultat est lissé d'une image à l'autre, « Figer » arrête la prise d'images en gardant l'affichage, et toucher une traduction l'ouvre en fiche de mot. Nouvelles dépendances natives : `expo-camera` et `@react-native-ml-kit/text-recognition` (APK plus lourd). Non disponible dans la version web (onglet Photo à la place).

## Petits réglages de la voix et du design

- **Voix de Gemini** (Réglages → Traduction, stratégie Gemini live) : liste des 30 voix prédéfinies de Google. Le modèle de traduction est en préversion et rien ne prouve qu'il accepte une voix choisie : si le service la refuse au démarrage, la session réessaie seule sans voix et le journal le dit. OpenAI ne propose aucun choix de voix pour sa traduction en direct (rien dans sa documentation).
- **Rattrapage automatique du retard** (Réglages → Voix, activé par défaut) : une phrase qui a dû attendre la précédente est lue plus vite (+0,12 par seconde de retard au-delà de 1 s, au plus +0,5, jamais au-delà de ×1,6 ; la vitesse choisie n'est jamais baissée). Avec les services en direct, l'accélération est « à réserve » : elle ne joue que lorsque de la voix s'est accumulée en attente (un tour de parole qui déborde), monte progressivement (+0,05 par 100 ms, +0,5 au plus, ×1,6 au plus) et redescend à la vitesse choisie quand la réserve fond ; sans réserve, elle ne démarre jamais (c'était la cause des coupures : une vitesse fixe vidait la voix plus vite qu'elle n'arrivait).
- **Second accent cyan** : les résultats produits pour vous (prononciations, traductions de photo, étiquettes de la caméra) sont en cyan ; l'indigo reste celui des actions.

## Corrections après le journal du 15 novembre

- **Doubao, anglais entendu avec le français/chinois** : quand on parle chinois (ou japonais, coréen), la session fr→zh répondait parfois en anglais ; le filtre ne coupait que les sorties chinoises, l'anglais passait comme une « traduction ». Désormais une direction qui doit écrire du chinois reste muette si la parole n'est pas dans sa langue de départ, et un texte qui n'est pas dans la langue cible n'est jamais lu. Quand Deepgram dit « le son n'est pas du français » et qu'il n'y a aucun texte à comparer, la direction fr→zh se tait aussi (fini les fragments de 0,3 s de chinois répété).
- **Coupures avec le rattrapage** : une voix « live » arrive au rythme de la parole ; l'accélérer la vide plus vite qu'elle n'arrive et la hache. Le rattrapage ne s'applique donc plus qu'au mode Classique (phrases générées plus vite que lues).
- **Mistral, transcription muette** : le journal distingue maintenant un micro trop faible (0 s de voix) d'une transcription qui ne répond pas malgré 5 s de voix (crête du micro indiquée) ; dans ce second cas l'application ouvre une nouvelle connexion, une seule fois.

## Mistral : phrases complètes, moins de refus (journal du 16 novembre)

- **Phrases coupées** : en chinois/japonais la transcription n'a pas de ponctuation ; la phrase était coupée après 650 ms de pause (maintenant 950 ms pour le CJK) ou, sans virgule, tous les 32 caractères (maintenant 48, soit une dizaine de secondes de parole). Le prompt du traducteur précise qu'une phrase peut être coupée au milieu d'une pause et qu'il ne doit pas en inventer la fin.
- **Refus de modèles à chaque démarrage** : sur ce compte Mistral, le plus gros modèle est refusé (formule) et les trois autres dépassent la limite de débit dès qu'on les interroge à la suite (la limite est celle du COMPTE, environ une requête par seconde, pas par modèle) : 4 refus en 3 s, puis 5 à 8 s avant la première phrase. Désormais : (1) la mémoire des modèles refusés est gardée sur le téléphone entre deux lancements (un refus de formule dure 6 h, une limite de débit 5 min) ; (2) avec une clé DeepL, une limite de débit renvoie la phrase à DeepL tout de suite au lieu d'interroger les autres modèles à la file.
- Conseil : si votre formule Mistral reste limitée, choisissez « DeepL » comme traducteur Mistral dans les réglages : Mistral ne sert alors qu'à transcrire et à parler.

## Doubao, anglais manquant (journal du 17 novembre)

Quand on parlait chinois avec des mots anglais (« OK », « 2WC », « Didi », « Formlabs »), Deepgram annonçait « anglais » : la traduction anglaise était coupée comme une répétition et l'écho chinois était joué à la place (une dizaine de phrases par réunion). Désormais, l'annonce de Deepgram ne l'emporte plus quand la session dont la langue est latine (anglais) vient d'écrire du chinois : elle ne le fait que si du chinois est parlé. Le rattrapage de la voix monte par paliers de 0,1 (dès 2 s de voix en attente) et redescend de 0,2 quand la réserve fond. Les erreurs Doubao 55000000 (« Server-side generic error » du service de voix, 13 reconnexions en 90 minutes) viennent du service : l'application rouvre la session toute seule.

## Doubao : session muette remplacée (journal du 18 novembre)

Dans une réunion, la session zh→en est restée muette pendant 40 secondes alors que la session en→zh entendait toujours la parole : pas de voix anglaise. Le moteur compte maintenant les textes reçus par chaque sens ; quand un sens n'en a reçu aucun pendant 15 s alors que l'autre en a reçu au moins 4, la session muette est remplacée (au plus une fois par 30 s). Le journal dit « session remplacée ». Le journal indique aussi, à l'ouverture, la vitesse de la voix et si le rattrapage est actif, et pour chaque lecture la réserve de voix maximale vue (« réserve de voix max ») : si le rattrapage ne s'enclenche jamais, ces lignes diront pourquoi (vitesse déjà ≥ ×1,6, rattrapage désactivé, ou pas de réserve).

## Retour en arrière prudent (journal du 18 novembre, build 149)

Après un retour « audio déformé, démarrage très long » : (1) les services en direct jouent de nouveau leur voix à la vitesse choisie, sans rattrapage (le rattrapage reste pour le mode Classique) ; (2) avant de jouer une voix, le moteur audio du téléphone est réveillé ET attendu jusqu'à l'état « running » (le journal montrait « démarrée … moteur audio : suspended »), et un contexte audio bloqué est recréé ; (3) Doubao dit dans le journal si le démarrage est lent : durée d'ouverture du socket et réponse du service. Rappel : 10 reconnexions « Timeout waiting next packet » et une erreur « Audio sending too slow » dans la même réunion viennent de l'envoi du micro vers BytePlus (réseau).

## Voix distordue : gain qui suit la voix (journal du 18 novembre, build 150)

Le gain de la voix en flux était calculé une seule fois sur le premier morceau de la phrase (jusqu'à ×8 si ce début est faible) puis appliqué à tout le reste : une suite forte dépassait la pleine échelle et le limiteur la repliait, d'où un son saturé. Chaque morceau est maintenant amené au niveau voulu ET sous un plafond de crête : le gain baisse tout de suite quand il le faut (jamais d'écrêtage), remonte lentement quand il le peut, et le silence le garde. Le journal indique aussi le volume de voix réglé (« volume ×… »).

## Mistral : phrases coupées et voix chinoise muette (journal du 18 novembre, build 151)

- **Phrases coupées** : « So is it » / « translating good now and can I » / « hear clearly what's going on » étaient traduites séparément (coupure à 650 ms de pause). Un texte qui s'arrête sur un mot qui ne peut pas finir une phrase (article, conjonction, pronom sujet, auxiliaire, « to », « of », virgule) attend maintenant 1,5 s avant d'être coupé ; la pause par défaut passe de 650 à 800 ms.
- **Voix muette vers le chinois** : Mistral n'a pas de voix chinoise, c'est ElevenLabs qui parle ; dans ce journal les traductions chinoises s'affichaient sans voix et sans la moindre ligne d'explication (une demande de voix qui ne répond jamais et que rien ne surveillait). Une demande de voix sans réponse en 10 s est maintenant abandonnée et le journal dit « voix ElevenLabs indisponible pour cette phrase (pas de réponse…) » : la traduction continue, au moins en texte.
- Les refus de débit de Mistral (« Rate limit exceeded » sur les modèles medium, small puis ministral) viennent de la formule gratuite du compte : DeepL a traduit à la place, comme prévu.

## Doubao : connexions mortes détectées en ~15 s (journal du 18 novembre, build 152)

Dans une réunion de 22 minutes, les deux sessions Doubao sont restées mortes 130 secondes (14:33 → 14:35) pendant que le micro entendait une voix, jusqu'à l'erreur « Timeout waiting next packet » envoyée par le service ; au total 13 reconnexions, chacune avec un socket qui met 4 à 9 s à s'ouvrir (réseau). Le moteur remplace maintenant TOUTES les sessions quand le micro a entendu une voix pendant 12 s ou plus (au moins 4 s de voix) sans qu'aucun sens n'ait reçu un seul texte (journal : « connexions remplacées »), en plus de la règle « un sens muet pendant que l'autre entend ». Un simple silence ne déclenche rien.
Conseil réseau : chaque session reçoit tout le micro (2 × 256 kbit/s). Si le réseau est faible, essayer « Connexion faible débit » dans les réglages (n'envoie que la parole).

## Doubao : réseau qui décroche (journal du 18 novembre, build 153)

Sur 49 minutes de réunion, le détecteur a remplacé les connexions une vingtaine de fois (le micro entendait une voix, aucun texte n'arrivait) : le réseau vers BytePlus décroche à répétition, et chaque ouverture de socket prend 3 à 10 s, parfois plus de 20 s. Deux mesures : (1) une session qui n'est pas démarrée au bout de 7 s est abandonnée et redemandée tout de suite (au lieu d'attendre la minute du système) ; (2) après 3 connexions mortes dans la même écoute, le mode « faible débit » s'active tout seul : seule la parole est envoyée (le silence est la plus grande part d'une conversation), ce qui allège l'envoi (« AudioSendSlow »). Le journal dit « ouverture trop lente » et « réseau instable … mode faible débit ».
