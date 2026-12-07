# MomCare Mobile (Capacitor Android)

Mobile-optimized Android application for **MOMCARE 360** maternal & fetal health monitoring (ESP32 BLE telemetry, AI Health Assistant, Telegram emergency/medicine alerts, Nearby Hospitals map, and Over-The-Air in-app updates).

## Features Fixed & Added
- **Direct Mobile Chatbot API (Groq & Gemini)**: Calls Groq (`llama-3.3-70b-versatile`) or Google Gemini (`gemini-2.0-flash`) directly via Capacitor native HTTP (`CapacitorHttp`, bypassing WebView CORS), with optional MomCare backend server fallback.
- **Direct Telegram Bot Alerts**: Dispatches Fall Detection, Piezo Pain, 3-Button SOS Emergency, and Medicine Reminders directly via `api.telegram.org` (plus an automatic in-app daily medicine reminder scheduler and a 1-tap Test Message button).
- **Mobile-First UI**: Compact sticky 2-row header, native-style fixed bottom navigation bar, 2-column compact KPI cards, horizontal-scrolling chatbot HUD & quick chips, and responsive charts/modals.
- **In-App Over-The-Air (OTA) Updates**: Native `MomCareUpdater` plugin checks `updates/version.json` on GitHub and downloads + applies `updates/www-bundle.zip` directly inside the app (`v1` → `v2` without reinstalling the APK).

## Configuring API Keys in the App
1. Tap **⚙️ API / Updates** in the top header.
2. Enter your **Groq (`gsk_...`) or Gemini (`AIza...`) API Key** and tap **Save & Test Chatbot**.
3. Enter your **Telegram Bot Token** and **Telegram Chat ID** and tap **Save & Send Test Message**.

## Pushing an In-App Update (`v1` → `v2` without APK Reinstall)
1. Edit your web app files inside `www/`.
2. Package the OTA bundle & bump `updates/version.json`:
   ```bash
   npm run release:ota -- 2.0.0 "Improved vitals & UI"
   ```
3. Push to GitHub:
   ```bash
   git add .
   git commit -m "Release v2.0.0"
   git push origin main
   ```
4. Users with `v1.0.0` installed will automatically see the **Update Available: v2.0.0** banner in the app and can tap **Update Now** to update immediately without reinstalling.

## Building the Android APK
```bash
npm install
npx cap sync android
cd android
gradlew.bat assembleDebug
```
The debug APK is generated at `android/app/build/outputs/apk/debug/app-debug.apk`.
