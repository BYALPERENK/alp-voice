# alp voice

Peer-to-peer voice chat for small groups on Windows. No account or server is needed: you connect by exchanging invite codes over any messenger, and the audio goes directly between the computers, encrypted. The interface is in Turkish.

![A room with three people](docs/screenshot.png)

## Download

Get the zip from [Releases](../../releases/latest), unpack it into an empty folder and run `alp-voice.exe`. Nothing is installed; settings are kept in the `alp-voice-data` folder next to the exe.

- Needs Windows 10 or 11 with the Microsoft Edge WebView2 Runtime (built into Windows 11).
- The exe is not code-signed yet. SmartScreen may say "Windows protected your PC": choose **More info → Run anyway**. Some antivirus programs also warn about new unsigned programs.

## How it works

- One person creates a room and makes a separate invite code for each guest. The guest pastes it into the app and sends back an answer code. Codes are single-use and valid for 10 minutes.
- Up to 8 people, each connected directly to every other (WebRTC mesh, Opus audio, about 50 kbps per connection).
- The only outside servers are public STUN servers (Google, Cloudflare), used to find each computer's public address. There is no relay (TURN), so on some networks (symmetric NAT, some mobile and corporate networks) a direct connection is not possible; the app warns about this when it creates a code.

## Friends and one-click join (optional)

A group of friends can run its own small server. Its members see who is online and join a friend's room without exchanging codes; the audio still goes directly between the computers. The app has no built-in server address, and membership is by invite only. Everything else works without it.

To run one with Docker, see [server/README.md](server/README.md), which also lists what the server can see.

## Features

- Noise suppression: off, standard (WebRTC), or AI ([GTCRN](https://github.com/Xiaobin-Rong/gtcrn); removes keyboard and fan noise, adds about 50 ms). A blind listening test in the settings helps you choose.
- Open mic, voice activation with an adjustable threshold, or push-to-talk with a global key (mouse side buttons too).
- Per-person volume, mute and deafen.
- The microphone turns off while the screen is locked; going to sleep leaves the call.

## Build from source

Needs Node.js 22.12+, Rust (stable, MSVC toolchain) and the Visual Studio Build Tools with the C++ workload.

```powershell
npm ci
npm run tauri build -- --no-bundle   # src-tauri/target/release/alp-voice.exe
```

Tests: `npm run check` (types), `npm test` (unit), `npm run e2e` (end-to-end, several simulated users in the installed Microsoft Edge).

Design notes and test logs, in Turkish: [docs/MIMARI.md](docs/MIMARI.md), [docs/ASAMA0-TESTLER.md](docs/ASAMA0-TESTLER.md).

## License

alp voice is under the [MIT License](LICENSE). It includes third-party components under their own licenses, listed in [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt) and in the app under Ayarlar → Hakkında.

## Use of AI tools

This app was built with AI coding assistants. Most of the code, tests and documentation were written by Claude Opus 5.5 from the author's requirements and decisions; GPT-6.2 Astra, Gemini 4 Hydrogen and Claude Fable 5.2 reviewed the design and the code.
