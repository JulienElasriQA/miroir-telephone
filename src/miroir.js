// Miroir Téléphone : panneau macOS pour afficher, capturer et filmer un Android (scrcpy)
// et un iPhone (ioscap, capture native) branchés en USB. Écrit en JXA (JavaScript for Automation) + Cocoa.
ObjC.import('Cocoa')
ObjC.import('CoreGraphics')
ObjC.import('Foundation')

const sys = Application.currentApplication()
sys.includeStandardAdditions = true

const HOME = ObjC.unwrap($.NSHomeDirectory())
const RES = ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey('MIROIR_RES')) || null

// ---------- Préférences ----------
const prefs = $.NSUserDefaults.alloc.initWithSuiteName('io.github.julienelasriqa.miroir-telephone')
function pref(key, dflt) {
  const v = prefs.objectForKey(key)
  return v.isNil() ? dflt : ObjC.unwrap(v)
}
const setPref = (key, value) => prefs.setObjectForKey($(value), key)
let OUT = pref('outputDir', HOME + '/Desktop')
let pinned = pref('pinned', true)

// ---------- Utilitaires ----------
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
function sh(cmd) {
  try {
    return sys.doShellScript('export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH; ' + cmd, { alteringLineEndings: false }).trim()
  } catch (e) {
    return null
  }
}
const stamp = () => sh("date '+%Y-%m-%d_%H-%M-%S'")
// Mode silencieux : capture (MIROIR_SNAPSHOT) -> ni son ni notification macOS.
const QUIET = !!ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey('MIROIR_SNAPSHOT'))
const ding = () => { if (!QUIET) sh('afplay /System/Library/Sounds/Glass.aiff >/dev/null 2>&1 &') }
const notify = (title, text) => { if (!QUIET) sh(`osascript -e ${q(`display notification ${JSON.stringify(text)} with title ${JSON.stringify(title)}`)} >/dev/null 2>&1 &`) }
const fileOk = (f) => sh(`test -s ${q(f)} && echo ok`) === 'ok'
const alive = (pid) => !!pid && sh(`kill -0 ${pid} && echo ok`) === 'ok'
// Coupe une commande qui ne répond pas (serveur adb figé, etc.) pour ne jamais geler l'interface
const tmo = (sec, cmd) => `perl -e 'alarm shift; exec @ARGV' ${sec} ${cmd}`
const now = () => Date.now() / 1000
// Crée (700) un dossier de cache, uniquement sous ~/Library/Caches/MiroirTelephone/…, seulement si aucun composant du chemin
// (Library, Caches, MiroirTelephone, dossier) n'est un lien symbolique et si le chemin réel de chacun est exactement
// (HOME réel résolu + chemin attendu). Contrôle avant ET après mkdir ; true si prêt.
function safeDir(d) {
  if (!d.startsWith(HOME + '/Library/Caches/MiroirTelephone/')) return false
  const segs = d.slice(HOME.length + 1).split('/')
  return sh(`umask 077; H=$(cd -P ${q(HOME)} && pwd -P) || exit 1; segs=${q(segs.join(' '))}
    chk() { cur=${q(HOME)}; exp=$H; for g in $segs; do cur="$cur/$g"; exp="$exp/$g"
      if [ -e "$cur" ] || [ -L "$cur" ]; then [ ! -L "$cur" ] && [ "$(cd -P "$cur" && pwd -P)" = "$exp" ] || return 1; fi; done; }
    chk && mkdir -p ${q(d)} && chmod 700 ${q(d)} && chk && [ -d ${q(d)} ] && echo ok`) === 'ok'
}
const fmt = (s) => { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }
const outLabel = () => (OUT === HOME + '/Desktop' ? 'Bureau' : OUT.replace(HOME, '~').split('/').pop())

// ---------- État ----------
const st = {
  hasScrcpy: !!sh('command -v scrcpy'), hasAdb: !!sh('command -v adb'),
  serial: null, androidUnauth: false, mirrorPid: null, mirrorStart: 0, mirrorRetries: 0, recPid: null, recFile: null, finalFile: null, recStart: 0,
  micPid: null, micFile: null, micStart: 0, micName: null, micLost: false, micLog: null, recTimes: null, watchPid: null, merges: [],
  awakePid: null,
  ios: false, iosViewPid: null, iosRec: false, iosRecPid: null, iosTmp: null, iosLog: null, iosStart: 0,
  iosTs: null, iosMicFile: null, iosMicLog: null, iosTimes: null, iosMicPid: null, iosWatchPid: null, iosMicStart: 0,
}

// ---------- Android ----------
function detectAndroid() {
  if (!st.hasAdb) return
  const lines = (sh(tmo(4, 'adb devices')) || '').split('\n').slice(1)
  const ready = lines.filter((l) => /\tdevice$/.test(l)).map((l) => l.split('\t')[0])
  st.serial = ready.includes(st.wifi) ? st.wifi : ready.includes(st.serial) ? st.serial : ready[0] || null
  st.androidUnauth = lines.some((l) => /\tunauthorized$/.test(l))
}

const SCRCPY_LOG = HOME + '/Library/Logs/MiroirTelephone-scrcpy.log'

// Nombre de fenêtres visibles d'un processus (sans permission particulière)
function visibleWindows(pid) {
  try {
    const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16 /* visibles, hors bureau */, 0)))
    return list.filter((w) => w.kCGWindowOwnerPID === Number(pid) && w.kCGWindowLayer === 0).length
  } catch (e) { return -1 }
}

function activatePid(pid) {
  const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pid))
  if (!a.isNil()) a.activateWithOptions(3 /* toutes les fenêtres, au premier plan */)
}

function killMirror() {
  if (alive(st.mirrorPid)) sh(`kill ${st.mirrorPid}; sleep 0.5`)
  st.mirrorPid = null
}

function startMirror(extra) {
  // Réveille l'écran : en veille (Doze), certains Samsung n'envoient aucune image et la fenêtre ne s'ouvre pas
  sh(tmo(3, `adb -s ${q(st.serial)} shell input keyevent KEYCODE_WAKEUP`))
  // Après un échec, bascule sur le tunnel adb « forward » (contourne « Server connection failed »)
  if (st.mirrorRetries > 0 && !/--force-adb-forward/.test(extra || '')) extra = `${extra || ''} --force-adb-forward`
  st.mirrorPid = sh(`scrcpy -s ${q(st.serial)} --stay-awake ${QUALITY[quality].args} ${extra || ''} --window-title 'Android' >>${q(SCRCPY_LOG)} 2>&1 & echo $!`)
  st.mirrorStart = now()
}

// Lancement automatique au branchement
function openAndroid() {
  if (!st.serial || !st.hasScrcpy || alive(st.mirrorPid)) return
  st.mirrorRetries = 0
  startMirror()
}

// Bouton « Miroir » : ramène la fenêtre au premier plan, sinon (fermée, réduite ou figée) relance scrcpy
function showAndroid() {
  if (!st.serial || !st.hasScrcpy) return '❌ Aucun Android prêt'
  if (alive(st.mirrorPid) && visibleWindows(st.mirrorPid) > 0) { activatePid(st.mirrorPid); return '🤖 Miroir Android au premier plan' }
  killMirror()
  st.mirrorRetries = 0
  startMirror()
  return '🤖 Ouverture du miroir Android…'
}

// Surveillance : scrcpy lancé mais sans fenêtre après 15 s (adb figé) → relance ; scrcpy mort au démarrage → erreur
function watchMirror() {
  if (!st.serial || !st.mirrorPid) return
  const age = now() - st.mirrorStart
  if (!alive(st.mirrorPid)) {
    st.mirrorPid = null
    if (age < 30 && st.mirrorRetries < 2) {
      st.mirrorRetries++
      startMirror()
      setStatus('🔄 Connexion au téléphone échouée : nouvel essai…')
    } else if (age < 30) setStatus('❌ Le miroir Android s’est fermé. Détails : ~/Library/Logs/MiroirTelephone-scrcpy.log')
  } else if (age > 15 && age < 60 && visibleWindows(st.mirrorPid) === 0 && st.mirrorRetries < 2) {
    st.mirrorRetries++
    killMirror()
    startMirror()
    setStatus('🔄 Miroir Android bloqué : relance en cours…')
  }
}

