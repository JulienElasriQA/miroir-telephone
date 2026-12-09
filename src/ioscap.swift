// ioscap : aperçu, capture et vidéo de l'écran d'un iPhone/iPad branché en USB, sans QuickTime.
// L'iPhone est sélectionné automatiquement (appareil « muxed » exposé par macOS).
// Usage :
//   ioscap list                       nom des appareils détectés (un par ligne)
//   ioscap view                       fenêtre d'aperçu en direct (se ferme avec la fenêtre ou SIGTERM)
//   ioscap shot <fichier.png>         une image de l'écran
//   ioscap record <fichier.mov> [s]   vidéo (image + son) jusqu'à SIGTERM ou la durée max
// Codes de sortie : 0 ok, 2 aucun iPhone, 3 autorisation Caméra refusée, 5 erreur, 6 iPhone débranché, 7 délai dépassé.
import AVFoundation
import Cocoa
import CoreMediaIO

func fail(_ code: Int32, _ msg: String) -> Never {
  FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
  exit(code)
}

// macOS n'expose les écrans d'iPhone aux apps qu'après cette autorisation CoreMediaIO
func enableScreenDevices() {
  var prop = CMIOObjectPropertyAddress(mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
    mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal), mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
  var allow: UInt32 = 1
  CMIOObjectSetPropertyData(CMIOObjectID(kCMIOObjectSystemObject), &prop, 0, nil, UInt32(MemoryLayout<UInt32>.size), &allow)
}

func authorize() {
  switch AVCaptureDevice.authorizationStatus(for: .video) {
  case .authorized: return
  case .notDetermined:
    let sem = DispatchSemaphore(value: 0)
    var ok = false
    AVCaptureDevice.requestAccess(for: .video) { ok = $0; sem.signal() }
    sem.wait()
    if !ok { fail(3, "autorisation Caméra refusée") }
  default: fail(3, "autorisation Caméra refusée")
  }
}

func phones() -> [AVCaptureDevice] {
  AVCaptureDevice.DiscoverySession(deviceTypes: [.external], mediaType: .muxed, position: .unspecified).devices
}

// L'appareil met un instant à apparaître après le branchement : on attend jusqu'à 5 s
func findPhone() -> AVCaptureDevice {
  let end = Date().addingTimeInterval(5)
  repeat {
    if let d = phones().first { return d }
    RunLoop.current.run(until: Date().addingTimeInterval(0.25))
  } while Date() < end
  fail(2, "aucun iPhone détecté (déverrouille-le et accepte « Faire confiance à cet ordinateur »)")
}

func makeSession(_ dev: AVCaptureDevice) -> AVCaptureSession {
  let s = AVCaptureSession()
  do {
    let input = try AVCaptureDeviceInput(device: dev)
    guard s.canAddInput(input) else { fail(5, "entrée iPhone refusée") }
    s.addInput(input)
  } catch { fail(5, "iPhone inaccessible : \(error.localizedDescription)") }
  NotificationCenter.default.addObserver(forName: AVCaptureDevice.wasDisconnectedNotification, object: dev, queue: .main) { _ in exit(6) }
  return s
}

func onSignal(_ handler: @escaping () -> Void) -> [DispatchSourceSignal] {
  [SIGTERM, SIGINT].map { sig in
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler(handler: handler)
    src.resume()
    return src
  }
}

// ---------- shot : une image ----------
final class ShotDelegate: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
  var frames = 0
  let url: URL
  init(_ u: URL) { url = u }
  func captureOutput(_ output: AVCaptureOutput, didOutput sb: CMSampleBuffer, from connection: AVCaptureConnection) {
    frames += 1
    if frames < 4 { return } // les premières images peuvent être noires
    guard let pb = CMSampleBufferGetImageBuffer(sb) else { return }
    let ci = CIImage(cvPixelBuffer: pb)
    guard let cg = CIContext().createCGImage(ci, from: ci.extent),
      let png = NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:]) else { fail(5, "conversion de l'image impossible") }
    do { try png.write(to: url, options: .atomic) } catch { fail(5, "écriture impossible : \(error.localizedDescription)") }
    exit(0)
  }
}

// ---------- record : vidéo ----------
var stopRequested = false
var recordingStarted = false
final class RecDelegate: NSObject, AVCaptureFileOutputRecordingDelegate {
  func fileOutput(_ output: AVCaptureFileOutput, didStartRecordingTo fileURL: URL, from connections: [AVCaptureConnection]) {
    recordingStarted = true
    if stopRequested { output.stopRecording() } // l'arrêt a été demandé pendant le démarrage de la session
  }
  func fileOutput(_ output: AVCaptureFileOutput, didFinishRecordingTo url: URL, from connections: [AVCaptureConnection], error: Error?) {
    let okFlag = (error as NSError?)?.userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool ?? (error == nil)
    exit(okFlag ? 0 : 5)
  }
}

