https://game-server-w4xj.onrender.com/

# Slingshot Skirmish: A Strategic Mini Game

## Game Overview
Slingshot Skirmish is a turn-based arena battler where two teams of units face off on 2D maps. Each combatant acts by dragging to aim a slingshot vector that launches the active unit, turning momentum, collisions, and abilities into tactical tools. Teams alternate turns, advancing the round counter each time control returns to Team 0, and victory is awarded when all opposing controllable units are defeated or a sudden-death VIP objective is accomplished.

Every match begins with mirrored spawn positions that are clamped away from lakes and walls, ensuring fair spacing regardless of the map that was selected. Each team draws from the same default loadout—three Soldiers, two Archers, and a Mage—unless a map overrides the lineup or injects neutral VIP units that must be protected at all costs.

## Core Mechanics
The `GameEngine` encapsulates the offline, hotseat, and online rulesets so every mode shares identical simulation results. Key systems include:

- **Turn order.** Each team maintains a sorted queue of controllable units. Launching a unit advances the queue to the next living member, and the round counter increments whenever control returns to Team 0.
- **Action creation.** Drag input is clamped to the active unit’s `maxPower`, producing a `DragAction` (unit id, power, vector). In online mode the action is only executed after being echoed back from the server so both players stay deterministic.
- **Simulation & animation.** Resolving an action produces a frame-by-frame simulation of projectile travel, unit physics, knockback, and environmental collisions. Frames are streamed to the renderer while the engine tracks live projectiles and temporary zones for damage-over-time effects.
- **Win conditions.** Defeating every controllable unit on a team triggers victory for the opponent; simultaneous losses create a draw. Some maps place fragile VIP units with `loseOnDeath` enabled, so letting yours fall hands the win to your rival even if other fighters remain.
- **Status effects & zones.** Many abilities spawn lingering zones or DoT statuses that tick down at turn start, potentially finishing off weakened enemies or forcing repositioning. Zones fade after their turn limit and are cleared whenever their owner’s units are wiped out.
- **AI turns.** In bot mode, the engine pauses in a `bot-planning` phase, schedules an AI move, and then resolves it using the same physics as a human player. This ensures offline practice mirrors online pacing.

## Connection Mechanics
Online play runs through a dedicated Express/WebSocket service exposed at `/match`.

1. **Session creation.** Opening the client instantiates an `OnlineMatchClient`, which lazily connects to the WebSocket endpoint when you queue for a match or the UI otherwise requires live status updates. The client normalizes any configured origin into `ws://` or `wss://` and automatically appends the `/match` suffix so it works in dev and production deployments alike.
2. **Queueing.** Sending `{ type: 'queue', mapId }` registers you for matchmaking, clears any previous match state, and places the session into a FIFO wait list with the map you picked. You can cancel with `{ type: 'cancel-queue' }` to return to idle without closing the socket.
3. **Matchmaking.** The server pairs the oldest two waiting sessions, assigns them a fresh `matchId`, plays one of the two players' map picks (chosen at random when they differ), and notifies each side of its team number and that map via a `match-found` event. Your next queue uses your own pick again, even if the last match was played on your opponent's. Heartbeat pings prune dead sockets so stale queue entries do not block pairing.
4. **In-match messaging.** The acting player sends `{ type: 'action' }` with the drag vector. The server validates the `matchId` and team and broadcasts the action to both participants, which simulate it locally (the simulation uses only correctly rounded math, so every browser computes the same result). When the shot resolves, both clients send `turn-complete` with a hash and a snapshot of their state; the server sends the shooter's snapshot to both as `state-sync` and then `turn-ready`, so both screens show the same state after every turn, including the shot that ends the match.
5. **Resilience.** The client queues outbound messages until the socket is open, retries with exponential backoff, and auto-requeues you after reconnecting if you opted into auto-queue. Heartbeat responses and manual closes keep the status machine accurate, surfacing `disconnected`, `error`, and `opponent-left` states to the UI.

## Units & Abilities
Each unit definition combines baseline stats with optional projectiles or area effects. Example highlights from the default roster include:

- **Soldier:** durable brawler with high collision damage and knockback, ideal for board control.
- **Archer:** lighter unit that trades survivability for long-range projectile shots guided by a smooth aiming curve.
- **Mage:** specialist that plants delayed AoE zones which pulse DoT damage over multiple turns.
- **Perfect Soldier (map-specific):** heavyweight elite that mixes both projectile and AoE tools, used in advanced scenarios.
- **VIP:** immobile objective unit; losing it immediately ends the match in defeat for that team.

## Maps & Environmental Hazards
Maps define arena bounds, spawn points, static walls, and lakes that absorb movement. The engine nudges spawn positions away from hazards to prevent unfair overlaps, and abilities such as AoE zones inherit team-tinted colors for instant readability.

## Look & Feel
The board is drawn as a tabletop game: a felt cloth in a wooden frame, oak walls, and lakes with sharp wave crests. Every unit is a game piece in its team's color (blue for Team One, orange for Team Two), and each role has its own emblem, so you can tell them apart from across the table:

- **Soldier:** a light wooden face with a dark sword.
- **Archer:** a light bow and arrow on the team color, always aimed at the enemy side.
- **Mage:** a dark hexagon with a flame.
- **Perfect Soldier:** a plum face with gold crossed swords.
- **VIP:** a gold star with a crown. **Base:** a gold keep.

The same pieces appear in the squad lists. In portrait fullscreen the board turns sideways, but the pieces, health bars and labels stay upright.

The fonts ship with the client, so the offline build looks the same: Fraunces (headings), Inter (interface) and Caveat (handwritten board and status text). All three are under the SIL Open Font License 1.1; the license texts are in `client/src/assets/fonts`.

## Game Modes
You can experience the slingshot combat loop in three distinct modes, all powered by the same simulation core:

- **Bot:** Practice against an AI that mirrors human rules and respects turn timing.
- **Hotseat:** Pass-and-play locally with alternating turns on the same device.
- **Online:** Queue through the WebSocket service for live PvP matches with reconnection support.

Explore the client UI to launch matches, experiment with maps, and master the physics-driven mechanics that define Slingshot Strategy.

## Offline Play (no server wake-up)

The client is an installable PWA. A service worker (`client/public/sw.js`,
precache list injected at build time by `client/scripts/inject-sw-precache.mjs`)
caches the app shell and all built assets, so **Bot** and **Hotseat** load
instantly from cache and never contact the server. This means a quick offline
game does not wake a spun-down host.

The server is only reached for **Online**, which connects lazily over a
WebSocket the moment you queue for a match — service workers do not intercept
`ws://`/`wss://`, so online play still wakes the host exactly when it's needed.
After the first successful load (which must reach the server once to populate
the cache), every later visit opens offline. Ship an update by deploying a new
build: the content-hashed filenames produce a new cache version that refreshes
on the next online visit.

> If you prefer the page itself to load instantly even on a brand-new device or
> before the very first visit, host the client as an always-on static site and
> point Online at the server with the `VITE_MATCHMAKER_URL` build env var
> (e.g. `VITE_MATCHMAKER_URL=https://your-server.onrender.com`). The service
> worker above already removes the need for this in the common "returning
> player" case.