// ---------- Fonctions « Pro » : qualité, plein écran, sans fil, envoi de fichiers, partage ----------
const QUALITY = {
  standard: { label: 'Qualité standard', args: '--max-size 1024 --video-bit-rate 4M --max-fps 30' },
  haute: { label: 'Haute qualité', args: '--max-size 1920 --video-bit-rate 12M --max-fps 60' },
  max: { label: 'Qualité max', args: '--video-bit-rate 24M --max-fps 120' },
}
const QKEYS = ['standard', 'haute', 'max']
let quality = QUALITY[pref('quality', 'haute')] ? pref('quality', 'haute') : 'haute'
st.wifi = pref('wifiAddr', '') || null
const isWifi = (s) => !!s && s.includes(':')

function setQuality(i) {
  quality = QKEYS[i] || 'haute'
  setPref('quality', quality)
  if (alive(st.mirrorPid)) { killMirror(); startMirror() }
  return `🎚 ${QUALITY[quality].label} (${QUALITY[quality].args.replace(/--/g, '').replace(/ (\d)/g, ' $1')})`
}

function fullscreenAndroid() {
  killMirror()
  st.mirrorRetries = 0
  startMirror('--fullscreen')
  return '⛶ Plein écran : ⌘F dans le miroir pour en sortir'
}

function deviceIp() {
  const s = q(st.serial)
  return sh(`${tmo(5, `adb -s ${s} shell ip -f inet addr show wlan0`)} | awk '/inet /{print $2}' | cut -d/ -f1 | head -1`) ||
    sh(`${tmo(5, `adb -s ${s} shell ip route`)} | awk '{for(i=1;i<NF;i++) if($i=="src") print $(i+1)}' | head -1`) || null
}

// Passe le téléphone en adb Wi-Fi (port 5555) puis s'y connecte ; un second clic revient à l'USB
function wirelessToggle() {
  if (isWifi(st.serial)) {
    killMirror()
    sh(tmo(5, `adb disconnect ${q(st.serial)}`))
    st.wifi = null; st.serial = null
    setPref('wifiAddr', '')
    return '📶 Mode sans fil désactivé : rebranche le câble USB'
  }
  const ip = deviceIp()
  if (!ip) return '✗ Adresse Wi-Fi introuvable : le téléphone est-il connecté au Wi-Fi ?'
  killMirror()
  sh(tmo(10, `adb -s ${q(st.serial)} tcpip 5555`))
  const addr = `${ip}:5555`
  let ok = false
  for (let i = 0; i < 6 && !ok; i++) { delay(1.5); ok = /connected to/.test(sh(tmo(5, `adb connect ${addr}`)) || '') }
  if (!ok) return `✗ Connexion sans fil impossible (${addr}) : Mac et téléphone sont-ils sur le même réseau ?`
  st.wifi = addr; st.serial = addr
  setPref('wifiAddr', addr)
  st.mirrorRetries = 0
  startMirror()
  return `📶 Sans fil actif (${addr}) : tu peux débrancher le câble`
}

// APK → installé ; autres fichiers → dossier Téléchargements du téléphone (le miroir accepte aussi le glisser-déposer)
function sendFiles() {
  const p = $.NSOpenPanel.openPanel
  p.setCanChooseFiles(true); p.setCanChooseDirectories(false); p.setAllowsMultipleSelection(true)
  p.setPrompt('Envoyer'); p.setMessage('APK : installé sur le téléphone. Autres fichiers : copiés dans Téléchargements.')
  if (Number(p.runModal) !== 1) return ''
  const urls = p.URLs
  let okCount = 0, ko = 0
  for (let i = 0; i < Number(urls.count); i++) {
    const f = ObjC.unwrap(urls.objectAtIndex(i).path)
    setStatus(`⬆️ Envoi de ${f.split('/').pop()}…`)
    const out = /\.apk$/i.test(f)
      ? sh(`${tmo(300, `adb -s ${q(st.serial)} install -r ${q(f)}`)} 2>&1`)
      : sh(`${tmo(600, `adb -s ${q(st.serial)} push ${q(f)} /sdcard/Download/`)} 2>&1`)
    if (out !== null && /\d+ files? pushed|^Success/m.test(out)) okCount++; else ko++
  }
  if (okCount) ding()
  return ko ? `⚠️ ${okCount} fichier(s) envoyé(s), ${ko} en échec` : `✅ ${okCount} fichier(s) envoyé(s) (APK installés, autres dans Téléchargements)`
}

// Partage sur le réseau local : copie la commande qu'un collègue lance pour voir et piloter le téléphone
function shareAndroid() {
  if (!isWifi(st.serial)) return 'ℹ️ Active d’abord le mode sans fil (bouton Wi-Fi) pour partager le téléphone sur le réseau local.'
  const cmd = `scrcpy --tcpip=${st.serial}`
  const pb = $.NSPasteboard.generalPasteboard
  pb.clearContents
  pb.setStringForType($(cmd), $.NSPasteboardTypeString)
  return `🔗 Copié : « ${cmd} ». À lancer sur un poste du même réseau ; le téléphone demandera d’autoriser ce poste.`
}

function androidCapture() {
  const f = `${OUT}/Android_${stamp()}.png`
  sh(`${tmo(15, `adb -s ${q(st.serial)} exec-out screencap -p`)} > ${q(f)}`)
  if (fileOk(f)) { ding(); return '✅ Capture Android enregistrée' }
  sh(`rm -f ${q(f)}`)
  return '❌ Échec de la capture Android'
}

// ---------- Micro du Mac pour les vidéos Android (ffmpeg + avfoundation, fusionné après coup avec la vidéo scrcpy) ----------
// Les micros sont choisis par leur NOM (les index avfoundation changent). Préférence micName : '' = désactivé, absente = défaut.
const MIC_DIR = HOME + '/Library/Caches/MiroirTelephone/micro'
const DEFAULT_MIC = 'Micro MacBook Pro'
const MIC_UNAVAILABLE = '🎙 Micro indisponible : autorise « Miroir Téléphone » dans Réglages Système → Confidentialité → Micro'
const MIC_AWK = String.raw`/audio devices:/{a=1;next} a&&match($0,/\] \[[0-9]+\] /){print substr($0,RSTART+RLENGTH)}`
// Surveille en arrière-plan (40 s max) l'instant où scrcpy crée le MP4 (début de son enregistrement) et celui où ffmpeg crée
// le m4a (début de la voix) : sert à mesurer le décalage entre la vidéo et la voix. (Le journal de scrcpy ne convient pas :
// redirigé vers un fichier, il n'est écrit qu'à la fin.)
const WATCH_PL = 'my ($mp4,$m4a,$out)=@ARGV; my ($r,$m); my $end=time+40; ' +
  'while (time<$end and !($r and $m)) { ' +
  '$r=time if !$r and -e $mp4; ' +
  '$m=time if !$m and -e $m4a; ' +
  'if ($r or $m) { open(O,">",$out.".tmp"); printf O "rec %.3f\nmic %.3f\n",$r||0,$m||0; close O; rename($out.".tmp",$out) } ' +
  'select(undef,undef,undef,0.03) }'
const hasFfmpeg = () => !!sh('command -v ffmpeg')
// Enregistreur natif (micrec) en priorité : ffmpeg/avfoundation perdait ~13 % des échantillons (micro-coupures). ffmpeg reste le repli.
const micRecCmd = (name, file) => MICREC ? `${q(MICREC)} ${q(name)} ${q(file)} ${MIC_MAX_SEC}`
  : `ffmpeg -nostdin -loglevel error -f avfoundation -i ${q(':' + name)} -t ${MIC_MAX_SEC} -ac 1 -c:a aac ${q(file)}`
const MICREC = RES && fileOk(RES + '/micrec') && sh(`[ -x ${q(RES + '/micrec')} ] && echo 1`) ? RES + '/micrec' : null

// Micros détectés par ffmpeg (noms exacts), jamais d'exception : liste vide si ffmpeg est absent
function detectMics() {
  if (!hasFfmpeg()) return []
  const out = sh(`${tmo(8, "ffmpeg -hide_banner -f avfoundation -list_devices true -i ''")} 2>&1 | awk ${q(MIC_AWK)}`) || ''
  return out.split('\n').map((l) => l.trim()).filter(Boolean)
}

// Micro à utiliser : { name } | { off: true } (désactivé) | { missing: true } (choisi mais introuvable)
function micChoice(list) {
  const saved = pref('micName', null)
  if (saved === '') return { off: true }
  if (saved === null) return list.includes(DEFAULT_MIC) ? { name: DEFAULT_MIC } : list.length ? { name: list[0] } : { missing: true }
  return list.includes(saved) ? { name: saved } : { missing: true }
}