// ---------- view : aperçu ----------
final class ViewDelegate: NSObject, NSWindowDelegate {
  func windowWillClose(_ n: Notification) { _exit(0) }
}

let args = CommandLine.arguments
guard args.count >= 2 else { fail(5, "usage : ioscap list | view | shot <png> | record <mov> [secondes]") }
enableScreenDevices()

switch args[1] {
case "list":
  RunLoop.current.run(until: Date().addingTimeInterval(1.5))
  phones().forEach { print($0.localizedName) }
  exit(0)

case "shot":
  guard args.count == 3 else { fail(5, "usage : ioscap shot <fichier.png>") }
  authorize()
  let dev = findPhone()
  let session = makeSession(dev)
  let out = AVCaptureVideoDataOutput()
  let del = ShotDelegate(URL(fileURLWithPath: args[2]))
  out.setSampleBufferDelegate(del, queue: DispatchQueue(label: "shot"))
  guard session.canAddOutput(out) else { fail(5, "sortie image refusée") }
  session.addOutput(out)
  session.startRunning()
  DispatchQueue.main.asyncAfter(deadline: .now() + 10) { fail(7, "aucune image reçue (iPhone verrouillé ?)") }
  dispatchMain()

case "record":
  guard args.count >= 3 else { fail(5, "usage : ioscap record <fichier.mov> [secondes]") }
  // Gestionnaire d'arrêt installé AVANT le démarrage (qui peut durer plusieurs secondes avec un iPhone)
  var current: AVCaptureMovieFileOutput?
  var stopping = false
  func stopCurrent() {
    stopRequested = true
    if current == nil { fail(7, "arrêt demandé avant le démarrage de l'enregistrement") }
    // isRecording peut rester faux quand une autre session (aperçu) est ouverte : on se fie au signal de démarrage du délégué
    if let m = current, recordingStarted || m.isRecording, !stopping { stopping = true; m.stopRecording() }
  }
  let sigSources = onSignal { stopCurrent() }
  _ = sigSources
  authorize()
  let dev = findPhone()
  let session = makeSession(dev)
  let movie = AVCaptureMovieFileOutput()
  guard session.canAddOutput(movie) else { fail(5, "sortie vidéo refusée") }
  session.addOutput(movie)
  current = movie
  session.startRunning()
  let del = RecDelegate()
  umask(0o077)
  movie.startRecording(to: URL(fileURLWithPath: args[2]), recordingDelegate: del)
  // Aucune image dans les 15 s : iPhone verrouillé ou écran éteint
  DispatchQueue.main.asyncAfter(deadline: .now() + 15) { if !recordingStarted { fail(7, "aucune image reçue (iPhone verrouillé ?)") } }
  // Aucune image reçue (iPhone verrouillé, écran éteint) : pas de fichier, erreur explicite plutôt qu'un faux succès
  if args.count >= 4, let sec = Double(args[3]), sec > 0 { DispatchQueue.main.asyncAfter(deadline: .now() + sec) { stopCurrent() } }
  // Filet de sécurité : un arrêt demandé pendant le démarrage est appliqué dès que l'enregistrement est réellement lancé
  let watch = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in if stopRequested { stopCurrent() } }
  _ = watch
  dispatchMain()

case "view":
  authorize()
  let dev = findPhone()
  let session = makeSession(dev)
  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)
  let dims = CMVideoFormatDescriptionGetDimensions(dev.activeFormat.formatDescription)
  let ratio = dims.width > 0 && dims.height > 0 ? Double(dims.width) / Double(dims.height) : 0.46
  let h: CGFloat = 640
  let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: h * CGFloat(ratio), height: h),
    styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
  win.title = dev.localizedName
  win.contentAspectRatio = NSSize(width: ratio, height: 1)
  let v = NSView(frame: win.contentView!.bounds)
  v.wantsLayer = true
  v.autoresizingMask = [.width, .height]
  let layer = AVCaptureVideoPreviewLayer(session: session)
  layer.videoGravity = .resizeAspect
  layer.frame = v.bounds
  layer.autoresizingMask = [.layerWidthSizable, .layerHeightSizable]
  v.layer?.addSublayer(layer)
  win.contentView = v
  let wd = ViewDelegate()
  win.delegate = wd
  win.center()
  win.makeKeyAndOrderFront(nil)
  app.activate(ignoringOtherApps: true)
  DispatchQueue.global().async { session.startRunning() }
  // Gestionnaire C direct (sûr dans un signal) : AppKit ignore les sources GCD de signaux, et exit() peut rester bloqué tant que la capture tourne
  signal(SIGTERM) { _ in _exit(0) }
  signal(SIGINT) { _ in _exit(0) }
  app.run()

default:
  fail(5, "commande inconnue : \(args[1])")
}
