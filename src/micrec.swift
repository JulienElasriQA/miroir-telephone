// micrec : enregistre un micro du Mac en AAC (.m4a), sans perte d'échantillons.
// Remplace ffmpeg/avfoundation, qui laissait tomber ~13 % des échantillons (micro-coupures) dès que la machine était chargée.
// Usage : micrec <nom exact du micro> <fichier.m4a> <durée max en secondes>
// Arrêt : SIGTERM / SIGINT (finalise le fichier) ou fin de la durée max. Codes de sortie : 0 ok, 2 micro introuvable,
// 3 autorisation micro refusée, 4 micro déconnecté en cours d'enregistrement, 5 erreur de démarrage ou d'écriture.
import AVFoundation
import CoreAudio

func fail(_ code: Int32, _ msg: String) -> Never {
  FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
  exit(code)
}

let args = CommandLine.arguments
guard args.count == 4, let maxSec = Double(args[3]), maxSec > 0 else { fail(5, "usage : micrec <micro> <fichier.m4a> <secondes>") }
let micName = args[1]
let outURL = URL(fileURLWithPath: args[2])

// Autorisation micro (invite système la première fois)
switch AVCaptureDevice.authorizationStatus(for: .audio) {
case .authorized: break
case .notDetermined:
  let sem = DispatchSemaphore(value: 0)
  var granted = false
  AVCaptureDevice.requestAccess(for: .audio) { granted = $0; sem.signal() }
  sem.wait()
  if !granted { fail(3, "autorisation micro refusée") }
default: fail(3, "autorisation micro refusée")
}

// Recherche du micro par son nom (les identifiants changent, le nom reste)
func inputDevice(named name: String) -> AudioDeviceID? {
  var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr else { return nil }
  var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
  guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else { return nil }
  for id in ids {
    var nameAddr = AudioObjectPropertyAddress(mSelector: kAudioObjectPropertyName, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var cfName: Unmanaged<CFString>?
    var nsize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(id, &nameAddr, 0, nil, &nsize, &cfName) == noErr, let n = cfName?.takeRetainedValue() as String?, n == name else { continue }
    var inAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamConfiguration, mScope: kAudioDevicePropertyScopeInput, mElement: kAudioObjectPropertyElementMain)
    var csize: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(id, &inAddr, 0, nil, &csize) == noErr, csize > 0 else { continue }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(csize), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { raw.deallocate() }
    guard AudioObjectGetPropertyData(id, &inAddr, 0, nil, &csize, raw) == noErr else { continue }
    let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
    if list.reduce(0, { $0 + Int($1.mNumberChannels) }) > 0 { return id }
  }
  return nil
}

guard var devID = inputDevice(named: micName) else { fail(2, "micro introuvable : \(micName)") }

let engine = AVAudioEngine()
let input = engine.inputNode
if let au = input.audioUnit {
  let st = AudioUnitSetProperty(au, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &devID, UInt32(MemoryLayout<AudioDeviceID>.size))
  if st != noErr { fail(5, "impossible de sélectionner le micro (\(st))") }
}
let fmt = input.outputFormat(forBus: 0)
if fmt.sampleRate <= 0 || fmt.channelCount == 0 { fail(5, "format micro invalide") }

umask(0o077)
var file: AVAudioFile?
let lock = NSLock()
var writeError = false

// Le fichier est créé au premier échantillon reçu : sa date de création marque le début réel de la voix
// (l'app s'en sert pour recaler la voix sur la vidéo).
input.installTap(onBus: 0, bufferSize: 8192, format: fmt) { buf, _ in
  lock.lock(); defer { lock.unlock() }
  do {
    if file == nil {
      file = try AVAudioFile(forWriting: outURL, settings: [
        AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: fmt.sampleRate, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 96000,
      ])
    }
    try file?.write(from: buf)
  } catch { writeError = true }
}

func finish(_ code: Int32) -> Never {
  engine.stop()
  input.removeTap(onBus: 0)
  lock.lock(); file = nil; lock.unlock() // libère le fichier : finalise le conteneur m4a
  exit(writeError && code == 0 ? 5 : code)
}

do { try engine.start() } catch { fail(5, "démarrage du micro impossible : \(error.localizedDescription)") }

var sources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
  signal(sig, SIG_IGN)
  let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
  src.setEventHandler { finish(0) }
  src.resume()
  sources.append(src)
}

// Micro débranché ou changement de configuration audio : on finalise ce qui existe et on le signale par le code de sortie
// (si le micro est toujours là, c'est un simple changement de configuration, notamment au démarrage : on relance le moteur)
NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { _ in
  guard inputDevice(named: micName) != nil else { finish(4) }
  if !engine.isRunning { do { try engine.start() } catch { finish(4) } }
}

DispatchQueue.main.asyncAfter(deadline: .now() + maxSec) { finish(0) }
dispatchMain()