const isPid = (p) => /^\d+$/.test(String(p || ''))
const APP_PID = String(Number($.NSProcessInfo.processInfo.processIdentifier))
const MIC_MAX_SEC = 10800 // 3 h max par enregistrement micro
// Chien de garde : ffmpeg ne doit jamais survivre à l'app (Quitter depuis le Dock, Forcer à quitter, crash d'osascript).
// Il vérifie chaque seconde que l'app ET ffmpeg vivent ; si l'app disparaît, SIGTERM à ffmpeg (finalise le m4a), SIGKILL 5 s
// plus tard. Il s'arrête de lui-même dès que ffmpeg se termine. $F = PID de ffmpeg (défini juste avant dans la même commande).
const micWatchdog = (appPid) => `( while kill -0 ${appPid} 2>/dev/null && kill -0 $F 2>/dev/null; do sleep 1; done
  if kill -0 $F 2>/dev/null; then kill -TERM $F 2>/dev/null; i=0
    while [ $i -lt 5 ] && kill -0 $F 2>/dev/null; do sleep 1; i=$((i+1)); done
    kill -0 $F 2>/dev/null && kill -9 $F 2>/dev/null; fi ) </dev/null >/dev/null 2>&1 &`

function androidVideoToggle() {
  if (st.recPid) return stopAndroidVideo()
  const ts = stamp()
  // finalFile = fichier livré dans le dossier de sortie ; recFile = fichier écrit par scrcpy (le cache quand le micro est actif)
  st.finalFile = `${OUT}/Android_${ts}.mp4`
  st.ts = ts
  st.recFile = st.finalFile
  st.micPid = null; st.micFile = null; st.micName = null; st.micLost = false; st.watchPid = null
  const mic = micChoice(detectMics())
  let note = ''
  const cmds = []
  if (mic.name && isPid(APP_PID) && safeDir(MIC_DIR)) {
    st.micName = mic.name
    st.micFile = `${MIC_DIR}/micro_${ts}.m4a`
    st.micLog = `${MIC_DIR}/micro_${ts}.log`
    cmds.push(`umask 077; ${micRecCmd(mic.name, st.micFile)} >/dev/null 2>${q(st.micLog)} & F=$!; echo $F
${micWatchdog(APP_PID)}`)
  } else if (mic.name || mic.missing) note = MIC_UNAVAILABLE
  const hasMic = cmds.length > 0
  if (hasMic) st.recFile = `${MIC_DIR}/video_${ts}.mp4`
  if (hasMic) st.recTimes = `${MIC_DIR}/temps_${ts}.txt`
  // --no-audio : scrcpy 5.0.1 plante (SIGSEGV dans sc_recorder_audio_packet_sink_open) de façon intermittente quand il enregistre
  // aussi l'audio du téléphone. La voix vient du micro du Mac (micrec), fusionnée après coup.
  cmds.push(`scrcpy -s ${q(st.serial)} ${QUALITY[quality].args} --stay-awake --no-audio --no-playback --no-window --record ${q(st.recFile)} >/dev/null 2>&1 & echo $!`)
  if (hasMic) cmds.push(`perl -MTime::HiRes=time -e ${q(WATCH_PL)} ${q(st.recFile)} ${q(st.micFile)} ${q(st.recTimes)} >/dev/null 2>&1 & echo $!`)
  st.micStart = now()
  const pids = (sh(cmds.join('\n')) || '').split('\n').map((l) => l.trim()).filter(isPid)
  st.recStart = now()
  if (hasMic) {
    st.micPid = pids[0] || null
    st.recPid = pids[1] || null
    st.watchPid = pids[2] || null
    if (!st.micPid) { st.micFile = null; note = MIC_UNAVAILABLE }
  } else st.recPid = pids[0] || null
  if (!st.recPid && (st.micPid || st.watchPid)) {
    // scrcpy n'a pas démarré : arrêt de ffmpeg et du watcher, nettoyage des fichiers temporaires
    killRec()
    ;[st.micFile, st.micLog, st.recTimes, st.recTimes && st.recTimes + '.tmp', st.recFile !== st.finalFile && st.recFile].forEach((f) => { if (f) sh(`rm -f ${q(f)}`) })
    st.micPid = null; st.watchPid = null; st.micFile = null
  }
  return st.recPid ? (note || (st.micPid ? '🔴 Vidéo Android + micro en cours…' : '🔴 Vidéo Android en cours…')) : '❌ Impossible de démarrer la vidéo Android'
}

// SIGTERM à scrcpy ET à ffmpeg, puis attente de la fin des deux. SIGTERM (et non SIGINT : un processus lancé en arrière-plan
// par un shell non interactif ignore SIGINT) : scrcpy finalise le MP4, ffmpeg finalise le m4a. Si ffmpeg reste bloqué plus de 4 s
// (autorisation micro en attente), SIGKILL ; pour scrcpy, 30 s.
// Le watcher perl de décalage (st.watchPid) est aussi arrêté ici : il ne doit plus écrire temps_*.txt après l'arrêt.
function killRec() {
  const pids = [st.recPid, st.micPid, st.watchPid].filter(isPid)
  st.watchPid = null
  if (!pids.length) return
  const L = pids.join(' ')
  const mic = isPid(st.micPid) ? st.micPid : ''
  sh(`for p in ${L}; do kill -TERM $p 2>/dev/null; done; i=0
    while [ $i -lt 150 ]; do
      live=0; for p in ${L}; do kill -0 $p 2>/dev/null && live=1; done
      [ $live = 0 ] && break
      if [ $i -eq 20 ] && [ -n "${mic}" ]; then kill -9 ${mic} 2>/dev/null; fi
      i=$((i+1)); sleep 0.2
    done
    for p in ${L}; do kill -0 $p 2>/dev/null && kill -9 $p 2>/dev/null; done; true`)
}

// Livraison : copie src -> dst puis vérifie que dst existe, n'est pas vide et a la même taille (code 0 si tout est bon).
// Seule opération faite dans le dossier de sortie : UNE création (cp). Jamais de renommage ni de suppression là-bas.
// dl crée la destination de façon atomique (noclobber : O_EXCL, refuse un fichier existant ou un lien, même cassé, sans écrire la cible) ; P=1 si cp a échoué après avoir créé un fichier (partiel, non supprimé).
const DELIVER_SH = `dl() { P=0; if [ -e "$2" ] || [ -L "$2" ]; then return 1; fi
  if ( set -C; cat "$1" > "$2" ) 2>/dev/null && [ -s "$2" ] && [ "$(stat -f%z "$1")" = "$(stat -f%z "$2")" ]; then return 0; fi
  [ -e "$2" ] && P=1; return 1; }`
// Livraison synchrone d'une vidéo seule : 'ok' | 'partial' (copie ratée, fichier partiel laissé dans la sortie) | '' (refusée ou ratée)
function deliverNow(src, dst) {
  const r = sh(`${DELIVER_SH}; if dl ${q(src)} ${q(dst)}; then rm -f ${q(src)}; echo ok; elif [ $P = 1 ]; then echo partial; fi`)
  return r || ''
}

