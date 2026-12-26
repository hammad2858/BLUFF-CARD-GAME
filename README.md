# 🃏 Bluff: Online Multiplayer Card Game

A real-time, mobile-first browser version of **Bluff** (also known as *Cheat* or *I Doubt It*) for 2 to 8 players. Create a room, share the link and lie with a straight face.

## Features

- Private rooms with 5-character codes and invite links (`/?room=K7P9M`)
- Two game modes: **Classic Bluff** and **Sequential Rank**
- 1 or 2 decks, with a 20s, 30s, 45s or unlimited turn timer
- Server-authoritative: opponents' cards are never sent to your browser until a challenge reveals them
- Automatic reconnection after a refresh or app switch, and automatic host transfer
- Layouts for phones (portrait and landscape) and desktop
- Synthesised sound effects, quick reactions and final standings with stats

## Tech stack

Node.js, Express and Socket.io on the server. Plain HTML, CSS and JavaScript on the client, with no build step. No database: rooms are kept in server memory.

## Project structure

```
.
├── package.json
├── server.js          # Game rules, rooms, timers, reconnection
├── public/
│   ├── index.html     # Landing, lobby and game screens
│   ├── style.css      # Theme and responsive layout
│   └── app.js         # Client rendering, input and sound
└── README.md
```

## Getting started

Requires **Node.js 18 or newer**.

```bash
npm install
npm start
```

Open <http://localhost:3000>.

**Testing alone:** create a room in one tab, then open the invite link in a new tab and join with a different name. Do not use "Duplicate tab", because it copies your session and takes over your seat.

## How to play

### Setup

1. One player creates a room and becomes the host.
2. Friends join with the code or invite link.
3. The host picks the settings and starts the game (minimum 2 players).

All cards are dealt out. The holder of the Ace of Spades goes first and play moves clockwise.

### A turn

- Play **1 to 4 cards** face down and claim they are all of one rank, or **pass**.
- The round leader cannot pass.
- You may lie about what you played.

### Game modes

| Mode | Which rank you claim |
|---|---|
| Classic Bluff | The round leader chooses it, and everyone else claims the same rank |
| Sequential Rank | It advances after every play: A, 2, 3 … K, then A again |

### Calling BLUFF

Any other player can challenge the latest play until the next player plays or passes. The cards are then revealed to everyone.

| Result | Who takes the whole pile | Who leads next |
|---|---|---|
| Any card does not match the claim | The liar | The challenger |
| Every card matches | The challenger | The truthful player |

### Everyone passes

If all other players pass in a row, the pile is discarded and the last player to play leads a new round.

### Winning

The first player to run out of cards wins. After their last play there is a **6-second window** to challenge, and they must survive it.

## Deploy on Render (free)

1. Push the project to GitHub:
   ```bash
   echo "node_modules/" > .gitignore
   git init
   git add .
   git commit -m "Bluff game"
   git branch -M main
   git remote add origin https://github.com/YOUR_USERNAME/YOUR_REPO.git
   git push -u origin main
   ```
2. On [render.com](https://render.com), choose **New → Web Service** and connect the repository.
3. Use these settings:

   | Setting | Value |
   |---|---|
   | Language | Node |
   | Build Command | `npm install` |
   | Start Command | `npm start` |
   | Instance Type | Free |

4. Deploy and share your `onrender.com` link.

A free service sleeps after 15 minutes without incoming traffic and takes about a minute to wake. Open the link shortly before your friends join.

## Configuration

All settings are optional environment variables. Times are in milliseconds.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Server port (hosting platforms usually set this) |
| `WINDOW_MS` | `6000` | Challenge window after a last-card play |
| `REVEAL_MS` | `4500` | How long revealed cards stay on screen |
| `TURN_GRACE_MS` | `20000` | Grace period for an offline player before auto-pass |
| `HOST_GRACE_MS` | `5000` | Delay before a disconnected host is replaced |
| `LOBBY_GRACE_MS` | `60000` | How long an offline player keeps a lobby seat |
| `EMPTY_ROOM_TTL` | `600000` | How long an empty room is kept |
| `FLOOD_BURST` | `30` | Burst limit for messages from one connection |

A health check is available at `/healthz`.

## Limitations

- A server restart, redeploy or sleep removes all rooms.
- It runs as a single instance. Do not scale it to several instances without adding shared room storage.
- Your session is stored per tab, so closing the tab gives up your seat.
- You cannot join a game that is already in progress.

## Troubleshooting

| Problem | What to try |
|---|---|
| "Room not found" | Check the code. The room may have expired or the server restarted. |
| "That game is already in progress" | Wait for the host to choose **Back to lobby**. |
| No sound | Tap anywhere once, check the 🔊 button and your device volume. |
| Port already in use | Run `PORT=4000 npm start` (PowerShell: `$env:PORT=4000; npm start`). |
