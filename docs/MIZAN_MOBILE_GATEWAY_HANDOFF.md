# Mizan Mobile Gateway handoff

## Scope

This pilot links an Android SIM to the existing Mizan Voice Worker. It uses the upstream GPL Android gateway (v0.4.3 ancestry), Android Telecom and Shizuku. The `mizan` Android flavor has package ID `io.github.sparkcyf.voicesipagent.mizan`. The `sip` flavor retains the upstream SIP path and package ID. Root, a SIP carrier and an additional media server are unnecessary for the Mizan path.

## Android build

On Linux install a compatible JDK (25 was used in Codespaces), Android SDK command-line tools, build tools, NDK, Git, make, C/C++ tools and SWIG 4.3.1. Install Android platform 37.0 and build tools 36.0.0 with SDK Manager. The Gradle 9.6.0 wrapper and AGP version come from the checkout. Set `ANDROID_HOME` to your SDK and accept the Android SDK licenses. From the Android repository:

```sh
sdkmanager 'platforms;android-37.0' 'build-tools;36.0.0' 'build-tools;37.0.0' 'ndk;28.2.13676358' platform-tools
ABIS=arm64-v8a APP_PLATFORM=android-30 sip-pjsua2/native/build-pjsua2.sh
./gradlew :sip:test :gateway:test :app:assembleMizanDebug
apksigner verify --print-certs app/build/outputs/apk/mizan/debug/app-mizan-debug.apk
```

The debug APK is signed by Gradle for test installation. Persistent updates or public distribution require a release key. Build with `:app:assembleMizanRelease` and the existing `vsa.signing.*` Gradle properties; keep signing material outside the repository. Preserve `LICENSE` and `THIRD_PARTY_NOTICES.md`. Publish matching Android source, dependency notices, build scripts and the corresponding source for the shipped GPL components and patches alongside any distributed binary. The shared native SIP module is still packaged in this debug build.

## Worker pilot and enrollment

Run `npm run typecheck`, `node tests/mobile-gateway.test.mjs`, `npm run test:call-cleanup`, `npm run test:hardening` and `npm run assets:check` from the backend checkout. On an authorized test Worker and its test D1 database, apply additive `migration-015.sql` and configure `MOBILE_GATEWAY_TENANTS=mizan-hq`. An empty allowlist disables mobile enrollment and new mobile admissions. Use the same HTTPS origin for device control and WebSocket tickets. No ADB or shell listener is part of the application.

1. In the Mizan tenant portal, open **أجهزة بوابة ميزان** as a current tenant administrator. Add a label and copy the HTTPS origin, device ID and one-time displayed secret.
2. Install the Android APK. Start Shizuku locally, grant the app permission and set **Advanced settings → Call access → Default dialer**, **Audio method → Direct Telephony**, and **Mute earpiece → off** for the reported HONOR X6c configuration. In the app, save the device credential while takeover is off.
3. Enable Takeover and check **Mizan connection**, **Shizuku**, and **Call audio access**. Run Echo incoming calls for a known target (`mizan-loopback`) if needed, then disable it before a Mizan test. Call from a second phone, speak in Egyptian Arabic and check both voice directions and the correct tenant dashboard. Use a non-sensitive test call.
4. Repeat with revoked credentials, Wi-Fi disabled, a provider failure before answer, caller hangup during setup, and takeover off. Check ordinary ringing, role restoration, absence of a leaked session, and stable usage after duplicate closes. Test an in-flight network loss separately.

## Wire and lifecycle