// Fusion en arrière-plan (suivie par onTick), ENTIÈREMENT dans le cache : voix + son du téléphone (amix) ou voix seule si la vidéo
// n'a pas de son. Seul le fichier final est copié dans le dossier de sortie (final). Résultats : ok | novoice (vidéo seule livrée,
// m4a et journal gardés dans le cache) | fail (rien n'a pu être livré, tout reste dans le cache).
// Premier essai : amix ; second essai (filtre plus simple) : voix seule réencodée, sans amix ni recalage. Le stderr de ffmpeg est
// gardé dans fusion_<date>.log, supprimé en cas de succès.
function startMerge(video, final, m4a, offset, ts, opts) {
  opts = opts || {}
  const probe = (f, args) => sh(`ffprobe -v error ${args} -of csv=p=0 ${q(f)}`) || ''
  // opts.voiceOnly (iPhone) : la piste audio de la vidéo est ignorée, seule la voix du Mac est gardée
  const hasPhone = !opts.voiceOnly && probe(video, '-select_streams a -show_entries stream=index') !== ''
  const align = offset >= 0 ? `adelay=${Math.round(offset * 1000)}:all=1` : `atrim=start=${(-offset).toFixed(3)},asetpts=PTS-STARTPTS`
  // GAINDB : gain mesuré sur la voix (voir G ci-dessous), remplacé dans le shell. Le limiteur évite toute saturation.
  const micF = `[1:a]aresample=48000,aformat=channel_layouts=stereo,volume=GAINDB,alimiter=limit=0.89,${align}[m]`
  const filter = hasPhone
    ? `${micF};[0:a]aresample=48000,aformat=channel_layouts=stereo[p];[p][m]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.97[a]`
    : `${micF};[m]anull[a]`
  const filterSimple = '[1:a]aresample=48000,aformat=channel_layouts=stereo,volume=GAINDB,alimiter=limit=0.89[a]'
  const tmp = `${MIC_DIR}/fusion_${ts}.mp4`
  const log = `${MIC_DIR}/fusion_${ts}.log`
  const res = m4a.replace(/\.m4a$/, '.res')
  sh(`rm -f ${q(res)}`)
  const ff = tmo(120, `ffmpeg -nostdin -loglevel error -y -i "$V" -i "$M" -filter_complex "$1" -map 0:v:0 -map '[a]' -c:v copy -c:a aac -b:a 160k -movflags +faststart "$T"`)
  sh(`( V=${q(video)}; F=${q(final)}; M=${q(m4a)}; T=${q(tmp)}; L=${q(log)}; R=${q(res)}; F1=${q(filter)}; F2=${q(filterSimple)}
      ${DELIVER_SH}
      ck() { [ -s "$T" ] && ffprobe -v error -show_entries stream=codec_type -of csv=p=0 "$T" | grep -q audio \\
        && ffprobe -v error -show_entries stream=codec_type -of csv=p=0 "$T" | grep -q video \\
        && ffprobe -v error -show_entries format=duration -of csv=p=0 "$T" | awk 'NF && $1+0>0 {ok=1} END{exit !ok}'; }
      mg() { rm -f "$T"; ${ff} 2>>"$L" && ck; }
      : >"$L"
      # Gain de la voix : amène le volume moyen à -16 LUFS (plafond +30 dB, jamais d'atténuation). Silence ou mesure impossible : 0 dB.
      G=$(${tmo(120, `ffmpeg -nostdin -hide_banner -i "$M" -af loudnorm=I=-16:TP=-1.5:print_format=summary -f null -`)} 2>&1 | awk '/Input Integrated:/{i=$3} END{ if (i !~ /^-?[0-9.]+$/ || i < -60) g=0; else g=-16-i; if (g>30) g=30; if (g<0) g=0; printf "%.1f", g }')
      case "$G" in ''|*[!0-9.]*) G=0;; esac
      F1=$(printf %s "$F1" | sed "s/GAINDB/\${G}dB/"); F2=$(printf %s "$F2" | sed "s/GAINDB/\${G}dB/")
      pf() { if [ $P = 1 ]; then echo " partial"; fi; }
      if mg "$F1" || mg "$F2"; then
        if dl "$T" "$F"; then rm -f "$T" "$V" "$M" "$L"; echo ok >"$R"
        else echo "deliverfail$(pf)" >"$R"; fi
      else
        rm -f "$T"; if dl "$V" "$F"; then rm -f "$V"; echo novoice >"$R"; else echo "fail$(pf)" >"$R"; fi
      fi ) >/dev/null 2>&1 &`)
  st.merges.push({ res, t0: now(), video, m4a, log, tmp, final, label: opts.label || 'Android' })
  return hasPhone
}

// Appelée par onTick : fusions terminées → message final
function mergePoll() {
  for (let i = st.merges.length - 1; i >= 0; i--) {
    const m = st.merges[i]
    let r = (sh(`cat ${q(m.res)} 2>/dev/null`) || '').trim()
    if (!r && now() - m.t0 > 600) r = 'timeout'
    if (!r) continue
    st.merges.splice(i, 1)
    sh(`rm -f ${q(m.res)}`)
    ding()
    const part = / partial/.test(r) ? `\nAttention : un fichier partiel a pu être créé dans le dossier de sortie (${m.final}), il n'est pas supprimé par l'app.` : ''
    const k = r.split(' ')[0]
    if (k === 'ok') setStatus(`✅ Vidéo ${m.label} enregistrée avec le son du micro`)
    else if (k === 'novoice') setStatus(`⚠️ Vidéo enregistrée sans la voix (fusion impossible)\nVoix gardée 7 jours : ${m.m4a}\nJournal : ${m.log}`)
    else if (k === 'deliverfail') setStatus(`❌ Livraison impossible dans le dossier de sortie (fichier existant, lecture seule, disque plein…)\nVidéo fusionnée gardée 24 h dans ${m.tmp}\nVidéo sans voix (24 h) : ${m.video}\nVoix gardée 7 jours : ${m.m4a}${part}`)
    else setStatus(`❌ Livraison de la vidéo impossible : fichiers gardés dans ${MIC_DIR} (vidéos 24 h, voix 7 jours)\nJournal : ${m.log}${part}`)
  }
}
// Attend la fin des fusions (quitter l'app, mode vérification)
function mergePump(maxSec) {
  const t = now()
  while (st.merges.length && now() - t < maxSec) { mergePoll(); delay(0.2) }
}

function stopAndroidVideo(disconnected) {
  if (!st.recPid) return ''
  const mic = { file: st.micFile, name: st.micName, lost: st.micLost, active: !!st.micPid, times: st.recTimes, micLog: st.micLog }
  killRec()
  st.recPid = null; st.micPid = null
  const video = st.recFile, final = st.finalFile
  const cached = video !== final // micro actif : scrcpy a écrit dans le cache, la livraison dans le dossier de sortie se fait ici
  const gotVideo = fileOk(video)
  let msg = disconnected ? (gotVideo ? '✅ Vidéo Android enregistrée (appareil déconnecté)' : '❌ Vidéo Android interrompue') : (gotVideo ? '✅ Vidéo Android enregistrée' : '❌ Échec de la vidéo Android')
  let merging = false
  if (gotVideo && cached && mic.file && fileOk(mic.file)) {
    // Un m4a non vide mais corrompu part quand même en fusion : elle échouera, la vidéo seule sera livrée et le m4a gardé dans le cache
    const t = {}
    ;(sh(`cat ${q(mic.times)} 2>/dev/null`) || '').split('\n').forEach((l) => { const [k, v] = l.split(' '); if (k && Number(v) > 0) t[k] = Number(v) })
    // décalage (s) : instant de départ du micro moins instant de départ de l'enregistrement scrcpy ; heures de lancement en repli
    let off = (t.mic || st.micStart) - (t.rec || st.recStart)
    if (!isFinite(off) || Math.abs(off) > 20) off = 0
    startMerge(video, final, mic.file, off, st.ts)
    merging = true
    msg = '⏳ Ajout du son…'
  } else {
    // Pas de fusion : le m4a inutilisable est supprimé du cache, la vidéo du cache (si elle existe) est livrée telle quelle
    if (mic.file) sh(`rm -f ${q(mic.file)}`)
    if (gotVideo && mic.file) msg += '\n' + MIC_UNAVAILABLE
    if (cached) {
      const d = gotVideo ? deliverNow(video, final) : 'ok'
      if (d !== 'ok') msg = `❌ Livraison impossible dans le dossier de sortie (fichier existant, lecture seule, disque plein…) : vidéo gardée 24 h dans ${video}` + (d === 'partial' ? `\nAttention : un fichier partiel a pu être créé dans la sortie (${final}), il n'est pas supprimé par l'app.` : '')
      else if (!gotVideo) sh(`rm -f ${q(video)}`)
    }
  }
  // temps_*.txt (et son .tmp) supprimés après l'arrêt du watcher par killRec
  ;[mic.micLog, mic.times, mic.times && mic.times + '.tmp'].forEach((f) => { if (f) sh(`rm -f ${q(f)}`) })
  st.micFile = null
  if (gotVideo && !merging) ding()
  return msg
}

// Purge du cache micro, uniquement des fichiers ordinaires directement sous MIC_DIR (garde-fou sur le chemin fixe).
// Règle : tout ce qui est temporaire (vidéos video_*.mp4 et fusion_*.mp4, journaux *.log dont fusion_*.log, *.res, temps_*.txt)
// est supprimé au bout de 24 h ; les m4a micro_*.m4a (dont le m4a de repli d'une fusion échouée) au bout de 7 jours.
function purgeOldMic() {
  if (MIC_DIR !== HOME + '/Library/Caches/MiroirTelephone/micro' || !/^\/Users\/[^/]+\/Library\/Caches\/MiroirTelephone\/micro$/.test(MIC_DIR)) return
  const D = q(MIC_DIR)
  sh(`[ -d ${D} ] && [ ! -L ${D} ] && find ${D} -mindepth 1 -maxdepth 1 -type f \\( -name 'video_*.mp4' -o -name 'fusion_*.mp4' -o -name '*.log' -o -name '*.res' -o -name 'temps_*.txt' -o -name 'temps_*.txt.tmp' \\) -mmin +1440 -delete
    [ -d ${D} ] && [ ! -L ${D} ] && find ${D} -mindepth 1 -maxdepth 1 -type f -name 'micro_*.m4a' -mmin +10080 -delete; true`)
}

