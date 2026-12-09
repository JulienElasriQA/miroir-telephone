#!/bin/zsh
# Construit « Miroir Téléphone.app » dans build/. Avec --install, la copie dans /Applications (dossier Applications du Mac).
set -euo pipefail

ROOT=${0:A:h}
NAME="Miroir Téléphone"
BUILD="$ROOT/build"
APP="$BUILD/$NAME.app"
VERSION=$(cat "$ROOT/VERSION")

rm -rf "$BUILD"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$BUILD/AppIcon.iconset"

echo "→ Icône"
osascript -l JavaScript "$ROOT/scripts/make-icon.js" "$BUILD/icon-1024.png"
for s in 16 32 128 256 512; do
  sips -z $s $s "$BUILD/icon-1024.png" --out "$BUILD/AppIcon.iconset/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) "$BUILD/icon-1024.png" --out "$BUILD/AppIcon.iconset/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$BUILD/AppIcon.iconset" -o "$APP/Contents/Resources/AppIcon.icns"

echo "→ Bundle"
cp "$ROOT/src/miroir.js" "$APP/Contents/Resources/"
echo "→ Enregistreur micro (micrec)"
# Binaire universel (Apple Silicon + Intel) pour pouvoir partager l'app ; repli sur l'architecture de ce Mac si une cible manque
MR="$APP/Contents/Resources/micrec"
if swiftc -O -target arm64-apple-macos12.0 "$ROOT/src/micrec.swift" -o "$BUILD/micrec-arm64" 2>/dev/null \
   && swiftc -O -target x86_64-apple-macos12.0 "$ROOT/src/micrec.swift" -o "$BUILD/micrec-x86_64" 2>/dev/null; then
  lipo -create "$BUILD/micrec-arm64" "$BUILD/micrec-x86_64" -output "$MR"
elif swiftc -O "$ROOT/src/micrec.swift" -o "$MR" 2>/dev/null; then
  echo "  (binaire micrec pour ce Mac seulement)"
else
  echo "  (swiftc absent : le micro utilisera ffmpeg, avec micro-coupures possibles)"
fi
rm -f "$BUILD/micrec-arm64" "$BUILD/micrec-x86_64"

echo "→ Capture iPhone (ioscap)"
IC="$APP/Contents/Resources/ioscap"
if swiftc -O -target arm64-apple-macos14.0 "$ROOT/src/ioscap.swift" -o "$BUILD/ioscap-arm64" 2>/dev/null \
   && swiftc -O -target x86_64-apple-macos14.0 "$ROOT/src/ioscap.swift" -o "$BUILD/ioscap-x86_64" 2>/dev/null; then
  lipo -create "$BUILD/ioscap-arm64" "$BUILD/ioscap-x86_64" -output "$IC"
elif swiftc -O "$ROOT/src/ioscap.swift" -o "$IC" 2>/dev/null; then
  echo "  (binaire ioscap pour ce Mac seulement)"
else
  echo "  ✗ swiftc absent ou erreur : la capture iPhone sera indisponible" >&2
fi
rm -f "$BUILD/ioscap-arm64" "$BUILD/ioscap-x86_64"
cat >"$APP/Contents/MacOS/miroir" <<'EOF'
#!/bin/zsh
# Lance le panneau JXA. exec garde le PID : le Dock et le menu affichent bien l'app.
# Variables de test neutralisées (mode capture d'écran réservé au développement)
unset MIROIR_SNAPSHOT MIROIR_SNAPSHOT_SETTINGS
export MIROIR_RES="${0:A:h:h}/Resources"
exec /usr/bin/osascript -l JavaScript "$MIROIR_RES/miroir.js" 2>>"$HOME/Library/Logs/MiroirTelephone.log"
EOF
chmod +x "$APP/Contents/MacOS/miroir"

cat >"$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$NAME</string>
  <key>CFBundleDisplayName</key><string>$NAME</string>
  <key>CFBundleIdentifier</key><string>io.github.julienelasriqa.miroir-telephone</string>
  <key>CFBundleExecutable</key><string>miroir</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSCameraUsageDescription</key><string>Miroir Téléphone affiche, capture et filme l’écran de l’iPhone branché en USB.</string>
  <key>NSMicrophoneUsageDescription</key><string>Miroir Téléphone enregistre ta voix pour commenter les vidéos Android.</string>
</dict>
</plist>
EOF

codesign --force --deep --sign - "$APP" 2>/dev/null || echo "  (signature ad hoc ignorée)"
echo "✓ $APP"

if [[ ${1:-} == --dmg ]]; then
  # Image disque à partager : l'app + un raccourci vers Applications + les instructions d'installation
  DIST="$ROOT/dist"; DMG="$DIST/Miroir-Telephone-$VERSION.dmg"; STAGE="$BUILD/dmg"
  mkdir -p "$DIST" "$STAGE"
  cp -R "$APP" "$STAGE/"
  ln -s /Applications "$STAGE/Applications"
  cp "$ROOT/docs/LISEZMOI-DMG.txt" "$STAGE/LISEZMOI.txt"
  rm -f "$DMG"
  hdiutil create -volname "$NAME $VERSION" -srcfolder "$STAGE" -ov -format UDZO -fs HFS+ "$DMG" >/dev/null
  rm -rf "$STAGE"
  echo "✓ $DMG ($(du -h "$DMG" | cut -f1))"
fi

if [[ ${1:-} == --install ]]; then
  # Dossier Applications du Mac (visible dans les réglages de confidentialité), pas ~/Applications
  DEST="/Applications/$NAME.app"
  [ -w /Applications ] || { echo "✗ /Applications non accessible en écriture (compte administrateur requis)" >&2; exit 1; }
  rm -rf "$DEST"
  cp -R "$APP" "$DEST"
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$DEST" || true
  # Ancienne copie dans ~/Applications : supprimée pour éviter deux apps (et deux entrées de confidentialité)
  OLD="$HOME/Applications/$NAME.app"
  [ -d "$OLD" ] && [ ! -L "$OLD" ] && rm -rf "$OLD" && echo "  ancienne copie supprimée : $OLD"
  echo "✓ Installée : $DEST (Spotlight : « Miroir »)"
fi
