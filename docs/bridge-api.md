# pz-agent Java Bridge — HTTP contract

Project Zomboid **Build 42.22.2** client-side `-javaagent` that exposes the local player's senses and hands over
HTTP on `127.0.0.1:18799`. Pure JDK (no third-party jars), compiled with `--release 21` against `projectzomboid.jar`.
All game-state access runs on the game main thread; actions are the game's own Lua timed actions, i.e. exactly what
the vanilla UI would queue (no packet forging, no Lua/jar patching; the client still passes `DoLuaChecksum`).

## Run

```powershell
bridge\build.ps1      # javac + jar -> bridge\build\pz-agent-bridge.jar (JDK from JAVA_HOME / PZ_JDK_BIN)
bridge\launch.ps1     # starts the game's own JRE with -javaagent (same vmArgs as ProjectZomboid64.json), logs in .\logs
```

`PZ_JDK_BIN` / `PZ_GAME_DIR` override the JDK `bin` and game directories (`bridge\env.ps1`); without them the script
uses `JAVA_HOME`, then a JDK on `PATH`, and finds the game through Steam's `libraryfolders.vdf`. Nothing inside the game
directory is modified. Use windowed mode (`fullScreen=false` in `Zomboid\options.ini`): a virtual display can freeze screen
capture in fullscreen.

## Conventions

* Request/response bodies are UTF-8 JSON (`Content-Type: application/json; charset=utf-8`), Chinese text round-trips
  byte-exact. Numbers in requests may also be numeric strings.
* Every reply is a JSON object with `"ok": true|false`. Failures: `{"ok":false,"error":"<code>","message":"…", …detail}`.
* HTTP status: `200` ok, `400` bad request, `404` unknown endpoint/object/item, `409` precondition not met (the code
  says which), `503` game main thread not running, `504` main thread did not run the job within 5 s, `500` bug.
* Actions never block on game time: they return once the action is **queued** (`accepted` tells whether the game's
  queue kept it) and progress is observed through `/state` (`currentActions`, `activeMove`) or the affected object.
  Only `walk_to` has an optional blocking mode (`"wait": true`).
* Stable ids: item `id` (= `InventoryItem.getID()`), `containerKey`, `objectKey`. Keys encode coordinates, so they stay
  valid between calls but can go stale (`404 container_not_found` / `object_not_found`).
* A game session exists only in `IngameState` with a living local player; otherwise state/action endpoints answer
  `409 not_in_game` / `409 player_dead`. `/health` and `safe_logout` still work.

### Threading model

`TickPump` (daemon thread) queues at most one heartbeat job at a time through `MainThread.queueInvokeOnMainThread`
(≈ every 50 ms, first one 3 s after JVM start). The job runs the tick tasks (walk supervisor, chat sequencer),
refreshes the immutable `Health` snapshot and bumps `stateSeq` whenever the observable digest changes (game state,
position at ¼-tile resolution, health, action queue, sitting, move status, chat seq, disconnect flag).
HTTP threads reach game objects only through `GameThread.call`, which checks `MainThread.isRunning()`, queues the job,
waits ≤ 5 s and drops the job if it times out. `/health` reads only the snapshot and never touches game objects.

## Perception

### `GET /health`
```json
{"ok":true,"agent":{"name":"pz-agent-bridge","version":"0.1.0","status":"running","uptimeMs":941051},
 "jvm":"25.0.5 OpenJDK 64-Bit Server VM","gameVersion":"42.22.2","gameState":"IngameState","inGame":true,
 "multiplayer":true,"playerDead":false,"zombieKills":0,
 "tick":16035,"stateSeq":1281,"msSinceLastTick":35,"mainThreadResponsive":true,
 "connection":{"multiplayer":true,"connected":true,"serverIp":"203.0.113.10","serverPort":16261,"serverName":"MyServer",
               "username":"player","serverDisconnected":false,"disconnectReason":null}}
```
`gameState` is `GameWindow.states.current` (`MainScreenState`, `GameLoadingState`, `IngameState`, …).
`disconnectReason` is `GameWindow.kickReason`. `stateSeq` is monotonic for the lifetime of the JVM.