// ---------- iPhone (ioscap : capture native de l'écran, sans QuickTime) ----------
// L'iPhone est sélectionné automatiquement (appareil d'écran exposé par macOS) : plus de choix manuel dans QuickTime, plus de
// fenêtre QuickTime qui se rouvre. Trois usages : aperçu en direct (processus « view »), capture (« shot »), vidéo (« record »).
const IOSCAP = RES && fileOk(RES + '/ioscap') && sh(`[ -x ${q(RES + '/ioscap')} ] && echo 1`) ? RES + '/ioscap' : null
const IOS_DIR = HOME + '/Library/Caches/MiroirTelephone/ios'
const IOS_MISSING = '❌ Outil iPhone introuvable : relance ./build.sh (ioscap)'
const iosErr = (code) => ({
  '2': '❌ Aucun iPhone détecté : déverrouille-le et touche « Faire confiance à cet ordinateur »',
  '3': '❌ Autorise « Miroir Téléphone » dans Réglages Système → Confidentialité et sécurité → Caméra',
  '6': '❌ iPhone débranché',
  '7': '❌ Aucune image reçue : déverrouille l’iPhone et garde l’écran allumé',
}[String(code)] || '❌ Échec iPhone (code ' + code + ')')

function detectIOS() {
  st.ios = /iPhone|iPad/.test(sh('ioreg -p IOUSB -w0') || '')
}

// Lance ioscap et rend son code de sortie (0 si ok). Arrêt forcé après sec secondes.
function iosRun(args, sec) {
  if (!IOSCAP) return 'missing'
  return sh(`${tmo(sec, `${q(IOSCAP)} ${args}`)} >/dev/null 2>&1; echo $?`)
}

// Aperçu en direct : un processus « view ». Fermer sa fenêtre l'arrête ; il ne se relance que sur demande (bouton Miroir) ou au branchement.
function openIOS() {
  if (!st.ios || !IOSCAP || alive(st.iosViewPid)) return
  st.iosViewPid = sh(`${q(IOSCAP)} view >/dev/null 2>&1 & echo $!`)
}

function showIOS() {
  if (alive(st.iosViewPid)) activatePid(st.iosViewPid)
  else openIOS()
}

function iosCapture() {
  if (!IOSCAP) return IOS_MISSING
  const f = `${OUT}/iPhone_${stamp()}.png`
  const rc = iosRun(`shot ${q(f)}`, 25)
  if (rc === '0' && fileOk(f)) { ding(); return '✅ Capture iPhone enregistrée' }
  sh(`rm -f ${q(f)}`)
  return iosErr(rc)
}

function iosVideoToggle() {
  if (st.iosRec) return stopIOSVideo()
  if (!IOSCAP) return IOS_MISSING
  if (!safeDir(IOS_DIR)) return '❌ Impossible de préparer le dossier de cache iPhone'
  const ts = stamp()
  st.iosTs = ts
  st.iosTmp = `${IOS_DIR}/iPhone_${ts}.mov`
  st.iosLog = `${IOS_DIR}/iPhone_${ts}.log`
  st.iosMicFile = null; st.iosMicLog = null; st.iosTimes = null; st.iosMicPid = null; st.iosWatchPid = null
  // Le son de l'iPhone vidéo vient du micro du Mac (comme pour Android), fusionné après coup avec la vidéo
  const mic = micChoice(detectMics())
  let note = ''
  const cmds = []
  if (mic.name && isPid(APP_PID) && safeDir(MIC_DIR)) {
    st.iosMicFile = `${MIC_DIR}/micro_${ts}.m4a`
    st.iosMicLog = `${MIC_DIR}/micro_${ts}.log`
    st.iosTimes = `${MIC_DIR}/temps_${ts}.txt`
    cmds.push(`umask 077; ${micRecCmd(mic.name, st.iosMicFile)} >/dev/null 2>${q(st.iosMicLog)} & F=$!; echo $F
${micWatchdog(APP_PID)}`)
  } else if (mic.name || mic.missing) note = MIC_UNAVAILABLE
  const hasMic = cmds.length > 0
  cmds.push(`umask 077; ${q(IOSCAP)} record ${q(st.iosTmp)} 10800 >/dev/null 2>${q(st.iosLog)} & echo $!`)
  if (hasMic) cmds.push(`perl -MTime::HiRes=time -e ${q(WATCH_PL)} ${q(st.iosTmp)} ${q(st.iosMicFile)} ${q(st.iosTimes)} >/dev/null 2>&1 & echo $!`)
  st.iosMicStart = now()
  const pids = (sh(cmds.join('\n')) || '').split('\n').map((l) => l.trim()).filter(isPid)
  st.iosStart = now()
  if (hasMic) { st.iosMicPid = pids[0] || null; st.iosRecPid = pids[1] || null; st.iosWatchPid = pids[2] || null } else st.iosRecPid = pids[0] || null
  // La capture démarre en quelques secondes ; si ioscap s'arrête aussitôt (iPhone verrouillé, autorisation refusée), on le dit
  delay(2)
  if (!isPid(st.iosRecPid) || !alive(st.iosRecPid)) {
    const msg = sh(`cat ${q(st.iosLog)} 2>/dev/null | head -1`) || ''
    iosKill()
    ;[st.iosTmp, st.iosLog, st.iosMicFile, st.iosMicLog, st.iosTimes, st.iosTimes && st.iosTimes + '.tmp'].forEach((f) => { if (f) sh(`rm -f ${q(f)}`) })
    st.iosRecPid = null; st.iosMicFile = null
    return `❌ Impossible de démarrer la vidéo iPhone${msg ? ' : ' + msg : ''}`
  }
  st.iosRec = true
  return note || (st.iosMicPid ? '🔴 Vidéo iPhone + micro en cours…' : '🔴 Vidéo iPhone en cours…')
}

// SIGTERM à ioscap (finalise le .mov, jusqu'à 60 s), au micro et au watcher ; micrec est tué au bout de 4 s s'il reste bloqué
function iosKill() {
  const pids = [st.iosRecPid, st.iosMicPid, st.iosWatchPid].filter(isPid)
  const mic = isPid(st.iosMicPid) ? st.iosMicPid : ''
  st.iosMicPid = null; st.iosWatchPid = null
  if (!pids.length) return
  const L = pids.join(' ')
  sh(`for p in ${L}; do kill -TERM $p 2>/dev/null; done; i=0
    while [ $i -lt 300 ]; do
      live=0; for p in ${L}; do kill -0 $p 2>/dev/null && live=1; done
      [ $live = 0 ] && break
      if [ $i -eq 20 ] && [ -n "${mic}" ]; then kill -9 ${mic} 2>/dev/null; fi
      i=$((i+1)); sleep 0.2
    done
    for p in ${L}; do kill -0 $p 2>/dev/null && kill -9 $p 2>/dev/null; done; true`)
}

