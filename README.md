# Jarvis

One command center for the house. It runs inside Server Hub and controls:
- TVs, Sonos, Spotify, MagicLight lights and presets (through TV Remote Hub)
- Both PCs: lock, sleep, monitors, volume, media keys, open/close apps and sites, restart/shutdown (asks first), Wake on LAN
- Server Hub apps: start, stop, restart, update ("update everything")
- Your GitHub Pages sites: open them on a PC, "when did my-teams last update", open Pages Launcher
- Macros: your own named lists of commands ("Goodnight"). Only macros may run programs, like `server pc: run C:\path\start_server.bat`
- Alexa: your own private skill, "Alexa, ask Jarvis Hub to ..." or "Alexa, open Jarvis Hub"

## Install
1. Upload this folder with Pages Launcher as repo `jarvis`.
2. Server Hub → Add an app → `https://lgw2222.github.io/jarvis/`
3. Open `http://192.168.1.72:4100` on your phone, add it to the home screen.
4. On each PC, open that page → PCs tab → download and run Install-Jarvis-Agent.cmd.
5. Alexa tab → follow the steps: a self-hosted Alexa skill (Block 1) whose code runs on a free Cloudflare Worker (Block 2). Amazon stopped new Alexa-hosted skills on Dec 8, 2026.

## How Alexa reaches Jarvis
The skill (Cloudflare Worker) and Jarvis pass messages through ntfy.sh on two random private topic names, signed with a secret key only your skill and your hub know. Nothing on your network is opened to the internet.

## Data
`jarvis.json` (kept across updates): relay key, agent key, PC names, macros, Ollama setting.