Since 0.5.0: `multiplayer` (= `GameClient.client`; `false` is a single-player world), `playerDead`
(`IsoGameCharacter.isDead()` of the local character) and `zombieKills` (`IsoGameCharacter.getZombieKills()`, this
character's lifetime kills). All three come from the same main-thread snapshot as the rest of this reply, so `/health` keeps
answering normally while the character is dead — `/state` does not (it answers `409 player_dead`), which is why the kill
count is here too.

### `GET /state`
Character: `name, username, onlineId, x, y, z, isOutside, roomName, buildingId, buildingDefId, sitting, running` and, since 0.4.0,
`sneaking` (`IsoGameCharacter.isSneaking()`, the game's own crouch state) and `backBag` — the backpack in the game's back
slot (`getWornItem(ItemBodyLocation.BACK)`), `{name, fullType, capacity, effectiveCapacity, weightReduction}` or `null`.
`buildingId` is `IsoBuilding.getID()` — a **runtime handle**, not stable across client restarts (the same house can come
back with a different number in the next session). `buildingDefId` (0.4.2) is `BuildingDef.getID()`, the id the
map itself persists, as a **decimal string** (`"5911077590138929"`, `null` outdoors): `javap` says the getter is `long`, and
the bridge's JSON reader hands numbers back as doubles, so the string form is what callers store and compare.
Vitals: `health, bodyHealth, hunger, thirst, fatigue, endurance, stress, pain` (0‒1 stats; `bodyHealth` 0‒100),
`inventoryWeight, maxWeight`. `injuries`: one entry per body part with a condition
`{part, bleeding, scratched, cut, deepWounded, bitten, burnt, infected, stitched, bandaged, bandageLife, pain, health}`.
Time: `gameTime` (`yyyy-MM-dd HH:mm`), `timeOfDay`, `day` (day of month), `daysSurvived`, `gameDay` — the survival day the way a
viewer counts it: **the calendar day of the game date, 1-based from the start date** (a world starts on 9 July 09:00; the whole of 9 July is day 1,
the first midnight makes it day 2 — `floor((getWorldAgeHours() + 7) / 24) + 1`, `GameTime.getWorldAgeHours()` counting from 07:00 of the start day).
Before 0.7.0 (second fix round) it was `floor(worldAgeHours / 24) + 1`, which still said day 1 at 06:28 on 10 July.
Threats: `zombieCount`, `nearestZombies` (≤ 15: `id, distance, x, y, floor, knockedDown, targetsPlayer`, plus the **wall-awareness** triple
`sameBuilding` (player and zombie are in the same `IsoBuilding`), `sameRoom` (same non-null `IsoRoom`), `visible`
(`LosUtil.lineClear(cell, px,py,pz, zx,zy,zz, false) != Blocked`; an unloaded square counts as visible)), `nearbyPlayers`
(`username, name, x, y, z, distance`). Actions: `currentActions`
(`[{position,type,started,progress,maxTime}]`, position 1 is the running one), since 0.6.2 `actionSeq` and `recentActions` (the
engine's verdict on every timed action, see "Bridge 0.6.2" below) and `activeMove`
(see `walk_to`; status `idle|moving|arrived|aborted_zombie|aborted_stuck|failed`).

Since 0.5.1 every zombie also carries **`meleeReachable`**: whether one turn and one swing could hit it — the game's own
filters from `CombatManager.calcValidTarget` / `calcHitListShove` (`|Δz| < 0.5`, within `getMaxRange() * getRangeMod()`,
`LosUtil.lineClear` neither `Blocked` nor `ClearThroughClosedDoor`, no closed window `isWindowBlockedTo` and no
`getTransparentWallTo` between the two squares), facing ignored. `sameRoom` alone is not it: an open plan room split by a
closed inner door, or a zombie thumping on the glass outside, both answer `meleeReachable:false` while `visible` may still
be true. The character-level `meleeReach` (0.5.1, `getMaxRange() * getRangeMod()`, bare hands 1.1) is that same reach in
tiles, so a caller can walk to `meleeReach - 0.25` before swinging.

Since 0.5.0 the same document carries the single-player fields: `multiplayer` (`GameClient.client`), `playerDead`
(always `false` here — a dead character makes `/state` answer `409 player_dead`; the flag is in `/health`), `isAsleep`
(`IsoGameCharacter.isAsleep()`), `zombieKills` (`getZombieKills()`) and `equippedWeapon`:
`{id, name, fullType, maxDamage, maxRange, condition, conditionMax, twoHanded, ranged}` — the primary-hand `HandWeapon`, or
the secondary-hand one when the primary hand is empty, or `null` when both hands are empty. `nearestZombies[]` gained `id`
(`IsoZombie.zombieId`, what `/action/attack.targetId` takes) and `knockedDown` (`IsoGameCharacter.isKnockedDown()` — the
one a stomp is for). Since 0.5.1 an item also carries `clothing{bodyLocation}` when it is a piece of clothing (the slot
`wear_item` wears it in), so a caller can tell a coat from a pair of shoes without guessing from the name.

### `GET /inventory`
`containers` = main inventory (`key:"inventory"`) plus every carried bag (`key:"inv:<bagItemId>"`);
`items` = all items with `{id, fullType, name, category, weight, container, equipped, favorite}` plus, when applicable,
`food{hungerChange,thirstChange,calories,cooked,burnt,rotten,dangerousUncooked,poison,tainted,frozen,sealed,ageDays}`,
`fluid{amount,capacity,primary,waterSource,cleanWater,tainted,poisonous}` (B42 `FluidContainer`),
`drainable{usesLeft}`, `medical{canBandage,bandagePower,alcoholic}`, `book{pages,pagesRead,alreadyRead,skill,skillLevel}`,
`bag{capacity,key,weightReduction,canBeEquipped}` (0.4.0 adds the last two: `InventoryContainer.getWeightReduction()` and
`canBeEquipped().toString()` — on a live B42.22.2 client that string is **`base:back`**, the enum prefix included, not the
bare `BACK` this doc used to claim; the runtime normalises both — so the runtime can tell a clearly better backpack from a
worse one). Since 0.5.0 a `HandWeapon` also carries
`weapon{maxDamage,minDamage,maxRange,condition,conditionMax,twoHanded,ranged}` — what the runtime's melee scoring needs to
pick a weapon that is not about to break. Since 0.5.1 a piece of clothing carries `clothing{bodyLocation}` — the slot
`/action/wear_item` wears it in.

### `GET /containers?radius=4&includeFloor=false&includeVehicles=false` (radius 1‒24)
World containers on the player's floor within the radius, nearest first: furniture/appliances (`obj:x,y,z:objectIndex:slot`).
Each: `containerKey, type` (`counter`, `fridge`, `freezer`, …), `object`,
`sprite`, `x, y, z, distance, explored, itemsPending, capacity, itemCount, items[]`.
Like the vanilla loot window, a not-yet-explored container within 2 tiles gets `requestServerItemsForContainer()` +
`setExplored(true)` in multiplayer; `itemsPending:true` means the contents arrive a moment later — query again.

Optional extras (both default off; older bridges always listed vehicles as `veh:` keys, which are still *accepted*
by `transfer_item`):

* `includeFloor=true` — every tile that has loose items (`IsoGridSquare.getWorldObjects()` →
  `IsoWorldInventoryObject.getItem()`) becomes one pseudo container `floor:<x>,<y>,<z>` with `type:"floor"`,
  `capacity:0`, `explored:true`, `itemsPending:false` and the items listed with `container:"floor:x,y,z"`. Floor piles are
  pick-up sources only.
* `includeVehicles=true` — every `BaseVehicle` part with an item container (`TruckBed`, `GloveBox`, `Seat*`, …, within
  `radius + 2` tiles of the vehicle's centre, same floor) becomes `vehicle:<vehicleId>:<partId>` with extra fields
  `vehicleId, partId, vehicleName` (= `getScriptName()`), `locked`, `doorOpen`, `accessibleNow`
  (`BaseVehicle.canAccessContainer(partIndex, player)`), `interactX, interactY` (the tile the game uses for that part's area,
  `getSquareForArea`). `locked` follows the game's access rules (Vehicles.lua `ContainerAccess.*`): the guarding door part
  (`TrunkDoor`/`DoorRear`/`TrunkDoorOpened` for `TruckBed`, `DoorFrontRight` for `GloveBox`, `getPassengerDoor(seat)` for
  seats) is installed, closed and `VehicleDoor.isLocked()`, or the trunk is closed and `BaseVehicle.isTrunkLocked()`.

### `GET /nearby/doors?radius=5&buildingId=<id>` / `?buildingDefId=<decimal string>` (radius 1‒12)
Doors and windows (incl. player-built `IsoThumpable` ones): `objectKey` (`door|window:x,y,z:objectIndex`), `type`, `class`,
`x, y, z, north, open, locked, barricaded, climbable, exterior`, `hasCurtain, curtainOpen, distance`, plus since 0.4.0
`buildingId` (the building the opening belongs to, or `null`), `exterior` for **doors and windows alike**, and
`insideSquare: {x,y,z} | null`, the tile on the interior side of the opening. Since 0.4.2 every entry also carries
`buildingDefId` (the map-stable `BuildingDef.getID()` as a decimal string, `null` when the opening belongs to no building).
`locked` = `isLocked() || isLockedByKey()`; a door locked "by key" is still passable from inside by the game's own
pathing, so `locked` describes the lock state, not impassability. `climbable` is true only for a glass `IsoWindow` that
is neither locked/perma-locked, nor barricaded, nor smashed/destroyed — i.e. what `POST /action/climb_window` accepts.

**How `exterior` and `insideSquare` are derived (0.4.0).** Every wall in the map is drawn on the north or west edge of the
square that carries it (`collideN`/`collideW`, the only two wall flags the game has), so the two tiles of one opening are
always the carrying square and the square one step north (north flag) or west (west flag) of it. Whichever of the two has a
room or a building (`getRoom()`, `getBuilding()`, `getBuildingDef()`) is the interior side; the other one is the outside.
One side interior and one side exterior → `exterior:true` and `insideSquare` set. Both sides interior (a door between two
rooms) → `exterior:false`, `insideSquare:null`. Both sides outside (a yard gate) → the game's own `IsoDoor.isExterior()` /
`IsoWindow.isExterior()` decides. This recognises a front door whichever side of the footprint its square is stored on, so
`exterior` is no longer a doors-only field that could be `null` for the front door.

**`buildingId=<id>` (0.4.0).** Lists *every* door and window of one building on the player's floor instead of a radius
scan: the whole footprint, one tile of margin, plus the openings B42 stores on the outer square (a south or east wall
opening belongs to the square just outside the footprint and is matched through the interior tile behind it, which carries
the `BuildingDef`). The scan looks one tile beyond the footprint on **all four** sides — a north/west opening stored on the
outer square is matched the same way — and only openings whose square or interior tile belongs to that `BuildingDef` are
listed, so nothing from the house next door leaks in. `id` is the id `/state.buildingId` reports (`IsoBuilding.getID()`)
when the building is loaded, and falls back to the map-stable `BuildingDef.getID()` (`/nearby/buildings.defId`). Reply
adds `buildingId`, `defId`, `resolvedVia`, `z`; an id that is neither loaded nor a known definition answers
`404 building_not_found`. Radius is ignored on this path (the field is echoed for shape stability).

**`buildingDefId=<decimal string>` (0.4.2).** The same whole-building list, asked for by the id that survives a restart:
`BuildingDef.getID()` as a decimal string (`?buildingDefId=5911077590138929`, parsed with `Long.parseLong`, never through a
double). The query wins when both are given. Lookup order: the cell's `IsoBuilding` list, then the loaded squares around
the player (so the reply still knows the current `IsoBuilding` id), then `getMetaGrid().getBuildings()` — `resolvedVia` says
which. Reply: `buildingId` (the loaded `IsoBuilding` id, **`null`** when only the definition is known), `buildingDefId`
(string), `defId` (the same number as a JSON number), `resolvedVia`, `z`, `count`, `doors[]`. An id no definition or
loading knows answers `404 building_not_found`; a malformed one `400`.

**`resolvedVia` (0.4.1).** `cellBuildingList` / `buildingDef` / `loadedSquare` — which lookup answered. It exists because
on a live B42.22.2 client `IsoCell.getBuildingList()` did **not** contain the buildings whose squares were loaded: every id
`/nearby/buildings` had just reported (including the safehouse, four sessions in a row: ids 4, 14, 13, 19, 20) answered
`404 building_not_found`, so the whole-building door list was never used on a real client and `shelter_and_lock` silently
fell back to the 12-tile radius scan. 0.4.1 keeps the two original lookups and adds a third: the `IsoBuilding` behind the
loaded squares within 40 tiles of the player, whose `BuildingDef` is what the scan needs. A live call now answers
`resolvedVia: "loadedSquare"` with 21 openings for the test house (front door, back door, 16 windows).

### `GET /nearby/buildings?radius=60` (1‒120, `includeUnloaded=false`)
Buildings (`BuildingDef` from `IsoWorld.getMetaGrid().getBuildings()`) whose footprint is within `radius` tiles of the player,
nearest first (≤ 60). Only buildings with at least one loaded ground-floor square are listed unless `includeUnloaded=true`
(`skippedUnloaded` says how many were left out). Each:

| field | meaning |
|---|---|
| `id`, `buildingDefId` | the map-stable `BuildingDef.getID()` as a decimal string — the same value `/state.buildingDefId` reports (0.4.2) |
| `buildingId` | `IsoBuilding.getID()` of the loaded building — the same number `/state.buildingId` reports; `null` when nothing of it is loaded |
| `defId` | `BuildingDef.getID()` (long, map-stable; the number form of `buildingDefId`) |
| `residential`, `loaded`, `playerInside` | `BuildingDef.isResidential()`; has loaded squares; player stands in it |
| `roomTypes` | `{roomName: count}` from `BuildingDef.getRooms()` (`RoomDef.getName()`) |
| `minX, maxX, minY, maxY`, `centerX, centerY` | `BuildingDef.getX()/getX2()/getY()/getY2()` (inclusive tile bounds) and the centre of the footprint |
| `distance`, `distanceToCenter` | player → nearest footprint edge (0 inside) / → centre |
| `zombiesInside` | living zombies whose `getCurrentSquare().getBuildingDef()` is this building (all floors) |
| `zombiesAround6` | living zombies outside any building within 6 tiles of the footprint |
| `entrances` | `{doors, doorsUnlocked, windows, windowsClimbable, list[≤16]}`; `list` items = `{objectKey,type,x,y,z,open,locked,barricaded,climbable}` for exterior doors/windows on the **ground floor**: squares of the footprint + 1 tile margin whose `getBuildingDef()` is this building, **plus** openings stored on the square just outside the footprint — a door or window in a south or east wall belongs to the outer square, which has no `BuildingDef`; it is counted when the interior square behind it (`WorldDoors.innerNeighbour`: y−1 for a north-facing opening, x−1 otherwise) belongs to this building. Before the fix a house whose only door was on its south/east side reported `doors:0` and its south windows were missing |

### `GET /nearby/fixtures?radius=8` (1‒12; 0.6.0, read-only)
Non-container functional furniture of the player's floor, nearest first, at most 12 (at most 3 light switches and 4 of any other kind, so a house full of switches does not hide the sink), neighbouring tiles of the same kind+name merged: `fixtures[] = {kind, name, x, y, z, distance, state}` with `kind` ∈ `water` (`hasWater()`: sink, toilet, bath, rain barrel), `stove` (`IsoStove`), `fireplace` (`IsoFireplace`/`IsoBarbecue`), `light_switch` (`IsoLightSwitch`, street lights skipped), `washer` (`IsoClothingWasher`/`IsoCombinationWasherDryer`), `dryer`, `generator`. `x,y` is the exact tile for `/interact/options` with `target:{kind:"world",x,y}`. Also 0.6.0: `/inventory` clothing items carry `clothing.wetness` (0‒100).

### `GET /nearby/tvs?radius=12` (1‒24)
Television sets (`IsoTelevision`, same floor as the player): `objectKey` (`tv:x,y,z:objectIndex`), `class`, `name`
(`DeviceData.getDeviceName()`), `x,y,z,distance`, `on` (`getIsTurnedOn()`), `powered` (battery: `getPower() > 0`; else
`canBePoweredHere()`), `batteryPowered`, `volume` (`getDeviceVolume()`, 0‒1), `frequency` (`getChannel()`), `channelName`
(`ZomboidRadio.getChannelName(freq)`), `minChannel/maxChannel`, and `channels[]` = every television channel
`{frequency, name}` from `ZomboidRadio.getFullChannelList()["Television"]` (e.g. `203 Life and Living TV`).

### `GET /nearby/beds?radius=16&buildingDefId=<decimal string>` (1‒24)
Sleepable furniture on the player's floor within the radius, nearest first:
`{radius, count, beds[]}`, each bed `{objectKey, name, x, y, z, bedType, inside, buildingDefId, distance}`.
`objectKey` is `bed:x,y,z:objectIndex` (the index inside `IsoGridSquare.getObjects()`), `inside`
(`square.getBuilding() != null`), `buildingDefId` the map-stable `BuildingDef.getID()` as a decimal string (0.4.2
convention).

A square counts as a bed when one of its objects carries the map's own **`BedType`** tile property
(`IsoObject.getProperties().has("BedType")`). That is exactly what the vanilla sleep path reads:
`ISWorldObjectContextMenu.getBedQuality` does `bedType = bed:getProperties():get("BedType") or "averageBed"` on the object it
was handed, and `onSleepWalkToComplete` stores that string as the character's bed type. Tents are not listed: their sleep
quality comes from the tent's own container tags, not from a `BedType` property.

### `GET /chat/recent?since=<seq>`
`{"lastSeq":12,"count":1,"messages":[{"seq":12,"time":"2026-11-28T00:01:52.966708200","channel":"all","author":"阿狸","text":"测试中文 1","serverAlert":false}]}`.
`seq` is assigned by the bridge (monotonic, per JVM) when it first sees a message in any `ChatBase` buffer
(`general` is reported as `all`; others: `say`, `shout`, `server`, `faction`, `safehouse`, `radio`, `admin`, `whisper`).
The last 500 messages are kept. Messages are discovered every ≈ 0.5 s and on every call.

## Actions

All action endpoints are `POST` with a JSON body and require a living local player.

### `POST /action/walk_to`
`{"x":..,"y":..,"z":..,"minZombieClearance":4.0,"run":false,"ignoreWalledZombies":true,"timeoutMs":15000,"arrivalRadius":1.6,"wait":false}` — `z` defaults to the
player's floor, `timeoutMs` 1000‒120000, `arrivalRadius` 0.2‒3.0 (0.5.1, see below), `wait:true` blocks until the move ends. Clears the action queue and queues
`ISPathFindAction:pathToLocationF` (native `PathFindBehavior2`). The supervisor checks every tick:

| status | meaning |
|---|---|
| `moving` | path action still queued |
| `arrived` | action finished and the player is within `arrivalRadius` tiles of the target on the target floor |
| `aborted_zombie` | a living zombie on the player's floor is closer than `minZombieClearance` — queue cleared immediately. With `ignoreWalledZombies:true` (default) a zombie that is **not in the player's building and has no line of sight** (`Zombies.walledOff` = `!sameBuilding && !visible`, see `/state`) is skipped; a zombie in the same building, or outdoors with a clear line, or seen through a window/open door still aborts at once. `false` restores the old behaviour (straight-line distance, walls ignored) |
| `aborted_stuck` | displacement < 0.15 tiles over 2.5 s while the action is still queued — queue cleared |
| `failed` | pathfinding ended short of the target (`reason` says how far), or the timeout elapsed, or the action was rejected |
| `idle` | nothing happened yet / stopped by request / no active character |

Reply and `/state.activeMove`: `{status, reason, moveId, target{x,y,z}, minZombieClearance, arrivalRadius, run, ignoreWalledZombies, elapsedMs, distanceRemaining, closestZombieSeen}`.
A walk that ends `aborted_stuck` or `failed` also carries `diagnosis{weightRatio, overweight, targetTileLoaded, targetTileFree, playerTile}` (0.5.2): the pack against the body's limit, whether the target tile exists/is free of furniture, and where the character stands. The 2026-11-29 soak showed `aborted_stuck` and "ended 3-10 tiles short" mostly against a closed-in route (a target in a sealed room, furniture, a fence corner) rather than a defect in the supervisor; the diagnosis lets the runtime say which.
`run:true` sets `IsoPlayer.setRunning(true)` every tick; whether the engine honours it for pathing was not verified.

**`arrivalRadius` (0.5.1)** — the 1.6-tile default is a container/door tolerance, not a fighting distance: `Base.BareHands`
reaches 1.1 tiles, so a walk that "arrives" at 1.5 leaves the character outside its own swing (the 2026-11-29 live run).
A caller that has to stand next to something passes a tighter radius (the runtime's fight uses `meleeReach - 0.25`, floor
0.3). The pathfinder itself still decides where it can stand; when the target tile is occupied it stops on a neighbour and
the reply says `failed` with `distanceRemaining`.

### `POST /action/stop`
Cancels the walk and clears the whole action queue (`ISTimedActionQueue.clear`). Returns `{"activeMove":{…}}`.

### `POST /action/eat`
`{"itemId":123,"percent":1.0}` — both optional. Without `itemId` the carried food that lowers hunger most is chosen
among items that are not rotten, poisonous, tainted, raw-dangerous (`isbDangerousUncooked && !cooked`), burnt, frozen,
sealed or spices. Items inside bags are first moved to the main inventory (`ISInventoryPaneContextMenu.transferIfNeeded`),
then `ISEatFoodAction:new(player, food, percent)` is queued. Errors: `404 item_not_found` (not carried), `409 not_food`,
`409 unsafe_food` (`problems[]`), `409 no_safe_food`.

### `POST /action/drink`
`{"itemId":123,"percent":0.5}` — optional. With an item: B42 fluid container → `ISDrinkFluidAction:new(player,item,fraction)`
(`fraction` defaults to what quenches the current thirst: `min(2·thirst, amount)/amount`, floor 5 %). Without an item:
the carried container with clean water wins, otherwise the nearest untainted water source within 6 tiles (sinks, etc.):
`luautils.walkAdjObject` + `ISTakeWaterAction:new(player, nil, source, tainted)` → reply `mode:"water_source"`.
Errors: `409 not_a_fluid_container`, `409 unsafe_drink` (`empty|tainted|poisonous|too_large_to_drink_from|sealed`),
`409 no_water`, `409 unreachable`.

### `POST /action/bandage`
Treats every unbandaged wound (scratch, cut, deep wound, bite, burn, bleeding; bleeding first) with carried clean
bandages (`isCanBandage()` and not `*Dirty*`, strongest first): `ISApplyBandage:new(player, player, bandage, bodyPart, true)`.
`untreatedForLackOfBandages` lists wounds that did not get a bandage. Errors: `409 no_wounds`,
`409 missing_supplies` — there is nothing to dress with; tear cloth into rags first with `POST /action/rip_clothing` (0.5.2).

### `POST /action/rip_clothing` (0.5.2)
`{"itemId":123}` — optional. Tears a **carried, not-worn** cotton garment or sheet into `Base.RippedSheets` (a clean rag:
`CanBandage`, `BandagePower 2`, which `/action/bandage` then uses). No `itemId` = the carried candidate least worth keeping
(a sheet first, then a spare garment for a body slot that is already filled, then the one with the most covered parts; favourites
are never picked on their own). Reply `{accepted, itemId, itemName, recipe, expectedOutput{fullType, count, ...}, queued[]}`.

How the game does it (B42.22.2, read from the game's own scripts/Lua/bytecode, nothing patched): there is no "rip" timed action any
more, it is the craft recipe `RipClothing` (`media/scripts/generated/recipes/recipes.txt`: `timedAction = RipClothing`, `time = 40`,
input `tags[base:ripclothingcotton]` with flags `AllowDestroyedItem;IsNotWorn`, output `Base.RippedSheets`, `OnCreate =
RecipeCodeOnCreate.ripClothing`) and its sibling `RipSheets` (`tags[base:sheet]` → ten `Base.RippedSheets`). The inventory context
menu starts a recipe through `ISInventoryPaneContextMenu.OnNewCraft(item, recipe, playerNum, all, eatPercentage)`: a `HandcraftLogic`
is built, `setRecipeFromContextClick(recipe, item)` fixes the input, items in a bag are pulled into the main inventory, and
`ISEntityUI.HandcraftStart` queues an `ISHandcraftAction` (duration `recipe.time * 5`). The bridge asks the same
`HandcraftLogic.canPerformCurrentRecipe()` first and then calls that exact Lua function; it confirms an `ISHandcraftAction` actually
entered the queue (`accepted`). `RecipeCodeOnCreate.ripClothing` decides the count (covered body parts, holes, patches, the
Tailoring level, a random bonus) and how much comes out dirty (`RippedSheetsDirty`, which a bandage will not use) from the
garment's dirtiness and blood — so `expectedOutput.count` is `null` for a garment and the facts that decide it are reported
instead (`coveredParts`, `holes`, `patches`, `dirtiness`). Observe the result in `/inventory`.

Denim and leather (`RipDenimClothing`, needs scissors or a knife, yields `DenimStrips`/`LeatherStrips`) are not offered.
`/inventory` items carry `rippable: "RipClothing" | "RipSheets"` when they qualify. Errors: `404 item_not_found`,
`409 not_rippable` (worn without `allowEquipped`, or neither cotton clothing nor a sheet), `409 no_rippable_cloth` (nothing carried qualifies),
`409 cannot_rip` (the game's own check says no right now), `500 recipe_missing`.

#### 0.5.3: a worn garment is taken off first, then torn
Soak r3 (66.6 min, five deaths) lost two characters that bled to death wearing cotton shirts, because the recipe says `IsNotWorn`
and this route used to refuse a worn garment. 0.5.3 keeps the craft exactly as above and adds the missing first step:

* `POST /action/unequip_item {"itemId":123}` — takes a worn garment (or a held item) off with the game's own `ISUnequipAction`
  (`ISInventoryPaneContextMenu.unequipItem`: `ISTimedActionQueue.add(ISUnequipAction:new(playerObj, item, 50))`;
  `ISUnequipAction:complete()` → `character:removeWornItem(item)`, the item stays in the main inventory). Reply
  `{accepted, alreadyOff, itemId, name, queued[]}`; `alreadyOff:true` when it was not worn. Errors: `404 item_not_found`.
* `POST /action/rip_clothing {"itemId"?, "allowEquipped"?:true}` — with `allowEquipped:true` a worn cotton garment (the item
  carries `rippableWorn:"RipClothing"` in `/inventory`; never footwear, hats, gloves, belts, bags, jewellery, worn bandages) is
  taken off and the reply is `{step:"unequip", ripAfterUnequip:true, accepted, itemId, itemName, recipe, queued[]}` — **the craft is
  not queued yet**: `HandcraftLogic.canPerformCurrentRecipe()` is checked when the craft is queued, and a worn garment fails it. Wait
  until `/state.currentActions` is empty and call again (same `itemId`, or none) to get `step:"rip"` and the craft. Without
  `allowEquipped` a worn garment is still `409 not_rippable` (`wornButRippable:true` and a `hint`). With no `itemId` and nothing
  carried-and-loose, `allowEquipped:true` picks the worn garment least worth keeping: underwear and socks, then tank tops and shirts,
  then trousers/skirts/dresses, then the rest; every rag `RecipeCodeOnCreate.ripClothing` makes is dirty with the odds
  `min(dirtiness + blood, 100) %` (read from its bytecode), so a clean garment beats a bloody one (`clothing.dirtiness`,
  `clothing.bloodLevel` are in `/inventory` for that). `409 no_rippable_cloth` now carries `wornRippable` (how many worn garments qualify).
* `GET /containers?...&includeCorpses=true` — dead bodies on nearby tiles as `type:"corpse"` containers keyed
  `corpse:x,y,z:i` (`IsoDeadBody.getContainer()`, the container the loot panel lists; its type is `inventorymale`/`inventoryfemale`).
  `transfer_item` takes from it like from a wardrobe (`luautils.walkToContainer` special-cases an `IsoDeadBody` parent). Everything a
  corpse wears is listed with `equipped:true` and `rippableWorn`, and is mostly filthy (dirt + blood are in `clothing`).
* Real-machine check (B42.22.2, bridge 0.5.3, a single-player Apocalypse save): a worn pair of skinny trousers → `rip_clothing
  {allowEquipped}` → `step:"unequip"` (worn → off) → `step:"rip"` → garment gone, three clean `Base.RippedSheets` (`canBandage`).
### `POST /action/sit_rest`
`{"sit":true}` / `{"sit":false}` — same calls as the vanilla key binding: `reportEvent("EventSitOnGround")` /
`StopAllActionQueue()` + `setVariable("forceGetUp", true)`. Poll `/state.sitting`.

### `POST /action/transfer_item`
`{"itemId":123,"from":"inventory"|"inv:<bagId>"|<containerKey>,"to":…}` — one item, `ISInventoryTransferAction:new(player,item,src,dest)`.
For world containers the player first walks next to them (`luautils.walkToContainer`). Errors: `404 item_not_found`,
`404 container_not_found`, `409 not_allowed`, `409 no_room`, `409 unreachable`.

Sources and destinations:

* **`floor:<x>,<y>,<z>` as `from`** (pick-up; destination must be `inventory`/`inv:<bagId>`): the player walks next to the
  tile (`luautils.walkAdj(player, square, true)`, queue kept). Online the move is
  `ISInventoryTransferUtil.newInventoryTransferAction(player, item, item:getContainer(), dest)` exactly like
  `ISWorldObjectContextMenu.onGrabWItem` does when `isClient()`; offline it is `ISGrabItemAction:new(player, worldItem,
  ISWorldObjectContextMenu.grabItemTime(player, worldItem))`. `ISGrabItemAction.isValid` refuses to reach through walls
  (`IsoWorldInventoryObject:getSquare():isBlockedTo(character:getSquare())`) and needs room (`hasRoomFor`). `floor:` as `to` is
  `409 unsupported`.
* **`vehicle:<id>:<partId>`** (and the older `veh:` form) either way: a locked vehicle answers `409 vehicle_locked`
  (`containerKey, vehicleName, partId`) — the bridge never forces entry. Otherwise the player walks to the part's area
  (`luautils.walkToContainer` → `ISPathFindAction:pathToVehicleArea`) and, if the guarding door is installed but closed,
  `ISOpenVehicleDoor:new(player, vehicle, doorPart)` is queued before the transfer.

### `POST /action/door_toggle`
`{"objectKey":"door:10771,10269,0:3","op":"open|close|toggle|lock|unlock|curtain_toggle","preferSide":"inside|any"}`
(`preferSide` is 0.4.0, default `any`). Walks next to the door/window (`luautils.walkAdjWindowOrDoor`) and queues
`ISOpenCloseDoor` / `ISOpenCloseWindow` / `ISLockDoor` (doors only; needs the vanilla preconditions: key, or standing
inside). A request that already holds returns `accepted:false, note:"already in the requested state"`. Errors: `409 locked`,
`409 no_curtain`, `409 unreachable`, `409 no_inside_tile`, `409 outside_lock`, `409 unsupported`, `400` (bad `preferSide`),
`404 object_not_found`.

**`preferSide:"inside"` (0.4.0, stand tile fixed in 0.4.1).** For `close` and `lock` the interaction is performed from the
opening's interior side: the bridge picks a stand tile and queues `ISWalkToTimedAction` **in front of** the action, so the
walk finishes before the action starts and the game evaluates `ISLockDoor.isValid` with the character already inside.
`lock` additionally answers `409 outside_lock` when the character is already on that tile and the tile is still flagged
`IsoFlagType.exterior` without a key in the pack: the game would drop the lock silently (`ISLockDoor.isValid` is
`not currentSquare:has(IsoFlagType.exterior)` unless the key is carried), and a silent no-op must not look like a locked
house. Reply: `{accepted, preferSide, walkQueued, standOn:{x,y,z}, queued[]}`.

**The stand tile (0.4.1).** One step *inside* from the opening — `insideSquare` moved one tile along the wall normal
(`inside − outside`) — not the opening's own square, and only then `insideSquare` itself, then the interior neighbours
(straight, then diagonals with both corners walkable), and the opening's own square last. Why: a walk to a door or window
tile that a bed stands next to does not fail, it routes **around the house and in from the street**, and the character then
closes/locks from the outside — which leaves the character locked out of its own safehouse with both doors shut
(and `ISOpenCloseCurtain` accepts a curtain action from the street that silently does nothing). `409 no_inside_tile`
answers when no interior tile next to the opening can be stood on. The reply carries where the character stands
(`standOn {x,y}`) so a caller can check it.

`curtain_toggle` follows `ISWorldObjectContextMenu.onOpenCloseCurtain` exactly (0.4.0 fix): an opening already within reach
(same tile or edge-neighbour) is used as is — **but only from a tile on the interior side when `preferSide:"inside"`**
(0.4.1); else with `preferSide:"inside"` the stand tile above is walked onto first; else a free curtain tile is walked onto
(`isFree(false)`); else the vanilla fallback `luautils.walkAdjWindowOrDoor` picks the tile on the player's room side, then any
reachable neighbour **including diagonals**, and the action is queued without an explicit walk. `ISOpenCloseCurtain:isValid`
is always true and the action only needs the character next to the curtain, so a blocked curtain tile is not a reason to
refuse: `409 unreachable` is only answered when no tile around the curtain is reachable either. The reply adds `inside`
(whether the stand tile is on the inner side). As before, the `IsoCurtain` object is passed for windows and the door itself
for doors.

**A curtain can be out of reach from inside and there is nothing to fix in code:** in the test house two west windows
(`window:6398,5497`, `window:6398,5498`) hang over a bed; their only free neighbour is the street, so the game itself cannot
draw them from indoors. The action now reports `inside:false` instead of pretending, and the runtime names the window in its
result instead of the generic `unreachable`.

### `POST /action/sneak` (0.4.0)
`{"enabled":true}` — the character's own crouch toggle (`IsoGameCharacter.setSneaking`), exactly what the game's crouch key
and the controller radial use; multiplayer visibility is the game's normal player-state sync, nothing is forged. Reply:
`{accepted, sneaking, wasSneaking}`. `400` when `enabled` is missing or not a boolean.

### `POST /action/equip_bag` (0.4.0)
`{"itemId":1234}` — wears a carried backpack through the game's own wear action (`ISWearClothing`), which goes through
`setWornItem` + the clothing sync, i.e. other players see it. Requirements and replies:
`404 item_not_found` (not carried), `409 not_a_bag` (not an `InventoryContainer`), `409 not_equippable` (no body location,
`InventoryContainer.canBeEquipped()` returns null), `409 not_in_main_inventory` (a bag inside another bag must be moved to the
main inventory first — `ISWearClothing.isValid` looks there). Already worn → `{accepted:true, alreadyWorn:true, slot}`.
**Replacing a bag never loses its contents:** every item inside the bag currently worn in that slot is moved out first — into
the new bag when `hasRoomFor` accepts it, otherwise into the main inventory — as an `ISInventoryTransferAction` queued in
front of the wear action; if a move cannot be queued the request answers `409 old_bag_not_empty` and nothing is worn. Reply:
`{accepted, slot, movedOut, replacing, queued[]}`.

### `POST /action/wear_item` (0.5.1)
`{"itemId":1234}` — wears a carried piece of **clothing, a pair of shoes or a wearable container** through the same vanilla
action the inventory context menu's "Wear" entry queues: `ISWearClothing:new(player, item)`
(media/lua/shared/TimedActions/ISWearClothing.lua — clothing is worn into `getBodyLocation()`, a container into
`canBeEquipped()`, and `isValid` requires `player:getInventory():contains(item)`, i.e. the item must sit in the **main
inventory**). A bag (`InventoryContainer`) is handed to `/action/equip_bag`, which moves the contents of the bag it replaces
out first. Reply `{accepted, itemId, name, slot, replacing, queued[]}`; already worn → `{accepted:true, alreadyWorn:true}`.
Errors: `404 item_not_found`, `409 not_equippable` (neither body location nor slot), `409 not_in_main_inventory`. There is no
undo in the bridge — the game's own "take off" is `Clothing.Unwear`, not exposed yet.

### `POST /action/climb_window`
`{"objectKey":"window:10771,10269,0:4"}`. Climbs through a glass window **without ever smashing it**. Checks, in order:
`409 not_a_window` (not an `IsoWindow`), `409 window_barricaded` (`isBarricaded()`), `409 window_locked`
(`isLocked() || isPermaLocked()`), `409 window_broken_glass` (smashed/destroyed and `!isGlassRemoved()`), `409 unreachable`.
Then it queues, as the vanilla context menu does (`ISWorldObjectContextMenu.onClimbThroughWindow`):
`luautils.walkAdjWindowOrDoor(player, square, window, true)` → `ISOpenCloseWindow:new(player, window)` when the window is
closed → `ISClimbThroughWindow:new(player, window, 0)`. A closed window cannot be tested with `IsoWindow.canClimbThrough`
beforehand (it returns `open` for an intact pane), so the real landing check is `ISClimbThroughWindow:isValid` at start;
observe the result through the player's position / `currentActions`. Reply: `{accepted, queued[], wasOpen, deferredClimb}`.

**Online behaviour (B42.22.2):** queueing `ISOpenCloseWindow` and `ISClimbThroughWindow` back to back does not work online — the open is confirmed by the server a moment later, the climb is validated while the window is still shut and the game drops it silently (the window ends up open, the character stays outside). So for a closed window the bridge now queues walk + open only (`wasOpen:false, deferredClimb:true`, the climb entry in `queued[]` carries `deferred:true`) and `ClimbWindowAction.tick()` (a TickPump task) queues the climb once `IsoWindow.IsOpen()` is true (give-up: 90 s from the request, or 3 s after the open action left the queue with the window still shut). For an open window the climb is queued at once. In both cases **the climb itself is an animation, not an entry of the action queue**: `/state.currentActions` is empty while the character moves through the frame (≈ 0.7 s), so "queue empty" does not mean "inside" — check `isOutside`.

### `POST /action/tv`
`{"objectKey":"tv:10771,10269,0:5","power":true,"volume":0.15,"channel":"Life and Living"}` — every field except
`objectKey` is optional; `channel` is a frequency (`203`) or a name (exact, then case-insensitive fragment). Errors:
`409 no_power` (turning on without grid/generator/battery), `404 channel_not_found` (`available[]`), `400` (volume outside 0‒1;
volume/channel together with `power:false`), `409 unreachable`, `404 object_not_found`. Walks next to the set
(`luautils.walkAdjObject(player, tv, true, true)`) and queues `ISRadioAction:new(mode, player, tv, value)` for
`ToggleOnOff` (only when the power state differs), `SetChannel` (frequency) and `SetVolume` (0‒1), in that order — these are
the exact modes the vanilla radio/TV window uses (`DeviceData.setIsTurnedOn / setChannel / setDeviceVolume`). Reply:
`{accepted, queued[], expected{on,frequency,volume}}`; confirm with `GET /nearby/tvs`.

### `POST /action/read_book`
`{"itemId":123}` → `ISReadABook:new(player, item)`; moves the item to the main inventory first. Errors: `409 not_readable`
(not `Literature`, or tagged `UNINTERESTING`), `409 too_dark`, `404 item_not_found`.

### `POST /action/sleep` (0.5.0)
`{"objectKey":"bed:…"}` → walks next to the bed and goes to sleep through the vanilla path. Reply
`{accepted, objectKey, bedType, distance, note}` (or `{alreadyAsleep:true}`). Errors, all from the checks the vanilla
function itself makes, in the same order: `409 not_safe` (any zombie visible, chasing or very close —
`Stats.getNumVisibleZombies/getNumChasingZombies/getNumVeryCloseZombies`), `409 pain_blocks_sleep` (pain moodle ≥ 2 while
fatigue ≤ 0.85), `409 panic_blocks_sleep` (panic moodle ≥ 1), `409 unreachable` (no free tile next to the bed), `404
object_not_found`.

The walk is `luautils.walkAdj(player, bed:getSquare(), true)` (a plain `ISWalkToTimedAction`, which is what the menu's own
`sleep` branch uses for a bed without a sprite grid). A per-tick supervisor calls
`ISWorldObjectContextMenu.onSleepWalkToComplete(playerIndex, bed)` once the character stands within 1.5 tiles, and drops the
attempt after 30 s if the walk never arrives. Two details read out of the Lua and reproduced on purpose: the function
returns immediately unless `ExerciseEnded` is true (its only caller, `onConfirmSleep`, sets `ExerciseStarted=false`,
`ExerciseEnded=true` a line earlier), and it is the only place that sets `setBed/setBedType/setForceWakeUpTime/setAsleepTime/
setAsleep(true)`. Confirm with `/state.isAsleep`.

### `POST /action/equip_weapon` (0.5.0)
`{"itemId":123}` → `ISEquipWeaponAction:new(player, item, 50, primary=true, twoHands, alwaysTurnOn=false)`, the action every
"Equip" entry of the inventory context menu and the hotbar queues. `twoHands` is
`item.isTwoHandWeapon() || item.isRequiresEquippedBothHands()` (the action itself forces it for the second case). Reply
`{accepted, itemId, name, fullType, twoHanded, ranged, from}` (`from` = the carried container key the item sits in). Errors:
`404 item_not_found` (not carried), `409 not_a_weapon` (not a `HandWeapon`). Firearms are equipped like anything else — the
melee-only choice is the runtime's, not the bridge's. Confirm with `/state.equippedWeapon`.

### `POST /action/attack` (0.5.0, reach and refusal reasons 0.5.1)
`{"targetId":123}` or `{"x":..,"y":..}` (the closest zombie to that tile), `mode` = `auto` (default) | `melee` | `shove` |
`stomp` (0.5.1). Faces the target (`IsoGameCharacter.setForwardDirection(dx,dy)`, normalized), sets the shove intent
(`setDoShove(mode==="shove")`, and in `auto`: shove when nothing is ready in the hands or the target is knocked down),
then calls `IsoPlayer.pressedAttack()` — the entry the left mouse button uses.

**Reach is checked before the press (0.5.1).** `IsoGameCharacter.isMeleeAttackRange` is the game's own test: same floor
(`|Δz| < 0.5`) and within `getMaxRange() * getRangeMod()`. `CombatManager.calcHitListShove` adds the facing cone
(`getDotWithForwardDirection` ≥ `getMinAngle()`, 0.5 for bare hands) and `LosUtil.lineClear` clear of a closed door, plus
no closed window / transparent wall between the squares. `Base.BareHands` is **MaxRange 1.1**
(`media/scripts/generated/items/weapon.txt`), so a shove from 1.6 tiles carries no target at all — the whiff that got the
character bitten on 2026-11-29. The bridge therefore answers `409 target_out_of_reach` **instead of pressing** when the
game could not hit the target, with `detail` `{blockedBy: "range"|"arc"|"closed_door"|"window"|"wall"|"floor"|"unloaded",
distance, reach, dot, minDot, knockedDown, stompDistance, …}`. A knocked-down target needs the stomp distance
(`SwipeStatePlayer.MaxStompDistance = 0.6`) or the same refusal comes back as `409 too_far_to_stomp`; `mode:"stomp"` on a
standing zombie answers `409 not_knocked_down`.

**Hit-stun is retried, not reported (0.5.1).** `CombatManager.pressedAttack` returns *silently* while the character is in
`PlayerHitReactionState` (being hit), while a previous swing is still running, while fishing, or when a heavy item blocks
hand-to-hand combat (bytecode offsets 35/42/53/96). The first three clear by themselves, so the bridge re-presses every
220 ms inside its 4 s window and only reports `409 attack_refused` when nothing started — its `detail` then carries the
game's own state (`reason: swing_in_progress|hit_reaction|fishing|hand_to_hand_blocked|weapon_not_ready`, plus
`weaponReady, doShove, handToHand, bannedAttacking, isAiming, isSneaking, isSitOnGround, attackStarted, attackType,
hitReaction, stateName, currentActions`).

**Facing is snapped, not just ordered (0.5.1).** The cone is measured against `getLookAngleRadians()`, which is the
*animation player's* body angle (plus twist and head-look) — and that angle does not follow
`setForwardDirection` while the character stands still, so a press right after facing swung beside the target (measured
dots −0.72…+0.39 on 2026-11-29). The bridge therefore also sets the animation player's angle/target angle and drops the
head-look offset before each press; while the angle is still outside the cone it reports the transient `blockedBy:"arc"`
reason and presses again rather than swinging into the air. On every press it re-faces too: the shove's knock-back and a
bite's stagger move both bodies between presses.

Reply: `{accepted, mode, intended, targetId, targetAlive, targetKnockedDown, distance, reach, hitTarget, hitCount,
attempts, zombieKills, kills}`. `mode` is what the game did: `stomp` (`getAttackType() == STOMP` or `isDoStomp()`, i.e.
`doShove && aimAtFloor`), `shove` (`IsoLivingCharacter.isDoShove()` during the swing) or `melee`. A bare-handed swing
reports `AttackType.NONE` whatever happens (`WeaponType.UNARMED`'s only possible attack is `NONE`), so the game's own
shove flag is what labels it — with the hands empty even `mode:"auto"` is a shove. `hitTarget` says whether
the swing's hit list actually held the target (false = whiff), `hitCount` how many it held, `attempts` how many presses it
took, `reach` the melee reach used. `kills` is the increase of the character's lifetime kill counter.
Errors: `409 no_target` (nothing loaded on this floor / nothing inside reach), `404 target_not_found`,
`409 target_out_of_reach` (farther than 6 tiles, or the reach check above), `409 too_far_to_stomp`,
`409 not_knocked_down`, `409 attack_refused` (see above), `400` for a bad `mode`, `504 attack_timeout`.

### `POST /chat`
`{"channel":"all|say|shout","text":"测试中文 1"}` → `ChatManager.sendMessageToChat(ChatType, text)` (the Java entry the vanilla
chat window uses). `409 chat_unavailable` if `isPlayerCanUseChat` says no.

### `POST /emote`
`{"name":"wavehi"}` → `IsoPlayer.playEmote(name)`.

### `POST /action/safe_logout`
Calls `Core.getInstance().exitToMenu()` (sets `Core.exiting`; `IngameState` then tears the session down and the client
disconnects normally). Works for a dead character too. Poll `/health` until `gameState == "MainScreenState"`;
the JVM and the agent stay alive.

### Development only: `POST /debug/connect`
Opens the multiplayer join exactly like the vanilla client, for runs where nobody can click through the menu (locked workstation). Only on `MainScreenState` (`409 not_on_main_menu`). It calls `ConnectToServer.instance:connect(MainScreen.instance.bottomPanel, serverName, user, password, host, "", port, serverPassword, false, doHash, authType)`. B42.22.2 (javap + `media/lua/client/OptionScreens`): `ConnectToServer:connect(previousScreen, serverName, userName, password, IP, localIP, port, serverPassword, useSteamRelay, doHash, authType)` forwards to `LuaManager.GlobalObject.serverConnect(11 args)` -> `ConnectionManager.serverConnect(...)`; `doHash` tells the client whether to bcrypt `password`. The "Connect to server" popup passes `doHash=true` with plain text; the saved-account screen (`MultiplayerUI`) passes `doHash=false` with `Account.getPwd()`, which is already a bcrypt string (`$2a$12$...`). Encrypting that string again is why a saved account used to be refused with `Wrong username or password given`.

Ways to authenticate (the reply carries `mode` and `hashed`, never the credentials):

| body | meaning | `doHash` |
|---|---|---|
| `{"host","port","username","password":"plain"}` | plain text, the client bcrypts it | `true` |
| `{"host","port","username","password":"$2a$12$..."}` | a bcrypt-shaped `password` (`$2a/$2b/$2x/$2y$NN$` + 53 chars, 60 in all) is detected and sent as is | `false` |
| `{"host","port","username","passwordHash":"$2a$12$..."}` | explicit bcrypt string | `false` |
| `{"host","username","useSavedAccount":true}` (also the default when neither `password` nor `passwordHash` is given) | the account saved in the client's own server list (`getServerList()` -> `Server.getAccounts()`), matched by `host` (`getIp()`/`getIp2()`, case-insensitive), optional `port` and `username`; takes its stored password, the server password and `Account.getAuthType()`; nothing is written back to the saved list | `false` |

Optional `serverPassword` (default empty; with `useSavedAccount` default is the saved server's) and `authType` (default 1; with `useSavedAccount` default is the saved account's). Errors: `409 saved_account_not_found`, `409 saved_password_not_stored` (the account was saved without "remember password"). Credentials are never logged or echoed. Progress: `/health.gameState`; a refusal shows only in the game console (`AccessDeniedPacket ... Wrong username or password given`) and the state stays `MainScreenState`. The character-creation screen (no living character) is not scripted. Compile-verified only (`bridge\build.ps1`, zero errors, `-Xlint:all` silent); no PZ client was started for this change.

### Development only: `POST /debug/skip_tos`
Leaves the first-run Terms-of-Service screen through `TermsOfServiceState.fromLua0("exit")` **without** recording
acceptance. Not part of the stable contract.

### Development only: `POST /debug/new_singleplayer` (0.5.0)
`{"saveName":"pz-agent-gen-2","preset":"Apocalypse","spawnRegion":"…","forename":"…","surname":"…"}` — builds a brand-new
single-player world from the main menu (`409 not_on_main_menu` anywhere else) with the same calls the menu makes, in the
same order (`NewGameScreen:clickPlay` → `MapSpawnSelect:clickNext` → `CharacterCreationMain` "NEXT"):

1. `getWorld():setGameMode(mode)` (and `setPreset(mode)` for everything but Sandbox);
2. `MainScreen:setDefaultSandboxVars()` + `setSandboxPreset(sandOptions:getSandboxPreset(mode))` (Sandbox uses the
   Apocalypse preset as its starting point);
3. `getWorld():setMap("DEFAULT")`, `getWorld():setWorld(<saveName>)`, `setSpawnRegion(<spawnRegion>)` when given;
4. `MainScreen.instance.createWorld = true` and `MainScreen.instance.desc` = `SurvivorFactory.CreateSurvivor()` with the
   given names and the `UNEMPLOYED` profession (`setProfessionSkills` + `setCharacterProfession`, exactly what
   `CharacterCreationProfession` writes on "next");
5. then, on the game main thread, `createWorld(saveName)` and `forceChangeState(LoadingQueueState.new())`.

Reply `{started, saveName, preset, spawnRegion, note}` — world generation runs on the main thread, so the reply comes
before the loading screen exists: poll `/health` for `gameState == "GameLoadingState"`.

`preset` must be one of this build's modes — **Apocalypse, Outbreak, Extinction, Rising, Sandbox**
(`zombie.core.GameMode` static fields; `NewGameScreen.defaultGameModeData` lists exactly the first five plus Challenges).
`Builder` and `Survivor` are B41 names that do not exist in B42.22.2 and are refused with `400 unknown_preset` and the list,
rather than being silently mapped onto something else. `saveName` is checked against the game's own
`GlobalObject.sanitizeWorldName` and must come back unchanged (`400` otherwise); an unknown `spawnRegion` is `400
unknown_spawn_region` with the regions `SpawnRegionMgr.getSpawnRegions()` knows.

### Development only: `POST /debug/click_to_start` (0.5.0)
Enters the game from the loading screen without a mouse. `GameLoadingState.update()` (bytecode, B42.22.2) returns
`StateAction.Remain` while the static `done` or the static `showedClickToSkip` is false, then sets the instance field
`forceDone` when `Mouse.isButtonDown(0)` (or a joypad is active) and returns `Continue` on the next frame when `forceDone` is
set. This route reads `done`/`showedClickToSkip` and sets that same `forceDone` — the click, without synthetic input.
Reply `{clicked, loadingDone, waitingForClick, note}`; `409 not_loading` (`current state is …`) when the game is not on that
screen, `409 still_loading` with `{loadingDone:false}` while `done` is still false. Confirm with `/health` (`IngameState`).

## UI (since bridge 0.3.0)

Only these two routes touch the game's UI layer. Both run on the game main thread (`GameThread.call`) and work on any
screen (menu or in game).

### `GET /ui/windows`
Read-only list of the **visible top-level** elements of `UIManager.getUI()` (Lua windows are `zombie.ui.UIElement`s whose
`getTable()` is the Lua object; the class name is its Lua `Type`, read through the metatable chain, the title is the Lua
field `title` when it is a string). Reply:

```json
{"ok":true,"survivalGuideVisible":true,"showSurvivalGuideOption":true,"dismissable":["survival_guide"],
 "windows":[{"className":"SurvivalGuide","title":"Survival Guide","x":160,"y":60,"width":1060,"height":655,"dismissKey":"survival_guide"}]}
```
`dismissKey` is non-null only for windows `POST /ui/dismiss` is allowed to close.

### `POST /ui/dismiss`
White-list only. Body `{"target":"survival_guide","persist":false}` (`target` defaults to `survival_guide`; `persist` defaults
to false). Any other `target` is refused with `400 dismiss_not_allowed` and the list of allowed names. Nothing else is ever
closed: spawn-point choice, character creation, faction / safehouse invitations, trade windows and panels a person opened by
hand are not reachable through this route.

What it does for `survival_guide` (the tutorial window titled `Survival Guide` (localized) that opens on its first entry `Walking & Running`; B42.22.2 facts below):
1. `Core.getInstance().setOptionShowSurvivalGuide(false)` (in memory; with `persist:true` also `Core.saveOptions()`, the same
   call the guide's own tick box makes): from now on the guide hides itself when it is created.
2. If `SurvivalGuide.instance` (Lua global) is in `UIManager.getUI()` **and visible**, it calls the guide's own
   `SurvivalGuide:setVisible(false)` through `LuaManager.thread.pcall`. That Lua method also restores the game speed and the
   joypad focus; the tick-box handler `onClickShowSurvivalGuide` is deliberately not used (it opens a "press F1" modal).
Reply `{"ok":true,"target":"survival_guide","wasVisible":true,"dismissed":true,"optionWas":true,"optionNow":false,"persisted":false}`.
`wasVisible:false` is a normal answer (the guide was not open, the option is still switched off). Setting the option first
makes the call race-free against `Events.OnGameStart` creating the window either before or after it.

The runtime's L1 loop calls it once per session, on the first tick in `IngameState`, unless a person has the keyboard
(AI control paused); an older bridge answering 404 only costs a log line.

Media check (`media/lua/client/SurvivalGuide/SurvivalGuide.lua`):
* There is **no Java-side survival-guide manager**; the only jar class with the name is the data class
  `zombie.core.SurvivalGuideEntry`. The window is the Lua class `SurvivalGuide = ISCollapsableWindowJoypad:derive("SurvivalGuide")`
  (title `getText("SurvivalGuide_WindowTitle")`), one instance in `SurvivalGuide.instance`, created by `createSurvivalGuide()` on
  `Events.OnGameStart` and hidden there when `getCore():getOptionShowSurvivalGuide()` is false; F1 toggles it.
* `Core.getOptionShowSurvivalGuide() : boolean`, `Core.setOptionShowSurvivalGuide(boolean)`, `Core.saveOptions() throws IOException`.
* `UIManager.UI : ArrayList<UIElementInterface>` (public static final) and `UIManager.getUI()`;
  `UIElementInterface.isVisible() : Boolean / getX() / getY() / getWidth() / getHeight() : Double`; `UIElement.getTable() : KahluaTable`;
  `KahluaThread.tableget(Object, Object)` (metatable-aware), `pcall(Object, Object[])`.

## Generic native interaction and crafting (since bridge 0.6.0; feeds, `ui_status`, `fps` and `placementCursor` since 0.6.1)

The fixed `/action/*` routes cover the high-frequency things a survival loop does. Everything else the game lets a player do
with an item or a piece of the world is reached through the game's OWN right-click menus: the bridge builds the same menu
the mouse would, lists it, and presses one entry exactly like `ISContextMenu:onMouseUp` (so the click ends up in the game's
own Lua: `ISTimedActionQueue`, `ISWorldObjectContextMenu.onToggleLight`, …). Nothing is written into the game install; the
helper Lua (`PZA`) is compiled in memory with the game's `loadstring` on first use.

Rules that hold for all four routes (all found on the real B42.22.2 client, see the probe in `logs/generic-interact-probe/`):

* One main-thread job per request. A menu is built, read and reset inside that single job (the per-player root menu and its
  sub-menu pool are put back exactly), so nothing is drawn for a frame and nothing leaks (a 100-menu loop left the UI list,
  FPS and heap where they were).
* The game must not be paused (`409 game_paused`; a paused game builds no menu) and the player's own root menu must not be
  open (`409 menu_busy`).
* The world menu is built for the floor the character stands on: `target.z` other than that is `409 other_floor`. The click
  position is the exact screen position of the target square (`ISCoordConversion.ToScreen / zoom`).
* The option objects of a menu are pooled and rewritten by the next menu: they are never kept. `invoke` rebuilds the menu and
  finds the entry again by `path`, then checks `expectFn`.
* Names are localised and only for showing; the contract is `fn` + `path`.

### `POST /interact/options`
Body `{ "target": {"kind":"item","itemId":123} | {"kind":"world","x":2152,"y":6086,"z":0?}, "maxDepth": 3 (1‒6), "includeUnavailable": true }`.
An item may be carried, in a box in reach, or on the floor. Reply:

```
{ "ok": true, "ms": 4.2, "floorZ": 0, "digest": "c6770697", "count": 7,
  "options": [ { "path": [1,3], "label": "关闭窗帘", "fn": "ISWorldObjectContextMenu.onOpenCloseCurtain",
                 "class": "direct", "available": true, "reason": null, "children": [] }, … ] }
```

* `path`: the 1-based index of the entry at each menu level from the root; stable for the `invoke` that follows as long as the
  menu is the same (`digest` is a hash of the listed `path:fn` pairs, so a caller can tell).
* `fn`: the Lua function the entry runs (the inner one for entries wrapped in `ISContextMenu.onGetUpAndThen`); `null` on a submenu header (`class:"group"`).
* `class`: `direct` (queues an action or flips something), `panel` (opens a display / work window: clothing, TV, fluids, stove dial, crafting window),
  `destructive` (really breaks / removes / dumps something: smash window, remove curtain, disassemble), `needs_cursor` (waits for a placement
  cursor: `ISPlace3DItemCursor`, `TrapBO`, build cursors), `needs_input` (waits for typing or a choice: rename box, alarm clock, sleep-length dialog), `group`.
* `needs` (0.6.1): set on an entry the bridge can feed what it waits for: `confirm` (the sleep yes/no dialog `onSleep`), `inputText` (a rename box), `placeAt` (`onPlaceItemOnGround`, `ISTrapMenu.onPlaceTrap`), `oven` (the stove dial `onStoveSetting`, feeding it is optional). `null` otherwise.
* `reason`: for an unavailable entry, the game's own tooltip (missing tools, skills…).
* Only pure interface housekeeping is left out: favourite, “unwanted”, “no recipes” (the “forbid crafting” switch).
* Errors: `404 target_not_found`, `409 game_paused | menu_busy | other_floor`, `400` for a malformed target.

Real-machine sizes (this machine, B42.22.2): item menus 2.3–6 ms on the main thread (the first call, which builds the function-name map, 37 ms), world
menus 2–19 ms, 2–9 entries per square.

### `POST /interact/invoke`
Body `{ "target": {…same…}, "path": [1,3], "expectFn": "ISWorldObjectContextMenu.onOpenCloseCurtain", "digest": "…"? }`.
Checks, in this order: the path exists (else `409 option_changed`), the entry runs `expectFn` (outer or inner function; else `409 option_changed`
with the `fn` it runs now), `class` is not `needs_cursor` / `needs_input` **unless what it waits for is fed** (0.6.1, below; else `409 unsupported_interactive_input`, nothing is clicked), the entry
is available (`409 not_available` with `reason`), and — only if `digest` is sent — the menu is the listed one (`409 option_changed`). Then the menu
is reset and the entry's own `onSelect` is called. Reply:

```
{ "ok": true, "accepted": true, "fn": "…", "label": "关闭窗帘", "class": "direct",
  "queue": ["ISWaitWhileGettingUp"], "instant": false,
  "uiToken": "ui-6", "openedUi": [ {"className":"ISHandcraftWindow","title":""} ], "ms": 3.5 }
```

* `queue`: the game's action queue after the click. `instant`: the click queued nothing (its effect, if any, already happened). A caller waits for the
  queue to run out with `/state.currentActions`.
* **UI stays bound to the operation.** Windows the click opens are NOT hidden: they stay up so a viewer can read them. Which windows belong to this click is
  decided by tagging, not by diffing `UIManager.UI`: `ISUIElement.addToUIManager` is wrapped (the wrapper records an element only when it was not
  already in the UI and is not one of the HUD classes `ISInventoryPage / ISEquippedItem / ISChat / ISHotbar / …`), `ISTimedActionQueue.add` is wrapped so an action queued
  during the click joins the tag, and every queued action's `start / update / perform / stop / waitToStart / complete` runs with the tag active — so a window a
  timed action opens later (the stove dial `ISOvenUI` is built by `ISOvenUITimedAction` after the character has walked there, and that action pops itself off the queue first) is still claimed.
  `uiToken` names that group (it is returned whenever the click opened a window or queued an action, `null` otherwise).
* A click that turns out to wait for the mouse or the keyboard although its name did not say so (a drag cursor appears, or an `ISTextBox` /
  `ISModalDialog` / `ISColorPicker` is opened) is undone on the spot (cursor cleared, the windows of the tag closed, the action queue cleared) and answers
  `409 unsupported_interactive_input` with `posthoc:true`.
* Other errors: `404 target_not_found`, `409 game_paused | menu_busy | other_floor | interact_failed` (the Lua `onSelect` threw).

### `POST /interact/close_ui`
Body `{ "token": "ui-6" }`. Closes ONLY the windows recorded under that token (calling `close()` when the window really has a `close` function — `ISOvenUI.close` is a button field that shadows the
method —, else `setVisible(false)` + `removeFromUIManager()`), then drops the references. Reply `{ "ok": true, "token": "ui-6", "found": true, "closed": [ {"className":"ISHandcraftWindow","title":""} ] }`.
Idempotent: an unknown, expired (15 min) or already closed token answers `found:false, closed:[]`. The HUD, panels somebody else opened and other tokens are never touched.

### `GET /craft/recipes?scope=available|canPerform&limit=40`
The B42 `CraftRecipe` system (965 recipes in the vanilla game), evaluated with `HandcraftLogic` for the character over the containers it can reach: `valid` = learned / visible to the character
(474 on a fresh character), `canPerform` = materials, tools and surroundings are there right now, `available` ≥ `canPerform`. `scope=canPerform` lists the first, `available` (default) the second;
`limit` 1‒200, runnable ones first. Reply:

```
{ "ok": true, "scope": "available", "total": 965, "valid": 474, "canPerform": 3, "available": 3, "count": 3, "truncated": false, "ms": 3.8,
  "recipes": [ { "name": "RipSheets", "displayName": "撕开窗帘布", "category": "…", "timeTicks": 40, "canPerform": true,
                 "inputsSummary": "窗帘布", "outputsSummary": "碎布条 x10" } ] }
```
`inputsSummary` / `outputsSummary` use the game's own item names (first two candidates of a slot, `…` when there are more; `[tool]` marks a kept tool). A whole scan is 4–9 ms.

### `POST /craft/start`
Body `{ "recipe": "RipSheets", "keyItemId": 219938864? }`. The recipe may be given with or without the `Base.` prefix. It goes through the same door the handcraft window uses, in **manual input mode**:
`HandcraftLogic.new → setContainers → setIsoObject(findCraftSurface) → setRecipeFromContextClick(recipe, keyItem) → canPerformCurrentRecipe → ISEntityUI.HandcraftStart → startCraftAction`
(the automatic mode makes `ISHandcraftAction.FromLogic` throw “expected KahluaTable, got Boolean”, which is why the key item is needed: without `keyItemId` the first
valid non-tool item of the recipe is taken). Inputs outside the main inventory are moved in first. Reply `{ "ok": true, "recipe": "RipSheets", "accepted": true, "queue": ["ISHandcraftAction"], "keyItem": "Base.Sheet" }`.
Errors: `404 recipe_not_found`, `409 recipe_unavailable` (not learned), `409 cannot_perform` (materials / tools missing), `409 craft_refused`.

### 0.6.1: feeding what the mouse or the keyboard would give

`POST /interact/invoke` takes four optional extras. Each one is applied only when the entry clicked really waits for it (a feed for a plain entry is ignored), and each one
ends in the same call the game's own click ends in — nothing is bypassed. Not fed, the entry still answers `409 unsupported_interactive_input` (`needs` says what is missing).

| body field | for | what the bridge does |
|---|---|---|
| `placeAt: {x, y, z?}` | `onPlaceItemOnGround`, `ISTrapMenu.onPlaceTrap` (the 3D placement cursor `ISPlace3DItemCursor` / `TrapBO`) | the square must be loaded (`404 target_not_found`); the fields the mouse writes every frame are set by hand (`selectedSqDrop`, `render3DItem{X,Y,Z}Offset` .5/.5/`getSurface`, `Rot` 0), the cursor's own `isValid(sq, false)` is asked (`409 invalid_placement` when the square cannot take it: out of reach, blocked, in a wall, too heavy; the cursor is cleared and nothing is queued), then `tryBuild(x, y, z)`. Reply `fed:["placeAt"]`; the transfer, the walk and the drop are queued under the click's `uiToken`. |
| `inputText: "…"` (≤ 120 chars) | `onRenameBag` / `onRenameMap` (`ISTextBox`) | `entry:setText(text)` then the box's own `yes` button handler; the box's hidden `ISColorPicker` goes with it. Reply `fed:["inputText"]`, no window is left. |
| `confirm: true` | `onSleep` (`ISModalDialog` "sleep?") | the dialog's own `onClick(yes)`: its callback (`onConfirmSleep`) queues the walk to the bed under the click's token. |
| `oven: {toggle?, want?, temp?, timer?}` | `onStoveSetting` (`ISOvenUI`) | the dial is built late (`ISOvenUITimedAction` after the walk), so the values are applied **the moment the window exists** (the `addToUIManager` wrapper of the tag): `temp` (0‒300) and `timer` (minutes, 0‒120) go into the knobs and are written to the stove (`ui:ChangeKnob()`: the dial resets unwritten knobs from the stove every frame), then `ui:onClick(ui.ok)` — the dial's own on/off button — unless `toggle:false`, or `want:"on"|"off"` says the stove is already as wanted. Without an `oven` object the dial is pressed once (the default confirm). The window **stays up** (a viewer can read it) until `close_ui` of the token. |

The reply gains `fed: []` (what was fed) and `ovenFeedPending: true` for a stove dial. Defaults and limits found on the real B42.22.2 client:

* A press of the dial's OK button reaches the stove one tick later (it travels as `sendClientCommand('stove','setOvenParamsAndToggle')`): `activatedAfter` in the report right after the click can still be the old state; the fixture's `state` a moment later is the truth.
* The sleep dialog is only reachable through an entry that the world menu of this client does **not** list for beds (checked on bed squares on two floors: the world menu offers rest-on-chair, sit and walk entries, no `onSleep`; `onSleep` is only called by the joypad prompt in the vanilla Lua). The `confirm` feed is implemented against the vanilla `ISWorldObjectContextMenu.onSleep` → `onConfirmSleep` path and could not be run end to end here: sleeping keeps its own `POST /action/sleep`.

### `POST /interact/ui_status`
Body `{ "token": "ui-6" }`. How the operation behind a token stands, read only: `{ "ok": true, "token": "ui-6", "found": true, "pending": 0, "windows": [ {"className":"ISOvenUI","title":""} ], "feed": { "ok": true, "ui": "ISOvenUI", "activatedBefore": false, "temp": 150, "timer": 5, "powered": true, "pressed": true, "activatedAfter": false } }`.
`pending` is how many queued actions of that operation are left; `feed` is what the stove dial did when it opened (`null` until it has; `err:"no_power"` when the stove has no electricity and the button was not pressed). `found:false` for an unknown or closed token.

### Other 0.6.1 additions
* `GET /health` carries `fps` (`GameWindow.averageFPS`, one decimal) so a caller can see that its menu reads did not cost frames.
* `GET /state` carries `placementCursor`: the class of the placement / build cursor the player is dragging (`getCell():getDrag(0)`), or `null`. Building a menu cancels a cursor, so a caller reads no menus while it is not `null`.
* `GET /nearby/fixtures`, `/nearby/tvs` and `/nearby/beds` are what the runtime's safe-state prefetch merges (one request per square, not per object).

## Bridge 0.6.2: the engine's verdict on every timed action (`/state.actionSeq`, `/state.recentActions`)

An empty `/state.currentActions` never meant "it was done": the same empty queue is what `isValid()` returning false leaves
(the game kicks the action out silently), a transfer that a wall or a reach cancelled, a craft the game refused to start, a hit
that interrupted the character. 0.6.2 reports what the **engine itself** did with each action, for every `ISTimedAction` of
the local player — the bridge's own actions, the generic `/interact/invoke`, `/craft/start`, all of them.

**B42.22.2 lifecycle** (read from `media/lua/client/TimedActions/ISTimedActionQueue.lua`, `shared/TimedActions/ISBaseTimedAction.lua`):
`ISTimedActionQueue.add(action)` (and `addAfter`) returns without queueing when `action.ignoreAction`, the character is asleep,
or it is dragging a corpse; otherwise the action is appended and, when the queue was empty, `action:begin()` starts it at
once. The game then calls `action:perform()` when the work is done (`ISBaseTimedAction:perform` → `queue:onCompleted(self)`
starts the next one), or `action:stop()` when it is interrupted — `stop()` is also what runs when the engine finds
`action:isValid()` false while it works (`ISBaseTimedAction:stop` → `queue:resetQueue()`). `resetQueue` / `clearQueue` call
`action:forceCancel()` on every action that had **not started yet** (that is the only call they get), and a stalled action
(`hasStalled`) is removed by `onCompleted` with neither `perform` nor `stop`.

**The tracker** (`pzagent.action.ActionTracker`; a small Lua chunk `PZAT`, compiled with the game's own `loadstring` on the main
thread by a TickPump task and living only in the running game's Lua state — nothing is written to the install; installed again
after the Lua state is rebuilt, never twice):

* wraps `ISTimedActionQueue.add` and `addAfter`; for an action whose `character` is the local player it assigns the next
  `actionSeq` (monotonic, starts at 1 per game session) **before** the call and wraps the action's own `perform`, `stop` and
  `forceCancel` (idempotent: a re-added action keeps its number and is never wrapped twice). If the queue dropped the action at the door
  (`hasAction` false afterwards) the number is given back and no verdict is ever written for it.
* the **first** verdict wins and is final: `perform()` → `completed`; `stop()` → `invalid` when `action:isValid()` is false
  at that moment (the silent kick-out), else `cancelled` (an interruption: a hit, a walk, `POST /action/stop`); `forceCancel()` →
  `cancelled`. An action that left the queue with none of the three (a stall) is found by a sweep when `/state` is read and ends
  `cancelled`. `completed` never turns into anything else.
* a ring of the last 32 verdicts; the table of actions still waiting holds nothing that has left the queue. No leak: every
  reference is dropped with the verdict.

**`GET /state` additions** (absent when the tracker is not in the Lua state — a caller must then fall back to the queue and a read-back):

```json
{"actionSeq": 41,
 "recentActions": [{"seq": 39, "type": "ISInventoryTransferAction", "outcome": "completed", "tick": 90211},
                   {"seq": 40, "type": "ISWalkToTimedAction", "outcome": "cancelled", "tick": 90260},
                   {"seq": 41, "type": "ISOpenCloseDoor", "outcome": "invalid", "tick": 90301}]}
```

`actionSeq` is the cursor: the number of the latest action the queue took. `recentActions` are the last ≤ 10 verdicts, oldest
first (order of ending, not of number); `outcome` is `completed | cancelled | invalid`; `tick` counts game `OnTick`s since the
tracker was installed. A caller reads `actionSeq` **before** it asks the bridge to queue something and, after the call, treats
every entry with `seq > cursor` that is not `completed` as an action the engine ended unfinished — not caused by itself when it
did not call `/action/stop` in between.

The runtime (`dag-executor.ts` `waitActionOutcome`) uses exactly that for `interact`, `craft`, `door`, `climb_window`,
`loot_nearby`, `store_loot` and `bandage`: any such action ending `cancelled`/`invalid` is a `blocked` step with code
`action_cancelled`. The step-specific read-backs stay (the door's state, the crossed window — the climb itself is an
animation that may never be an action —, the pack after a craft or a transfer, the wounds after a dressing); a bridge older than
0.6.2 reports neither field and the runtime falls back to them alone.

## Bridge 0.7.0: the 60 Hz cerebellum (`pzagent.cerebellum`)

0.7.0 adds a second, independent way to act: instead of queueing the game's Lua timed actions, the bridge replaces the
player's `CharacterInputComponent` with a `BridgeInputComponent` and presses keys the way a human would, **once per rendered
frame, on the main thread, right before `IsoPlayer.update()` reads its inputs**. Everything above 0.6.2 (all `/state`,
`/nearby/*`, `/interact/*`, `/craft/*`, `/action/*`, the ActionTracker) is unchanged; `/health` only gains
`cerebellum:{installed,armed,faults}`.

Safety floor: every override catches `Throwable`; the first failure disarms the hand for good and the tick pump puts the original
component back (an exception escaping `frameStep` would make `IngameState` save a `_crash` world and disconnect). Each frame
the brain also releases the hand on: a human key (`Forward/Backward/Left/Right/Aim/Attack/Melee/Run/Sprint/Interact/Crouch/
ManualFloorAtk`) or a real mouse move > `mouseThresholdPx` (8), `GameTime.isGamePaused()`, a dead character, or an expired lease
(`ttlMs`). The aim cursor is written into `zombie.input.Mouse.x/y` each frame (the next `Mouse.update()` restores the real one).

### Orders: `POST /ctl/intent`, `POST /ctl/release`, `GET /ctl/state`

```json
POST /ctl/intent
{ "kind": "combat" | "navigate" | "idle",
  "stance": "clear_pocket" | "lure_to_fence" | "hold_doorway" | "peel_retreat"      // combat
          | "enter_building" | "go_room" | "approach" | "head" | "goto",            // navigate
  "anchor": { ... }, "params": { ... }, "ttlMs": 400 }
```

An order is immutable and holds the hand only while its lease lives: re-POST the same body (same kind/stance/anchor/params) to
renew it (the running state machine is kept); a different body replaces the order. Defaults (`Intent.java`): `ttlMs` 400 for combat,
8000 for navigate, clamped to 100‒600000; the runtime always sends 12000 and renews every 4 s. `POST /ctl/release {"reason":"..."}` drops the hand at once. `POST /ctl/install` / `/ctl/uninstall` swap the component
explicitly (an intent installs it on demand); a faulted component stays out until the game restarts.

Short forms (0.7.0 stairs): `"mode"` is accepted for `"stance"`, and a top-level `"room":"bedroom"` for `anchor.roomName`, so `{"kind":"navigate","mode":"go_room","room":"bedroom"}` is a complete order.

| stance | anchor | params (all optional) |
|---|---|---|
| `clear_pocket` | – | `engageRange` 9, `maxEngaged` 3, `staminaFloor` 0.15, `useWeapon` true, `predict` true, `boneOffset` 0.2, `swingMargin` 0.08, `windupWeapon` 0.22, `windupShove` 0.14, `lockWeapon` 0.62, `lockShove` 0.52, `biteRadius` 0.95, `leadMax` 0.25, `shoveBelow` 0.95, `dangerGap` 1.15, `finishSafe` 3.5 (all read in `Combat.configure`) |
| `lure_to_fence` | `{x,y,side:"N"\|"W",stand:"S1"\|"S2"\|"auto"}` – an entry of `/fences` (`side` default `N`, `stand` default `auto` = the side the character is on) | `standDist` 0.85, `flank` 0 + the pocket params |
| `hold_doorway` | `{x,y}` the doorway square | the pocket params; `leash` 1.6 = how far from the frame square it may give ground |
| `peel_retreat` | – (`dir` may be given in the anchor instead) | `dir` (compass or degrees, else away from the horde), `distance` 25 |
| `enter_building` | `{buildingDefId}` or `{x,y}` inside it | `run`, `allowWindow`, `allowHop`, `clearance`, `timeoutMs`, `arrivalRadius` |
| `go_room` | `{roomDefId}` or `{roomName,[buildingDefId],[z]}` – any floor of the building (and a basement under it): the nearest room of that name on the character's own floor wins, a room on another floor costs 12 tiles per floor, `z` (anchor or params) pins the floor | same |
| `approach` | `{x,y,[z]}` of the object / container / door; `z` = the floor it stands on (omitted: the character's own) | `standoff` 1.0 + same |
| `goto` | `{x,y,[z]}` | same |
| `head` | `{dir,dist}` (`N/NE/E/SE/S/SW/W/NW` or degrees) | same |

Combat stances (all frames on the main thread, no allocation in the hot path):

* **clear_pocket** – holds the aim up on the nearest standing zombie (aim >= 1 frame before any press, the weapon cone is
  honoured by snapping the body angle when it is off), swings when the zombie's nearest-bone distance minus a closing-speed lead
  enters `reach - swingMargin`, shoves when the zombie is very close / the weapon is weak, steps on a downed zombie until
  `isBeingSteppedOn()` while others still stand, and harvests the downed with a 5x floor swing (or a stomp when unarmed) once nothing
  standing is about to arrive. Retreats along a 24-candidate arc scored by 5-tile look-ahead (walls, doors, fences, zombie sectors)
  when the hands are busy and a zombie is inside `dangerGap`.
* **short-horizon prediction** (0.2-0.5 s, linear extrapolation of each zombie's smoothed velocity, +20 % inside 3 tiles for the lunge):
  the swing/stomp is vetoed when a second standing zombie is predicted inside `biteRadius` during the foot-lock (`lockWeapon` 0.62 s; a
  measured swing keeps `attackStarted` for 0.60-0.85 s, p50 0.72 s) and the retreat arc has room (quality >= 0.35, not blocked);
  a retreat that does not move the character (< 0.12 tiles) for 0.33 s sets `pinned` (event `pinned`, counter `pinnedEvents`): the veto is off for 1 s and the hands do the work
  (a veto without an exit used to freeze the character between three zombies);
  **lineUp** (`clear_pocket` only, not while pinned): when the standing zombies within 4.5 tiles come from directions more than 75 degrees apart and the target is
  inside 3.4 tiles, the character backs off along the open side so they string out into a line (counter `lineUpFrames`);
  the swing is released `closing x windup` early (<= `leadMax`); a vaulting fence zombie is pre-announced; retreat candidates look
  5 tiles ahead.
* **the pocket** (`Threats`): only zombies the character can be reached by are in it. A zombie with no open line through the game's own vision test
  (`LosUtil.lineClear` Blocked: a solid wall; or ClearThroughClosedDoor further than 1.8 tiles: a shut door) is left out of every array, counted in
  `pocket.walled` and never a target, a threat, a retreat repulsion or a reason for an order to stay open (soak-v2: two `clear_pocket` orders
  stood 45 s holding a weapon at zombies on the other side of a wall). Of the zombies in the pocket a standing one is **live** when it is inside
  2.2 tiles, vaulting, or closing in faster than 0.2 tiles/s inside 9 tiles (`pocket.live`; `pocket.active` = live + fallen ones within 4.5 tiles).
  A standing zombie that just stands there five tiles off is in the pocket but not live.
* **harvest before wait** (`clear_pocket` / `lure_to_fence`): the fallen come first when a fallen zombie is within 4.5 tiles and no standing zombie
  is live, and after 2.5 s of standing on one without a blow (`suppressFrames`) unless something live is inside 2.4 tiles (event `harvest_override`,
  counter `harvestOverrideFrames`): the 5x floor swing / stomp runs at once instead of stepping on it until the lease ends (soak-v2: 104 s, `stepF` 5817,
  `swingF` 0).
* **peel_retreat** – (1) *self-defence*: a standing zombie inside 1.15 tiles that is not crawling, vaulting or already reeling is shoved (face it, aim
  >= 2 frames, `melee`; event `guard_shove`, counter `guardShoves`) before the retreat goes on — except one trailing behind a character that is running
  away at >= 1.2 tiles/s (it cannot bite) and is not already within 0.8 tiles; (2) *the way out*: indoors (`square.getRoom() != null`) and not calm
  (a standing zombie within 8 tiles, or a fallen one within 4.5 — they get up) the retreat does not orbit the room: `Navigator.beginExit` runs a
  Dijkstra over the same edge graph to the nearest open ground outside (`getRoom() == null && isOutside()`, ground floor, stairs allowed, a pushable
  door costs 4, an openable window 9, locked / barricaded openings are walls, squares within 2 tiles of a standing zombie cost up to 12 more) and walks it
  running, pushing doors open on the way (events `exit_route`, `no_exit`, `exit_failed`; counter `exitRoutes`); (3) *the going-nowhere watch* (`SpinWatch`:
  position every 0.25 s over 3 s): net movement under 1.2 tiles in 3 s with a live zombie within 4 tiles turns the retreat into close defence for up to 6 s
  (`brawl`: the clear_pocket logic without the step-back vetoes, ends early when nothing live is within 2 tiles for 0.4 s, or as `peeled` after 1.5 s calm; events
  `trapped_indoors` / `trapped`, `brawl_end`, counter `trapped`) and, indoors, blows the fuse `trapped_indoors` so the thinking layer hears it.
* **lure_to_fence** – stands `standDist` from the fence line, aims at the vaulter and shoves it the moment `ClimbFenceStarted` /
  `ClimbWindowStarted` is set (any hit pins it: `climbFenceWindowHit`), then harvests it on the ground.
* **fuses** (emitted as `fuse` events, `combat.fused` / `combat.fuseReason` in `/ctl/state`, and the stance turns into a running disengage that releases
  with `fuse_cleared` after 2 s without a standing zombie within 8 tiles): `stamina` (endurance below `staminaFloor`), `bleeding` (a new bleeding/bitten part), `too_many:<n>`
  (more than `maxEngaged` standing zombies within 5 tiles), `retreat_blocked` (no retreat arc for 0.5 s with a zombie inside 1.5 tiles), `trapped_indoors` (see peel_retreat).
  `no_progress` (soak-v2-final: a stalled fight, see below). `peel_retreat` ends itself with
  `peeled` (`distance` tiles travelled, or 1.5 s of *calm* after 3 tiles, calm being: every reachable zombie - standing, crawling or **fallen** - farther than
  6.5 tiles (7.5 when the character is bleeding, 6 indoors while bleeding; walled-off zombies are not in the pocket), and none of them has come 0.35 tiles
  closer since the calm began).
* **release reasons** (`lastRelease.reason` in `/ctl/state`, the way a runtime tells how an order ended — an order that finished by itself has `intent: null`):
  `nav_arrived` (navigator `reason` `entered_building` / `reached` / `blocked_short`), `nav_failed` (navigator `reason` `no_entrance`, `unreachable`, `no_building`, `no_room`,
  `no_target`, `goal_not_standable`, `player_unloaded`, `timeout`, `aborted_zombie`, `stalled`, `stuck`, and the two guards of a navigation order: `bleed_new`, `blocked_by_zombies`), `peeled`, `fuse_cleared`, `lease_expired`, `human_takeover`,
  `paused`, `dead`, `release_requested`, `uninstall`.

Planning: the A* runs in slices of 0.8 ms per frame (status `planning` -> `moving`), so a failed search over 4000 nodes (~11 ms in
one piece) no longer shows up as a long frame. Stalls are caught two ways: 2.5 s without 0.15 tiles of progress, and 6 s without reaching the
current waypoint (a slowly turning body can orbit a waypoint; the capture radius grows the longer a waypoint is the target and a waypoint the
character already passed is accepted).

`GET /ctl/state` returns the intent, lease, `armed`, fault text, the pocket (`tracked/standing/prone` of the zombies that can reach the character, `walled` = shut out by a wall or shut door, `live`, `active`, `nearestStanding`,
per-zombie `steppedOn/climbing/live/speedType/vx/vy`), combat counters (`swings, shoves, chops, stomps, hitsObserved, predictionVetoes,
predictionBackoffs, leadPreSwings, fencePins, steppedOnFrames, retreatFrames, facingSnaps, guardShoves, exitRoutes, trapped, harvestOverrideFrames, damageEvents (one per
half a point of health lost), newBleedEvents`), the
navigator state and the last 24 events. `GET /ctl/events?since=` is the structured event ring (`intent, release, fuse, fault,
human_takeover via release, door_toggle, climb, nav_*, fence_*`). `GET /ctl/trace?since=<row>&limit=` returns the per-frame trace
(`cols` + `rows`: frame, ms, position, forward, aim error in degrees, target id/distance/dot, phase, flag bits, move input, standing
and prone counts, health, endurance, kills, vetoes, leads); flag bits: 1 aim, 2 melee, 4 attack, 8 floor, 16 move, 32 swinging,
64 stepped-on, 128 veto, 256 retreat, 512 suppress, 1024 snap, 2048 fused, 4096 climb target, 8192 can-attack, 16384 lead. `GET /ctl/plan`
returns the last navigation plan and the walked trail.

### The last three fatal defects of the 70-minute soak (bridge 0.7.0, B42.22.2 `pz-verify-fixes2`)

*Defect 1 - 45 s and 30 s of swings, not one kill (soak-v2-final 06:53:29, 07:00:09: `swingF` 1919 / 1227, `kills` 0).* The character held a crowbar (reach 1.25, aim error
0-0.3 deg: the blows were aimed, `hitsObserved` 20 and 19 - every one reacted) and pressed `attack` at a *standing* zombie 1.2-1.26 tiles off, `manualFloorAtk` + `attack` at the fallen one under
its feet. Reproduced with `/debug/zombie` (verify-fixes2): a blow that lands 1.04-1.06 tiles from the zombie's centre takes **0.10-0.14** health off and leaves it in a hit
reaction (`ZombieHitReactionState`, 3-4 s) that holds it at the edge of reach while the next blow re-stuns it; one that lands at 0.64 takes 1.4 and a floor blow at 0.77 takes 1.8-2.5. The
window (`de - lead <= reach - 0.08`, `de = d - 0.2`) opens at 1.37 tiles and `shoveBelow` 0.95 turns every blow closer than that into a shove, so the weapon is mostly swung at
the graze distance. And because the standing branch owns the frame while *any* standing zombie is live (inside 2.2 tiles), the fallen one under foot (the high-damage target) waited: the order
`stepF` 1,300 / `swingF` 17 / `chops` 3 in 38 s. Fixes: a **reeling** standing
zombie (`Threats.reeling`: hit reaction / stagger) is *not* skipped (its blows build up: 0.05, 0.1, 0.17 ... 1.4 and a knockdown after about eleven; skipping them was tried and made fights slower), but when every live zombie is stunned and >= 1.0 tiles off the fallen come first
(`Tactics.harvestFirst`/`liveAllStunned`); a crawler (`isCrawling`) is hit with the floor channel from 0.95 tiles; and the **no-progress guard** (`ProgressWatch`): a window of 8 s
with no kill, no zombie fewer and under 0.3 engine health taken off the zombies within 4.5 tiles (`Threats.healthSum`, the engine health of each) is a stalled one: the first turns the fight
round for 8 s (event `no_progress` level 1: the fallen first, weapon blows only from `strikeDist` 0.85 + lead (param; the normal window is not narrowed: measured, a permanently narrower window made 3-zombie fights slower), close in to arm's length, shoves under 0.95), the second blows the fuse `no_progress` (reported to the runtime as a
blocked fight instead of 45 s of swings after 16 s). `/ctl/state` `combat.noProgressStalls`.

*Defect 2 - bleeding.* A `navigate` order now watches the character: **fresh bleeding / a new bitten part, or 4 health lost since the order began, ends the walk at once** (event `bleed_new`,
release `nav_failed`, navigator `reason` `bleed_new`; param `bleedGuard: false` turns it off). gen 30 walked 11 s with a bitten neck at 3.7 hp/s. `peel_retreat` is over only at
`Tactics.peelCalmDistance` (6.5 tiles; 7.5 bleeding; 6 bleeding indoors) from the nearest *reachable* zombie of any kind: gen 32 was "peeled" two tiles after two zombies went down and
bled to death. A bleeding retreat also never reports `peeled` while a fallen zombie lies within that distance (they get up).

*Defect 3 - walking into a pack.* A `navigate` order (`head`, `enter_building`, `go_room`, `approach`, `goto`) is ended every frame by `NavGuard`: two standing zombies within 4 tiles that are
ahead of the walk (cos >= 0.2 with the leg's direction) or closing in (>= 0.25 tiles/s), or one within 2.2 tiles, end it as `blocked_by_zombies` (event `nav_interrupted_threat`, release
`nav_failed`, navigator `reason` `blocked_by_zombies`; param `threatGuard: false` turns it off). Only zombies in the pocket count: other floors, walled-off ones and zombies on the far side
of a window (`Threats.window`, `LosUtil` ClearThroughWindow, unless already climbing) never trip it, so a pack pounding on the safehouse's windows does not stop a `go_room` inside; fallen zombies
do not count and a crawler only within 1.5 tiles. The scan range grew from 12 to 15 tiles, and the direction scoring of a retreat (`peel_retreat` / a fuse) now weighs the standing zombies
6-15 tiles ahead in each candidate direction (`crowd`, weight 1.8) so it picks open ground. `/ctl/state` `navGuard` = `{ bleed, threat, interrupts }`.

Development helpers added for this work (vanilla calls only; `POST` unless noted): `GET /debug/zombies?radius=8` (id, position, health, onFloor, knockedDown, crawling, state, hitReaction, fwd, ...),
`/debug/zombie {id, x?, y?, health?, knockdown?, behind?, crawl?, idle?}`, `/debug/wound {part, kind: scratch|cut|bite, bleedingTime?, damage?}`, `/debug/heal`.

### Navigation: edge-semantic A*

Squares are nodes, 8-neighbour moves (a diagonal needs four open edges). Edge kinds come from the N/W flag bits of the owning square
and are only looked at with the object API when flagged: `open`, `door_open`, `door_openable` (cost 4; pushed open with
`ToggleDoor` once within 1.25 tiles), `door_locked` / `door_blocked` (locked without a key from the outside, barricaded, obstructed:
**hard wall**), `window_climb` (cost 9, only with `allowWindow`; a closed unlocked window is opened first), `hop_low` (cost 12, only
with `allowHop`, otherwise infinite - the old "hop, step, hop back" loop cannot be planned), `wall`, `square_blocked`. A locked door
opens from the inside (the engine's `canBeOpenFromInside`). A plan that fails answers `no_entrance` / `unreachable` with the blocked
edges it met; a stuck step (0.7.2: 0.7 s without 0.10 tiles, three in a row give up; 0.7.0-0.7.1: 2.5 s without 0.15 tiles) blacklists the edge for 30 s and replans.

### Stairs: 3D A*, cross-floor `go_room` / `approach` / `goto` (0.7.0, B42.22.2)

Facts read from the game jar (`javap -c` + a Vineflower decompile of `IsoGridSquare` / `IsoMovingObject` / `SpriteDetails.IsoObjectType`, not guessed). The
task text names `isStairsTN()`, `IsoFlagType.StairsBN` and the like; **B42.22.2 has none of them**: a stair tile is an `IsoObjectType` (`stairsBN, stairsMN, stairsTN,
stairsBW, stairsMW, stairsTW`) and the only `IsoGridSquare` accessors are `HasStairs() = HasStairsNorth() || HasStairsWest()` (`TN|MN|BN` / `TW|MW|BW`), `HasStairTop()`
(`HasStairTopNorth` = `has(stairsTN)`, `HasStairTopWest` = `has(stairsTW)`), `HasStairsBelow()` (the square below, same x y, has stairs), `getStairs()`,
`getStairsDirection()` (`N` or `W`), `getStairsHeightMin/Max()`, `isStairsEdgeBlocked(dir)`, `isSameStaircase(x,y,z)`; `IsoObject` has `isStairsNorth/West/Object()`; the only
stair flag in `IsoFlagType` is `attachtostairs`.

* **A flight = 3 squares of the lower floor in a line** (`isSameStaircase`): a north flight whose top tile `TN` is at `(x, y)` has `MN` at `(x, y+1)` and `BN` at `(x, y+2)`
  (the character climbs toward **-y**); a west flight: `TW (x, y)`, `MW (x+1, y)`, `BW (x+2, y)` (climbs toward **-x**).
* **Foot** (where a character steps onto the bottom tile): `(x, y+3, z)` / `(x+3, y, z)`. **Landing** (where the top tile lets out): the square beyond the top tile **on the floor
  above**, `(x, y-1, z+1)` / `(x-1, y, z+1)` (`CalculateCollide`: from `stairsTN` a move to `y-1, z+1` is not a collision; from `(x, y-1, z+1)` a move to `(x, y, z)` that `has(stairsTN)` is not one
  either). The three squares above the flight on `z+1` are a **well with no floor** (`/debug/stairs` shows them `standable:false`, flags `WallW` on the wall side only): a character that
  steps from the landing into the well simply walks down the flight, so the navigator takes the landing and the turn after it exactly (see below).
* **The engine carries z**: every tick `IsoMovingObject.doStairs()` sets `z = current.getApparentZ(x - sx, y - sy)` while the character is on a stair tile: bottom `0.01 -> 0.3333`, middle
  `0.3333 -> 0.6666`, top `0.6666 -> 1.0` along the axis (`fy`/`fx` of the tile, the top end is `y = top.y`); on leaving a top tile `z` is rounded to the floor above
  (`setZ(Math.round(z))`), and stacked flights (a basement flight under a ground-floor flight) give the lower one priority at `z - floor(z) < 0.1`. The synthetic input of the 60 Hz
  `BridgeInputComponent` goes through the very same `updateMovementFromInput` as the keyboard, so **walking the axis is all it takes**: no z is written by the bridge.
* **Sideways is a wall**: `CalculateCollide` answers "collide" for a step into / out of `MN`, `BN`, `MW`, `BW`, `TN`, `TW` that is not along the flight's axis, and a flight's sides carry
  `collideW` / `WallW` (`/debug/stairs` flags): cutting the corner into a flight, or off its side, is a stuck body, never a way up.
* **A basement is a `BuildingDef` of its own** under the house (B42): from the house `/topology` and `go_room` follow the basement stairs, the rooms come back with
  `buildingDefId` = the house and `ownBuildingDefId` = the basement's.
* Not in the game: `getStairsHeightMax` answers `0` for a bottom tile (the second `MN/MW` test where `BN/BW` was meant, an engine quirk); `getApparentZ` is the truth the physics uses.

Navigator (`Navigator` / `Stairs` / `Edges.STAIRS`): the A* state is **`(x, y, z)`**, `z` in `-2..7` (`LEVELS` = 10 planes of the 192 x 192 box, indexed `((z+2)*192 + ly)*192 + lx`, all arrays
allocated once; 8-neighbour moves stay on one floor). A flight is a chain of ordinary nodes joined by strict axis edges, `Stairs.step(cur, dir)`: foot -> bottom tile -> middle -> top
-> landing (cost 1.2 per tile, 2.4 for the floor change) and the reverse; **stepping onto, off or between flight tiles any other way does not exist** (a stair tile is not `standable`, so no
8-neighbour move, no diagonal, can touch one). `go_room` / `approach` / `goto` / `enter_building` use stairs; `head` and the combat retreats stay on their floor. A path node carries `z`;
`/ctl/plan.nodes` is `[x, y, z]`, `specialEdges` has `kind:"stairs"` (+ `z`), `/ctl/plan.trail` is `[x, y, z]` with the fractional z of a flight, `/ctl/state.navigator.goalZ`. Steering:

* the foot / the landing in front of a flight (**mouth**) is captured within 0.22 tiles (growing only after 1.6 s), the tiles are taken at their centres, the flight is walked not run;
* a waypoint beside a hole in the floor (the well above a flight) and the first one after it are **tight**: reach <= 0.28, and the "already passed" shortcut is off;
* the "already passed" shortcut (beyond the waypoint along the next leg) now also needs the body within 0.7 tiles of that leg's line (before: a body that swung wide over a stairwell counted as past);
* a waypoint of another floor is not captured while the body is on this one (`|z|` window 0.45 floor, 1.1 on a flight tile), so no step is "reached" from the wrong floor and no `other_floor` exists in the navigator.

`/ctl/trace` has two more columns, `pz` (player z) and `wpz` (waypoint z).

### Space: `GET /topology`, `GET /sectors`, `GET /fences`, `GET /debug/perf`, `GET /debug/stairs`

* `/topology?radius=20&buildingRadius=40&bfsRadius=<radius>&buildings=true&fresh=false` - current building/room, the rooms reachable by
  passable edges (area, BFS distance, zombies), every door/window/fence edge seen with its two sides (`from`/`to` squares + rooms),
  state (`open, locked, lockedByKey, barricaded, obstructed, smashed`, `edgeKind`) and `passableNow`, and the buildings within
  `buildingRadius` with their entrances classified from the outside (`usableEntrances` = open or openable doors/open walls whose
  outside square the BFS reached, `usableEntrancesBeyondScan` = those beyond the BFS box, `lockedOrBlockedDoors`, `climbableWindows`,
  per-entrance `bearing`). Identical calls from the same square within 1 s come from a cache (`cached:true`); `computeMs` is the real
  cost, `costMs` what this call took. **Floors (0.7.0 stairs):** every room carries `floor` and `z`, `viaStairs` and `dist`; when the character stands **inside a building** a second search over the
  building's own squares (plus its basements, see above) follows every flight and appends the rooms of the other floors (`viaStairs:true`, `dist` counts the 4 steps of a flight, zombies
  counted per floor); `stairs` lists each flight once: `{axis:"N"|"W", foot:{x,y,z}, landing:{x,y,z}, bottomTile:{x,y,z}, lowerRoom, upperRoom}`; `floorsMs` is what that search cost. Outdoors nothing
  above or below is scanned (`stairs: []`).
* `/sectors?range=20` - for N, NE, ... NW: `clearDist` (walkable squares), `blockedBy` (`wall, solid, door_locked, door_blocked, window,
  low_fence, unloaded, range, none`), `lowFenceDist`, `doorDist`/`doorState`, `windowDist`, `indoorOutdoorToggleDist`, zombies in the
  45-degree sector and the nearest one.
* `/fences?radius=16` - low fences and climbable windows as lure anchors: `x,y,side` (the owning square and its N/W edge), both sides `S1`
  (south / east) and `S2` (north / west) with their standable squares one and two tiles deep, the zombies on each side and a
  `suggestedStand`.
* `/debug/stairs?radius=12` (dev) - every flight within the radius on floors -2..7, tile by tile (part `BN/MN/TN/BW/MW/TW`, `standable`, the flag names `collideN, collideW, WallN, WallW, solid, solidtrans, floor, free`),
  the foot, the landing, the three squares above the flight, and `exitUp` / `exitDown` as `Stairs.exitOf` resolves them.
* `/debug/perf` - `frameUs` / `combatUs` / `navUs` (avg, p50, p99, max over the last 4096 frames), slow-frame counter, fault count,
  `queries` (calls, last/avg/p99/max ms of the three reports above) and `allocBytesPerFrame` (main-thread allocation sampled every 8th frame
  with HotSpot's ThreadMXBean; absent on a JRE without jdk.management).

Development only (the vanilla game has no cheat for these; they only add vanilla things): `POST /debug/give {type,count}`,
`POST /debug/spawn_zombies {count,dir|x,y,distance,spreadDeg}`, `POST /debug/teleport {x,y,z}`, `POST /debug/clear_zombies`,
`POST /debug/speed {speed}`, `POST /debug/set_time {hour}` (moves the clock inside the current day without touching the date or the nights counter — to reach midnight or the early morning without waiting 15 game hours).

## Bridge 0.7.1: the door shut behind you, and a retreat that actually leaves (`pzagent.cerebellum`)

Two changes to the 60 Hz cerebellum; no new route, no new field outside the ones named here.

### The navigator pulls the door shut behind the character (`autoCloseDoors`, default `true`)

When a `navigate` order walks the character through an open door (one it pushed open a moment ago, or one that already stood open) and the character
is **0.6-1.3 tiles beyond the door frame**, on the line through it, the navigator calls `ToggleDoor` once (`door_auto_close` event): no stop, no turn, the
hand is not touched. Rules (`DoorCourtesy`, game-free, tested in `bridge/test.ps1`):

* **Which doors.** `enter_building` / `go_room` / `goto` / `approach` / `head` shut **the door of a house only** (one side in a room, the other outdoors),
  so the rooms of the character's own house stay open to look through. The retreat's way out of a building (`peel_retreat` indoors, `exit_route`) shuts
  **every door it passes**, inner ones too: the pack behind loses 2-4 s at each.
* **Never twice, never in its own face.** One door is shut at most once per order; a door that is shut already, one that a zombie (standing or fallen)
  is within 1.25 tiles of, and one the rest of the path goes back through are left alone.
* `params.autoCloseDoors: false` (on a `navigate` order, or on `combat/peel_retreat` for its way out) turns it off. The combat stances' own walks (the stand point of
  `lure_to_fence`) never shut doors.

### `combat/peel_retreat` outdoors: what gen 14 (2026-12-01 15:07-15:08, four zombies, dead) showed

`/ctl/state.combat` gains `guardShovesPaced` (frames in which a guard shove waited for the pace), `breakouts` and `peelDirDeflections`. New telemetry events: `breakout`, `peel_dir_deflected`.

* **Guard shoves are paced.** A zombie inside bite distance that stays within 0.4-1.1 tiles of a character that has not got up speed is never "trailing", so with four
  of them on it there was a shove to make in every frame and the legs never moved (net movement 0.0-0.9 tiles in every 3 s for 50 s). Now one guard shove per 1.25 s
  of running while the way is open; at once when a zombie stands in the heading's half-plane (60 degrees) or there is no way at all.
* **A going-nowhere in the open is first answered by running** (`breakout`: guard shoves off for 2 s, twice per order), and only then by the close fight (`trapped`, 6 s);
  indoors it is still the fight at once. Gen 14 spent 28 of its last 47 s in that fight with a weapon that had taken nothing off the pack.
* **`dir` is a lean, not a rule.** The named direction counts in the sector scoring only while it is open (three open look-ahead steps and no standing zombie
  within about 2.8 tiles dead ahead); while it is shut the best open sector wins whichever way it lies (`peel_dir_deflected`).

## Bridge 0.7.2: no more five seconds against a wall corner (`pzagent.cerebellum`)

Live 2026-12-01 15:54 and 15:56 (`nav_stuck_at ... leg 2176,6046->2177,6046 kind=open`): the character stood still for the whole 2.5 s window of a
fresh `head` / `go_room` leg (and for a second window, 5 s in all) on a leg the planner called open. What was checked, read from the game's own
source (`IsoGridSquare.CalculateCollide` / `testCollideAdjacent` / `testCollideSpecialObjects`, `IsoMovingObject.DoCollide`, `IsoPlayer.updateMovementFromInput`), not guessed:

* **`Edges` did not miss a flag on that edge.** `Edges.edgeFlagged` tests every flag `IsoGridSquare.isWall` / `isWindow` / `isDoorTo` / `getHoppableTo` look at (`collideN/W`, `WallN/W`, `doorN/W`, `windowN/W`, `WindowN/W`, `HoppableN/W`,
  `TallHoppableN/W`, `DoorWallN/W`); the target square of the report (`2177,6046,1`) carried the floor tile only, and from the same start (`2176.02,6046.49,1`, `/debug/teleport`) `head E` walks that leg cleanly (`/ctl/plan` trail 2176.0 -> 2177.4) while
  `/topology` shows the bedroom's only openings on that wall: the open door `2175,6045 -> 2176,6045` and the east windows. The edge was open: the body did not move for another reason.
* **The engine has movement locks the planner never sees**: `IsoPlayer.updateMovementFromInput` returns at once while `isBlockMovement()` and `IsoPlayer` ignores the input while `getIgnoreMovement()` is set, which a dozen player states do
  (`PlayerHitReactionState`, `PlayerGetUpState`, `PlayerKnockedDown`, `PlayerOnGroundState`, `PlayerFallDownState`, `OpenWindowState`, `CloseWindowState`, `ForceOpenState`, `FitnessState`, `SmashWindowState`, `ClimbThroughWindowState`, `CollideWithWallState`...).
  Both stuck legs of that run began within seconds of a timed action / fight (`dmn` `loot_more` / `wear`, a zombie stomped); 0.7.2 tells the two apart in the telemetry instead of blaming the edge.
* The waypoint capture radius *grows* while a body waits (0.7 s -> up to 1.14 tiles), so by the time the 2.5 s window ended the waypoint index had run ahead of a body that never left its first square: the leg in `nav_stuck_at` was not the step the body was attempting.
  The blacklist and the replan therefore did nothing for the real first step; and **a blacklisted diagonal leg was never honoured** (`searchRun` checked the blacklist for orthogonal steps only).

What 0.7.2 does:

* **`Edges.engineBlocks(a, b)`** = the two questions `IsoMovingObject.DoCollide` puts for a step: `a.CalculateCollide(b, false, false, false)` (the rule that fills `collideMatrix`) and `a.testCollideSpecialObjects(b)` (thumpable walls and solids). Asked only for an edge whose flags
  say open (and for the diagonal corner of a diagonal step): a flagged edge still goes through the object API, so **doors that can be pushed open, climbable windows, low fences and flights are untouched**; the engine can only turn an unflagged "open" edge into `wall`. `GET /debug/edges?radius=10` (dev)
  compares the planner with that verdict over every orthogonal step of the character's floor within the radius: `flagMissCount` (an edge with none of the tested flags that the engine blocks, with both squares' objects), `plannerOpenEngineBlockedCount` (anything but a pushable door is a bug),
  `plannerBlockedEngineOpenCount`, `staleMatrixCount` (collideMatrix bit against the formula).
* **Stuck detection (`StuckWatch`, game-free, unit-tested):** a 0.7 s window with less than 0.10 tiles of movement is one strike; the leg is blacklisted (**and** the steps from the square the body really stands on to the waypoint it was heading for and the one before it, diagonals included) and the plan is made again; the third strike in a row gives up with `stuck`
  (`nav_stuck`), 2.1 s at worst instead of 5 s. A waypoint that stays the target for 2.5 s (was 6 s) is `nav_stall` and a strike too. The windows start over while the navigator holds the body itself (a door swinging open, a window climb), and while the engine refuses movement input
  (`getIgnoreMovement()` / `isBlockMovement()` / asleep / sitting / climbing) for up to 1.5 s, so none of those waits is a stuck body.
* **Telemetry:** `nav_stuck_at` and `nav_stall` end with `| engine: state=<player state> ignoreMove blockMove collided=<NSEW> actions=<queue size> square=<x,y,z> collidedObj=<class>` and `strike n`: the next occurrence names its own cause.

## Updating to a new game build

The bridge calls the game's own classes directly, so a game update can break it at compile time — or worse, at runtime
without a compile error. When you move to another Build 42 patch: rebuild (`bridge\build.ps1`) and fix whatever `javac`
rejects, then re-check the few behaviours no compiler covers — `LosUtil.lineClear` (wall-aware zombies), `BuildingDef`
ids (`/nearby/doors`, `/nearby/beds`), the `ISClimbThroughWindow` landing tiles, the `ISRadioAction` TV sequence and the stair geometry (`IsoGridSquare.isSameStaircase` / `getApparentZ`, `IsoMovingObject.doStairs`: `GET /debug/stairs` in a two-storey house must still show foot / bottom-middle-top tiles / landing as described under "Stairs").
Every game class the bridge touches is imported at the top of `bridge/src/pzagent/**`; `javap -p -classpath
projectzomboid.jar <class>` prints the same members from your own jar.

## Known limits

* `bandage`'s success path was not exercised on a live wound (no bandage was available in the test world); the
  `no_wounds` / `missing_supplies` answers were. Ripping clothes into rags is not supported.
* `walk_to` `aborted_stuck` is implemented (sliding 2.5 s / 0.15-tile window) but no unreachable test produced it:
  unreachable goals ended as `failed` within 0.1‒2 s (pathfinder refusal) or `timeout`. `run:true` is best-effort.
* The zombie guard uses straight-line distance on the same floor; `walk_to` skips zombies that are outside the player's
  building and hidden by a wall (`ignoreWalledZombies`, default on), and `/state` exposes `sameBuilding/sameRoom/visible`.
* `climb_window` handles glass `IsoWindow` only (not `IsoThumpable` windows or empty `IsoWindowFrame`s); `/nearby/tvs` and
  floor/vehicle scans cover the player's current floor only. Whether a real wall is classified as blocking
  (`LosUtil.lineClear`) depends on the map build, so treat `walledOff` as a heuristic when you write your own rules.
* `drink` from rain barrels/puddles/rivers other than `IsoObject.hasFluid()` sources is not searched; corpses are not
  listed as containers (vehicle parts and floor piles are, behind `includeVehicles` / `includeFloor`).
* One local player (split-screen is not handled). The agent starts with the JVM and survives menu ↔ game transitions;
  logging in again after `safe_logout` still needs the UI (or a future `connect` primitive).