- Android captures signed mono PCM16 in 20 ms frames (8 kHz for this Mizan edition). The upstream Telecom capture clock drives both directions through `MediaBridge`. Android resamples to 16 kHz little-endian PCM for each uplink binary WebSocket message.
- Device control requests to `/api/voice/device/{heartbeat,call,end,event}` use a per-device bearer secret and HMAC-SHA256 over `mizan-device-v1\nMETHOD\nPATH\nTIMESTAMP\nNONCE\nSHA256(body)` using the exact UTF-8 body bytes. The Worker validates freshness and atomically consumes the nonce. D1 stores a digest of the random 256-bit secret. Enrollment, rotation and revocation require current tenant-admin membership. The signed request never selects the tenant. Rotation changes a version bound to pending tickets. A successful heartbeat gives device health; it does not guarantee a future call will be admitted.
- A signed mobile reservation reuses D1 capacity, billing and the existing short-lived single-use voice ticket. The device opens an outbound WSS session at `/agents/mizan-voice-agent/{slug}?session_id=…&call_token=…`. Mobile tickets include device identity and credential version and are checked on claim. D1 permits one concurrent session per device and applies its existing tenant caps. The browser cookie-protected API keeps its own reservation path.
- `audio_format` declares linear16. For mobile, `status: ready` waits for recognition readiness. Telecom answers only after that message. If reservation, socket or readiness fails before answer, Android releases bridge ownership and leaves the call ringing in the phone UI. A connection failure after answer can end that call. A later call can establish a new session after heartbeat recovery.
- Downlink binary frames are standalone PCM WAV containers for streamed speech (commonly 24 kHz) or buffered MP3. The advertised status format is advisory. Android parses WAV, decodes MP3 access units with MediaExtractor/MediaCodec, resamples to the cellular rate, and drains bounded audio on the modem clock. Uplink queue and socket backlog have fixed caps. A local speech threshold can send `interrupt_audio` and discard buffered output; physical echo and threshold behavior require measurement.
- The existing agent handles claimed-session close and usage settlement. Device `end` releases an unclaimed reservation without closing a claimed WebSocket lease. The existing scheduled cleanup bounds lost close events. Session IDs, event IDs and usage settlement are idempotent. Device event data excludes caller numbers and audio. The cellular mode disables browser contact forms and skips transcript recording and learning evaluation for its calls.
- Human intervention is a tenant-authenticated dashboard event that an operator can acknowledge. Any callback is manual using separately authorized contact information or the handset's call history. There is no live transfer, automated dial-out or contact collection. Missed calls are Telecom-observed events received while the app is online. An offline phone can miss events, and transport labels report Android validation rather than measured media quality.

## Recovery

Turn off Takeover and let any active call end. The app attempts to restore the previous dialer. If needed use its **Choose dialer in Settings** action to select the original Phone app. After reboot, restart non-root Shizuku as Android permits and reopen the gateway. If a device is lost, revoke it in the portal. Revoke and rotation block pending and future admissions; already connected calls can finish. Remove the pilot allowlist or roll back the Worker release on the authorized test environment. Leave additive D1 tables intact for audit history. No production deployment is needed to review these source changes.

## Physical acceptance gate

Upstream two-way loopback on the HONOR X6c (Android 15, Orange Egypt, Shizuku 13.6) is prior device evidence supplied by the operator. It covers the upstream build only. For this edition, outgoing and incoming sound, Egyptian Arabic playback, echo, hangup cleanup, network transition, failure-before-answer and restoration need a physical phone and an authorized deployed test Worker. The integration test uses the actual Worker router with isolated SQLite D1 and a mocked WebSocket upgrade. It does not use live AI providers.

## Backend verification

| Command | Result |
| --- | --- |
| `npm run typecheck` | PASS (0) |
| `node tests/mobile-gateway.test.mjs` | PASS (0), enrollment, isolation, replay, rotation, revocation, admission, callback and settlement |
| `npm run test:call-cleanup` | PASS (0), 7 groups |
| `npm run test:hardening` | PASS (0), 5 groups with local Python subprocesses enabled. The default sandbox attempt exited 1 with `spawnSync python3 EPERM`. |
| `npm run assets:check` | PASS (0) |
| Physical HONOR → staged Mizan | BLOCKED. This session has no attached handset and did not deploy the Worker. |
| Egyptian Arabic audio, echo, radio transition, post-answer cleanup and dialer restoration | NOT TESTED on this revision. |