function stopIOSVideo(disconnected) {
  if (!st.iosRec) return ''
  st.iosRec = false
  iosKill()
  st.iosRecPid = null
  const video = st.iosTmp, micFile = st.iosMicFile, ts = st.iosTs
  const gotVideo = fileOk(video)
  const logMsg = sh(`cat ${q(st.iosLog)} 2>/dev/null | head -1`) || ''
  let msg
  if (!gotVideo) msg = `❌ Vidéo iPhone vide${logMsg ? ' : ' + logMsg : ''}`
  else if (micFile && fileOk(micFile)) {
    const t = {}
    ;(sh(`cat ${q(st.iosTimes)} 2>/dev/null`) || '').split('\n').forEach((l) => { const [k, v] = l.split(' '); if (k && Number(v) > 0) t[k] = Number(v) })
    // décalage (s) : départ du micro moins départ du fichier vidéo (la vidéo démarre quelques secondes après le micro : valeur négative)
    let off = (t.mic || st.iosMicStart) - (t.rec || st.iosStart)
    if (!isFinite(off) || Math.abs(off) > 30) off = 0
    startMerge(video, `${OUT}/iPhone_${ts}.mp4`, micFile, off, ts, { voiceOnly: true, label: 'iPhone' })
    msg = '⏳ Ajout du son…'
  } else {
    // Pas de micro utilisable : la vidéo est livrée telle quelle (sans son)
    if (micFile) sh(`rm -f ${q(micFile)}`)
    const r = deliverNow(video, `${OUT}/iPhone_${ts}.mov`)
    msg = r === 'ok' ? (disconnected ? '✅ Vidéo iPhone enregistrée (iPhone débranché)' : '✅ Vidéo iPhone enregistrée (sans son)') + (micFile ? '\n' + MIC_UNAVAILABLE : '')
      : `⚠️ Vidéo iPhone gardée 24 h dans ${video} (copie impossible dans le dossier de sortie)`
    if (r === 'ok') ding()
  }
  ;[st.iosMicLog, st.iosTimes, st.iosTimes && st.iosTimes + '.tmp'].forEach((f) => { if (f) sh(`rm -f ${q(f)}`) })
  if (!/Ajout du son/.test(msg) && gotVideo) sh(`rm -f ${q(st.iosLog)}`)
  st.iosMicFile = null
  return msg
}

// Purge : vidéos et journaux iPhone laissés dans le cache depuis plus de 24 h
function purgeOldIos() {
  if (IOS_DIR !== HOME + '/Library/Caches/MiroirTelephone/ios' || !/^\/Users\/[^/]+\/Library\/Caches\/MiroirTelephone\/ios$/.test(IOS_DIR)) return
  sh(`[ -d ${q(IOS_DIR)} ] && [ ! -L ${q(IOS_DIR)} ] && find ${q(IOS_DIR)} -mindepth 1 -maxdepth 1 -type f -mmin +1440 -delete; true`)
}

// ---------- Interface ----------
const W = 380, H = 468, CW = W - 32, CH = 116, CHA = 160
const COLORS = {
  green: $.NSColor.systemGreenColor, orange: $.NSColor.systemOrangeColor,
  red: $.NSColor.systemRedColor, gray: $.NSColor.tertiaryLabelColor, blue: $.NSColor.systemBlueColor,
}
const rect = (x, y, w, h) => $.NSMakeRect(x, y, w, h)

ObjC.registerSubclass({
  name: 'MiroirController',
  superclass: 'NSObject',
  protocols: ['NSWindowDelegate', 'NSApplicationDelegate'],
  methods: {
    // le tag arrive en objet Cocoa : conversion obligatoire
    'click:': { types: ['void', ['id']], implementation: (sender) => safe(() => onClick(Number(sender.tag))) },
    'tick:': { types: ['void', ['id']], implementation: () => safe(onTick) },
    'quitApp:': { types: ['void', ['id']], implementation: () => safe(quit) },
    'windowWillClose:': { types: ['void', ['id']], implementation: () => safe(quit) },
    // Quitter depuis le Dock, déconnexion, redémarrage : nettoyage (ffmpeg, scrcpy, fusions…) puis NSTerminateNow (1).
    // quit(true) n'appelle pas NSApp.terminate : pas de boucle. Si quit() est déjà en cours (c'est lui qui a appelé
    // terminate), quit(true) ne fait rien et l'app se termine.
    'applicationShouldTerminate:': { types: ['unsigned long', ['id']], implementation: () => { safe(() => quit(true)); return 1 } },
  },
})
const ctrl = $.MiroirController.alloc.init

function safe(fn) {
  try { fn() } catch (e) { console.log('Erreur : ' + e) }
}

function sym(name, size, weight) {
  let img = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription(name, $())
  if (img.isNil()) return null
  if (size) img = img.imageWithSymbolConfiguration($.NSImageSymbolConfiguration.configurationWithPointSizeWeight(size, weight || 0))
  return img
}

function mkLabel(parent, text, frame, opts) {
  opts = opts || {}
  const l = opts.wrap ? $.NSTextField.wrappingLabelWithString(text) : $.NSTextField.labelWithString(text)
  l.setFrame(frame)
  l.setFont($.NSFont.systemFontOfSizeWeight(opts.size || 13, opts.weight || 0))
  if (opts.color) l.setTextColor(opts.color)
  if (!opts.wrap) l.setLineBreakMode(4) // tronque en fin de ligne
  parent.addSubview(l)
  return l
}

function mkImage(parent, frame, img, tint) {
  const v = $.NSImageView.alloc.initWithFrame(frame)
  if (img) v.setImage(img)
  if (tint) v.setContentTintColor(tint)
  parent.addSubview(v)
  return v
}

function mkButton(parent, title, symbol, frame, tag, key, tip) {
  const b = $.NSButton.alloc.initWithFrame(frame)
  b.setBezelStyle(1)
  b.setTitle(title)
  const img = symbol && sym(symbol, 13, 0.23)
  if (img) { b.setImage(img); b.setImagePosition(title ? 7 /* à gauche du titre */ : 1 /* image seule */); b.setImageHugsTitle(true) }
  b.setTarget(ctrl); b.setAction('click:'); b.setTag(tag)
  if (key) { b.setKeyEquivalent(key); b.setKeyEquivalentModifierMask(1 << 20 /* ⌘ */) }
  if (tip) b.setToolTip(tip)
  parent.addSubview(b)
  return b
}

function mkIconButton(parent, symbol, frame, tag, tip) {
  const b = $.NSButton.alloc.initWithFrame(frame)
  b.setBordered(false)
  b.setImage(sym(symbol, 15, 0.23))
  b.setImagePosition(1 /* image seule */)
  b.setContentTintColor($.NSColor.secondaryLabelColor)
  b.setTarget(ctrl); b.setAction('click:'); b.setTag(tag)
  b.setToolTip(tip)
  parent.addSubview(b)
  return b
}

function mkCard(parent, y, h) {
  const box = $.NSBox.alloc.initWithFrame(rect(16, y, CW, h))
  box.setBoxType(4) // personnalisé
  box.setTitlePosition(0)
  box.setCornerRadius(14)
  box.setBorderWidth(1)
  box.setBorderColor($.NSColor.separatorColor)
  box.setFillColor($.NSColor.controlBackgroundColor.colorWithAlphaComponent(0.6))
  box.setContentViewMargins($.NSMakeSize(0, 0))
  parent.addSubview(box)
  return box.contentView
}

// Carte d'un appareil : icône, nom, pastille d'état, bouton « afficher », boutons capture / vidéo
function mkDevice(parent, y, h, title, icon, tint, tags, keys) {
  const c = mkCard(parent, y, h)
  mkImage(c, rect(14, h - 50, 36, 36), sym(icon[0], 26, 0.23) || sym(icon[1], 26, 0.23), tint)
  mkLabel(c, title, rect(58, h - 36, 220, 22), { size: 15, weight: 0.3 })
  const dot = mkImage(c, rect(58, h - 51, 10, 14), sym('circle.fill', 7), COLORS.gray)
  const status = mkLabel(c, '', rect(72, h - 53, CW - 72 - 14, 17), { size: 12, color: $.NSColor.secondaryLabelColor })
  const bw = (CW - 28 - 16) / 3, by = h - 104
  const show = mkButton(c, 'Miroir', 'macwindow', rect(14, by, bw, 34), tags[2], keys[2], `Afficher la vue miroir, contrôle clavier et souris (⌘${keys[2]})`)
  const cap = mkButton(c, 'Capture', 'camera', rect(22 + bw, by, bw, 34), tags[0], keys[0], `Capture d’écran (⌘${keys[0]})`)
  const vid = mkButton(c, 'Vidéo', 'record.circle', rect(30 + 2 * bw, by, bw, 34), tags[1], keys[1], `Démarrer / arrêter la vidéo (⌘${keys[1]})`)
  return { c, dot, status, show, cap, vid, key: keys[1] }
}

// Ligne d'options Android : qualité + sans fil, plein écran, envoi de fichiers, partage
function mkAndroidTools(c) {
  const pop = $.NSPopUpButton.alloc.initWithFramePullsDown(rect(14, 12, 140, 32), false)
  pop.addItemsWithTitles($(QKEYS.map((k) => QUALITY[k].label)))
  pop.selectItemAtIndex(QKEYS.indexOf(quality))
  pop.setTarget(ctrl); pop.setAction('click:'); pop.setTag(12)
  pop.setToolTip('Qualité du miroir et des vidéos (définition, débit, images/s)')
  c.addSubview(pop)
  const x0 = 162, bw = (CW - 14 - x0 - 3 * 6) / 4
  const mk = (i, symbol, alt, tag, tip) => mkButton(c, '', sym(symbol) ? symbol : alt, rect(x0 + i * (bw + 6), 12, bw, 32), tag, null, tip)
  return {
    pop,
    wifi: mk(0, 'wifi', 'antenna.radiowaves.left.and.right', 13, 'Sans fil : passer en Wi-Fi (puis débrancher le câble). Re-cliquer pour revenir à l’USB.'),
    full: mk(1, 'arrow.up.left.and.arrow.down.right', 'rectangle.expand.vertical', 14, 'Miroir en plein écran (⌘F dans le miroir pour en sortir)'),
    send: mk(2, 'square.and.arrow.up', 'arrow.up.doc', 15, 'Envoyer des fichiers : APK installés, autres fichiers dans Téléchargements. Le glisser-déposer sur le miroir marche aussi.'),
    share: mk(3, 'person.2.wave.2', 'link', 16, 'Partager sur le réseau local : copie la commande pour un collègue (mode sans fil requis)'),
  }
}

const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(
  rect(0, 0, W, H), 1 | 2 | 4 | (1 << 15) /* titrée, fermable, réductible, contenu plein cadre */, $.NSBackingStoreBuffered, false)
win.setTitle('Miroir Téléphone')
win.setTitleVisibility(1)
win.setTitlebarAppearsTransparent(true)
win.setMovableByWindowBackground(true)
win.setReleasedWhenClosed(false)
win.setDelegate(ctrl)

// Coque translucide > « root » (le panneau)
const shell = $.NSVisualEffectView.alloc.initWithFrame(rect(0, 0, W, H))
shell.setMaterial(21) // fond de fenêtre translucide
shell.setBlendingMode(0)
shell.setState(1)
win.setContentView(shell)
const root = $.NSView.alloc.initWithFrame(rect(0, 0, W, H))
shell.addSubview(root)

// En-tête
mkLabel(root, 'Miroir Téléphone', rect(20, H - 62, 240, 24), { size: 18, weight: 0.4 })
mkLabel(root, 'Afficher · piloter · capturer · filmer', rect(20, H - 80, 240, 16), { size: 12, color: $.NSColor.secondaryLabelColor })
const pinBtn = mkIconButton(root, 'pin', rect(W - 48, H - 70, 30, 28), 11, 'Garder au premier plan')
mkIconButton(root, 'gearshape', rect(W - 80, H - 70, 30, 28), 19, 'Paramètres (son des vidéos)')

// Appareils
const A = mkDevice(root, H - 92 - CHA, CHA, 'Android', ['smartphone', 'candybarphone'], COLORS.green, [1, 2, 8], ['1', '2', '5'])
const AT = mkAndroidTools(A.c)
const I = mkDevice(root, H - 92 - CHA - CH - 12, CH, 'iPhone', ['iphone', 'iphone.gen3'], COLORS.blue, [3, 4, 9], ['3', '4', '6'])

// Pied : message d'état puis dossier de sortie
const statusLbl = mkLabel(root, '', rect(20, 46, W - 40, 40), { size: 11.5, wrap: true, color: $.NSColor.secondaryLabelColor })
const folderBtn = mkButton(root, 'Dossier', 'folder', rect(14, 10, 230, 32), 10, null, 'Choisir le dossier où enregistrer captures et vidéos')
mkButton(root, 'Ouvrir', 'arrow.up.forward.square', rect(W - 14 - 120, 10, 120, 32), 7, 'o', 'Ouvrir le dossier (⌘O)')

// ---------- Paramètres (fenêtre séparée, sans délégué : la fermer ne quitte pas l'app) ----------
// Une seule section : Son des vidéos (micro du Mac ajouté aux vidéos Android).
const SW = 360, SH = 190
const settingsWin = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(
  rect(0, 0, SW, SH), 1 | 2, $.NSBackingStoreBuffered, false)
settingsWin.setTitle('Paramètres')
settingsWin.setReleasedWhenClosed(false)
const settingsRoot = settingsWin.contentView

mkLabel(settingsRoot, 'Son des vidéos', rect(20, SH - 38, SW - 40, 18), { size: 13, weight: 0.4 })
// Micro du Mac ajouté aux vidéos Android (préférence micName, '' = désactivé)
const micPop = $.NSPopUpButton.alloc.initWithFramePullsDown(rect(20, SH - 72, SW - 40, 26), false)
micPop.setTarget(ctrl); micPop.setAction('click:'); micPop.setTag(33)
micPop.setToolTip('Micro du Mac enregistré avec les vidéos Android')
settingsRoot.addSubview(micPop)
mkLabel(settingsRoot, 'Ta voix est ajoutée aux vidéos Android et iPhone (micro du Mac).',
  rect(20, 56, SW - 40, 32), { size: 11, wrap: true, color: $.NSColor.tertiaryLabelColor })
mkButton(settingsRoot, 'Fermer', null, rect(SW - 20 - 90, 10, 90, 30), 22, null)

// Choix du menu : '' (Désactivé) puis les micros détectés ; un micro choisi mais absent reste listé « (absent) »
let micChoices = ['']
function micFillPopup() {
  const list = detectMics()
  const saved = pref('micName', null)
  const cur = micChoice(list)
  micChoices = ['', ...list]
  if (saved && !list.includes(saved)) micChoices.push(saved)
  micPop.removeAllItems
  micPop.addItemsWithTitles($(micChoices.map((n, i) => (i === 0 ? 'Désactivé' : list.includes(n) ? n : n + ' (absent)'))))
  micPop.selectItemAtIndex(Math.max(0, cur.off ? 0 : micChoices.indexOf(cur.name || saved || '')))
}

function settingsRefresh() { micFillPopup() }

function openSettings() {
  settingsRefresh()
  settingsWin.setLevel(pinned ? 3 : 0)
  settingsWin.center
  settingsWin.makeKeyAndOrderFront(null)
}

function setStatus(msg) { if (msg) { statusLbl.setStringValue(msg); statusLbl.display } }

function paintDevice(d, color, text, enabled, recording, recStart, mic) {
  d.dot.setContentTintColor(COLORS[color])
  d.status.setStringValue(text)
  d.cap.setEnabled(enabled && !recording)
  d.vid.setEnabled(enabled)
  d.show.setEnabled(enabled)
  d.vid.setTitle(recording ? (mic ? '🎙 ' : '') + fmt(now() - recStart) : 'Vidéo')
  d.vid.setImage(sym(recording ? 'stop.fill' : 'record.circle', 13, 0.23))
  d.vid.setBezelColor(recording ? COLORS.red : $())
  d.vid.setKeyEquivalent(d.key)
}

function render() {
  if (!st.hasScrcpy || !st.hasAdb) paintDevice(A, 'orange', 'scrcpy absent — brew install scrcpy', false, false)
  else if (st.serial && st.recPid) paintDevice(A, 'red', 'Enregistrement en cours', true, true, st.recStart, !!st.micPid)
  else if (st.serial) paintDevice(A, 'green', isWifi(st.serial) ? `Sans fil · ${st.serial}` : `Connecté en USB · ${st.serial}`, true, false)
  else if (st.androidUnauth) paintDevice(A, 'orange', 'Accepte le débogage USB sur le téléphone', false, false)
  else paintDevice(A, 'gray', 'Non branché', false, false)
  const tools = !!st.serial && !st.recPid
  ;[AT.full, AT.send].forEach((b) => b.setEnabled(tools))
  AT.wifi.setEnabled(tools)
  AT.wifi.setContentTintColor(isWifi(st.serial) ? $.NSColor.controlAccentColor : $())
  AT.share.setEnabled(tools && isWifi(st.serial))
  AT.pop.setEnabled(!st.recPid)

  if (st.ios && st.iosRec) paintDevice(I, 'red', 'Enregistrement en cours', true, true, st.iosStart)
  else if (st.ios) paintDevice(I, 'green', 'Connecté', true, false)
  else paintDevice(I, 'gray', 'Non branché', false, false)

  folderBtn.setTitle(`Dossier : ${outLabel()}`)
  pinBtn.setImage(sym(pinned ? 'pin.fill' : 'pin', 15, 0.23))
  pinBtn.setContentTintColor(pinned ? $.NSColor.controlAccentColor : $.NSColor.secondaryLabelColor)
  win.setLevel(pinned ? 3 /* flottante */ : 0)
}

function hint() {
  if (!st.serial && !st.ios) setStatus('Branche un Android (débogage USB activé) ou un iPhone : il est détecté automatiquement.')
  else if (st.ios) setStatus('iPhone détecté. Déverrouille-le : l’aperçu, la capture et la vidéo marchent sans réglage.')
  else setStatus(`Prêt. Fichiers enregistrés dans « ${outLabel()} ».`)
}

// Veille du Mac : empêchée (écran et système) tant qu'un téléphone est branché, pour que le miroir, la capture et les vidéos ne soient pas
// coupés. caffeinate s'arrête de lui-même avec l'app (-w) et dès que plus aucun téléphone n'est branché.
function updateAwake() {
  const want = !!(st.serial || st.ios)
  if (want && !alive(st.awakePid)) st.awakePid = sh(`caffeinate -d -i -w ${APP_PID} >/dev/null 2>&1 & echo $!`)
  else if (!want && st.awakePid) { sh(`kill ${st.awakePid} 2>/dev/null`); st.awakePid = null }
}

// Détection automatique : un appareil qui vient d'être branché ouvre son miroir
let polls = 0
function poll(first) {
  const had = { serial: st.serial, ios: st.ios }
  // Mode sans fil mémorisé : on retente la connexion toutes les ~15 s tant que le téléphone n'est pas vu
  if (st.wifi && st.serial !== st.wifi && polls++ % 5 === 0) sh(tmo(3, `adb connect ${q(st.wifi)}`))
  detectAndroid(); detectIOS()
  updateAwake()
  const newAndroid = st.serial && st.serial !== had.serial
  const newIOS = st.ios && !had.ios
  if (newAndroid) openAndroid()
  if (newIOS) openIOS()
  if (first || newAndroid || newIOS || (had.serial && !st.serial) || (had.ios && !st.ios)) hint()
  render()
}

let ticks = 0
function onTick() {
  ticks++
  // Android débranché pendant une vidéo : scrcpy s'arrête de lui-même
  if (st.recPid && !alive(st.recPid)) setStatus(stopAndroidVideo(true))
  // ffmpeg s'arrête seul (autorisation refusée, micro absent) : la vidéo continue sans micro
  else if (st.recPid && st.micPid && !alive(st.micPid)) {
    st.micPid = null; st.micLost = true
    setStatus(MIC_UNAVAILABLE)
  }
  if (st.iosRec && !alive(st.iosRecPid)) setStatus(stopIOSVideo(true))
  if (st.merges.length) mergePoll()
  if (ticks % 3 === 0) { poll(false); watchMirror() }
  else if (st.recPid || st.iosRec) render()
}

function chooseFolder() {
  const p = $.NSOpenPanel.openPanel
  p.setCanChooseFiles(false); p.setCanChooseDirectories(true); p.setCanCreateDirectories(true)
  p.setPrompt('Choisir'); p.setMessage('Dossier où enregistrer les captures et vidéos')
  p.setDirectoryURL($.NSURL.fileURLWithPath(OUT))
  if (Number(p.runModal) === 1) {
    OUT = ObjC.unwrap(p.URL.path)
    setPref('outputDir', OUT)
    setStatus(`📁 Fichiers enregistrés dans « ${outLabel()} »`)
  }
}

let quitting = false
// viaTerminate : appelé par applicationShouldTerminate: (la terminaison est déjà en cours, ne pas rappeler terminate)
function quit(viaTerminate) {
  if (quitting) return
  quitting = true
  safe(stopAndroidVideo)
  safe(stopIOSVideo)
  safe(() => mergePump(60))
  killMirror()
  if (isPid(st.awakePid)) sh(`kill ${st.awakePid} 2>/dev/null`)
  if (isPid(st.iosViewPid)) sh(`kill ${st.iosViewPid} 2>/dev/null`)
  if (viaTerminate === true) return
  try { $.NSApp.terminate(null) } catch (e) { console.log('Erreur : ' + e); ObjC.import('stdlib'); $.exit(0) }
}

function onClick(tag) {
  if (tag < 23) setStatus('…')
  switch (tag) {
    case 1: setStatus(androidCapture()); break
    case 2: setStatus(androidVideoToggle()); break
    case 3: setStatus('📷 …'); setStatus(iosCapture()); break
    case 4: setStatus(iosVideoToggle()); break
    case 7: sh(`open ${q(OUT)}`); hint(); break
    case 8: setStatus(showAndroid()); break
    case 9: showIOS(); setStatus('🍏 Miroir iPhone au premier plan'); break
    case 10: chooseFolder(); break
    case 12: setStatus(setQuality(Number(AT.pop.indexOfSelectedItem))); break
    case 13: setStatus('📶 …'); setStatus(wirelessToggle()); break
    case 14: setStatus(fullscreenAndroid()); break
    case 15: setStatus(sendFiles()); break
    case 16: setStatus(shareAndroid()); break
    case 19: openSettings(); break
    case 22: settingsWin.orderOut(null); break
    case 33: { const n = micChoices[Math.max(0, Number(micPop.indexOfSelectedItem))]; if (n !== undefined) setPref('micName', n) } break
    case 11: pinned = !pinned; setPref('pinned', pinned); hint(); break
  }
  render()
}

// ---------- Démarrage ----------
const app = $.NSApplication.sharedApplication
app.setActivationPolicy(0)
app.setDelegate(ctrl) // applicationShouldTerminate: (Quitter depuis le Dock, déconnexion)
if (RES) {
  const icon = $.NSImage.alloc.initWithContentsOfFile(RES + '/AppIcon.icns')
  if (!icon.isNil()) app.setApplicationIconImage(icon)
}

// Menu minimal pour ⌘Q
const mainMenu = $.NSMenu.alloc.init
const appItem = $.NSMenuItem.alloc.init
const appMenu = $.NSMenu.alloc.init
const quitItem = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent('Quitter Miroir Téléphone', 'quitApp:', 'q')
quitItem.setTarget(ctrl)
appMenu.addItem(quitItem)
appItem.setSubmenu(appMenu)
mainMenu.addItem(appItem)
// Menu Édition : sans lui, ⌘V / ⌘C / ⌘A ne fonctionnent pas dans les champs de texte
const editItem = $.NSMenuItem.alloc.init
const editMenu = $.NSMenu.alloc.initWithTitle('Édition')
;[['Couper', 'cut:', 'x'], ['Copier', 'copy:', 'c'], ['Coller', 'paste:', 'v'], ['Tout sélectionner', 'selectAll:', 'a']].forEach(([t, a, k]) => {
  editMenu.addItem($.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(t, a, k))
})
editItem.setSubmenu(editMenu)
mainMenu.addItem(editItem)
app.setMainMenu(mainMenu)

render()
hint()
// Position mémorisée, sinon en haut à droite de l'écran principal
const vf = $.NSScreen.mainScreen.visibleFrame
win.setFrameTopLeftPoint($.NSMakePoint(vf.origin.x + vf.size.width - W - 20, vf.origin.y + vf.size.height - 10))
win.setFrameAutosaveName('MiroirTelephone')
// La position mémorisée peut venir d'une version plus petite de la fenêtre : on garde le coin haut-gauche, on remet la taille
const topLeft = $.NSMakePoint(win.frame.origin.x, win.frame.origin.y + win.frame.size.height)
win.setContentSize($.NSMakeSize(W, H))
win.setFrameTopLeftPoint(topLeft)
win.makeKeyAndOrderFront(null)
app.activateIgnoringOtherApps(true)
// Mode vérification : MIROIR_SNAPSHOT=fichier.png écrit le rendu de la fenêtre puis quitte
// Variante : MIROIR_SNAPSHOT_SETTINGS=1 (fenêtre Paramètres ouverte)
const penv = (k) => ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey(k))
const snap = penv('MIROIR_SNAPSHOT')
if (snap) {
  let target = win
  if (penv('MIROIR_SNAPSHOT_SETTINGS')) { settingsRefresh(); settingsWin.makeKeyAndOrderFront(null); target = settingsWin }
  delay(0.5)
  target.contentView.layoutSubtreeIfNeeded
  const v = target.contentView.superview, b = v.bounds
  const rep = v.bitmapImageRepForCachingDisplayInRect(b)
  v.cacheDisplayInRectToBitmapImageRep(b, rep)
  rep.representationUsingTypeProperties(4, $()).writeToFileAtomically(snap, true)
  ObjC.import('stdlib')
  $.exit(0)
}
purgeOldMic()
purgeOldIos()
poll(true)
$.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(1, ctrl, 'tick:', $(), true)
app.run
